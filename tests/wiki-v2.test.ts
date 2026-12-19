import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  initProject,
  scanProjectForWiki,
  generateWikiIndexes,
  lintWiki,
  stampAllClaims,
  evaluateAllClaims,
  relocateClaims,
  findAffectedWikiPages,
  searchWiki,
  readWikiPage,
  queryWikiGraph,
  planWikiRun,
  finishWikiRun,
  clusterFilesByAffinity,
  analyzeCodeFiles,
} from '../src/index.js';
import type { CodeFileNode, CodeGraph, ModuleNode } from '../src/index.js';

function flattenModules(nodes: ModuleNode[]): ModuleNode[] {
  const out: ModuleNode[] = [];
  for (const n of nodes) {
    out.push(n);
    out.push(...flattenModules(n.children));
  }
  return out;
}

describe('Forge Living Wiki v2 (CodeWiki + OpenWiki upgrades)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-wiki-v2-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('static analyzer extracts TS/Python/Java imports, symbols, artifacts, cycles, and topo waves', () => {
    // TS layers: core <- service <- api
    fs.mkdirSync(path.join(tmpDir, 'src/core'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'src/service'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'src/api'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'src/core/math.ts'),
      '// comment fake import "./nope.js"\nexport function addNums(a: number, b: number) {\n  return a + b;\n}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src/service/calc.ts'),
      'import { addNums } from "../core/math.js";\nexport class Calculator {\n  run() { return addNums(1, 2); }\n}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src/api/handler.ts'),
      'import { Calculator } from "../service/calc.js";\nexport function handleReq() { return new Calculator().run(); }\n',
      'utf8',
    );

    // Cycle: alpha <-> beta
    fs.mkdirSync(path.join(tmpDir, 'src/alpha'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'src/beta'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'src/alpha/a.ts'),
      'import { bVal } from "../beta/b.js";\nexport const aVal = () => bVal();\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src/beta/b.ts'),
      'import { aVal } from "../alpha/a.js";\nexport const bVal = () => aVal();\n',
      'utf8',
    );

    // Python + Docker artifact
    fs.mkdirSync(path.join(tmpDir, 'backend/app'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'backend/pyproject.toml'), '[project]\nname="api"\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'backend/Dockerfile'), 'FROM python:3.12\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'backend/app/routes.py'),
      'from .utils import helper\n@router.get("/health")\nasync def health():\n    return helper()\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'backend/app/utils.py'),
      'def helper():\n    return {"ok": True}\n',
      'utf8',
    );

    // Java package import
    fs.mkdirSync(path.join(tmpDir, 'svc/src/main/java/com/acme'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'svc/pom.xml'), '<project/>', 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'svc/src/main/java/com/acme/OrderRepo.java'),
      'package com.acme;\npublic interface OrderRepo {}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'svc/src/main/java/com/acme/OrderService.java'),
      'package com.acme;\nimport com.acme.OrderRepo;\npublic class OrderService {}\n',
      'utf8',
    );

    initProject(tmpDir, { tools: ['antigravity'], gitTrack: false });
    // Lower split threshold so src/ splits into its real submodules (core, service, api, alpha, beta)
    const cfgPath = path.join(tmpDir, '.forge/config.yaml');
    fs.writeFileSync(
      cfgPath,
      fs.readFileSync(cfgPath, 'utf8').replace('wiki_split_threshold_files: 12', 'wiki_split_threshold_files: 2'),
      'utf8',
    );
    const tree = scanProjectForWiki(tmpDir);

    const cgPath = path.join(tmpDir, 'wiki/current/code_graph.json');
    expect(fs.existsSync(cgPath)).toBe(true);
    const cg = JSON.parse(fs.readFileSync(cgPath, 'utf8')) as CodeGraph;

    // Artifacts detected
    expect(cg.artifacts.some((a) => a.path === 'backend/Dockerfile' && a.kind === 'docker')).toBe(true);
    expect(cg.artifacts.some((a) => a.path === 'backend/pyproject.toml' && a.kind === 'python')).toBe(true);
    expect(cg.artifacts.some((a) => a.path === 'svc/pom.xml' && a.kind === 'java')).toBe(true);

    // TS ESM .js -> .ts resolution (commented import ignored)
    const calcNode = cg.files.find((f) => f.path === 'src/service/calc.ts')!;
    expect(calcNode.resolved_imports).toEqual(['src/core/math.ts']);
    const mathNode = cg.files.find((f) => f.path === 'src/core/math.ts')!;
    expect(mathNode.resolved_imports).toEqual([]);
    expect(mathNode.symbols.some((s) => s.name === 'addNums' && s.exported)).toBe(true);

    // Python relative import & route decorator
    const pyRoutes = cg.files.find((f) => f.path === 'backend/app/routes.py')!;
    expect(pyRoutes.resolved_imports).toEqual(['backend/app/utils.py']);
    expect(pyRoutes.symbols.some((s) => s.kind === 'route' && s.name === 'GET /health')).toBe(true);

    // Java package import
    const javaSvc = cg.files.find((f) => f.path === 'svc/src/main/java/com/acme/OrderService.java')!;
    expect(javaSvc.resolved_imports).toEqual(['svc/src/main/java/com/acme/OrderRepo.java']);

    // Tarjan cycle detected between alpha and beta
    expect(cg.cycles.length).toBe(1);
    expect(cg.cycles[0]).toEqual(['mod-src-alpha', 'mod-src-beta']);

    // Kahn topo waves: core before service before api
    const waves = tree.generation_waves!;
    const waveOf = (id: string) => waves.findIndex((w) => w.includes(id));
    expect(waveOf('mod-src-core')).toBe(0);
    expect(waveOf('mod-src-service')).toBeGreaterThan(waveOf('mod-src-core'));
    expect(waveOf('mod-src-api')).toBeGreaterThan(waveOf('mod-src-service'));

    // Module node enrichment
    const allMods = flattenModules(tree.modules);
    const serviceMod = allMods.find((m) => m.id === 'mod-src-service')!;
    expect(serviceMod.depends_on).toEqual(['mod-src-core']);
    expect(serviceMod.depended_by).toEqual(['mod-src-api']);
  });

  it('clusters coupled files together during oversized directory chunking', () => {
    fs.mkdirSync(path.join(tmpDir, 'pkg'), { recursive: true });
    // a.ts and z.ts import each other; alphabetically they'd be split apart at threshold=2
    fs.writeFileSync(path.join(tmpDir, 'pkg/a.ts'), 'import { z } from "./z.js"; export const a = () => z();\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'pkg/b.ts'), 'export const b = () => 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'pkg/c.ts'), 'export const c = () => 2;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'pkg/z.ts'), 'export const z = () => 3;\n', 'utf8');

    const files = ['pkg/a.ts', 'pkg/b.ts', 'pkg/c.ts', 'pkg/z.ts'];
    const analyzed = analyzeCodeFiles(tmpDir, files);
    const graph = new Map<string, CodeFileNode>(analyzed.files.map((f) => [f.path, f]));
    const chunks = clusterFilesByAffinity(files, graph, 2);

    const aChunk = chunks.find((c) => c.includes('pkg/a.ts'))!;
    expect(aChunk).toEqual(['pkg/a.ts', 'pkg/z.ts']);
  });

  it('stamps claims, detects out-of-bounds, auto-relocates shifted lines, and reports stale edits', () => {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    const srcFile = path.join(tmpDir, 'src/service.ts');
    fs.writeFileSync(
      srcFile,
      [
        'export function alpha() {',
        '  return 1;',
        '}',
        '',
        'export function beta() {',
        '  return 2;',
        '}',
      ].join('\n'),
      'utf8',
    );

    initProject(tmpDir, { tools: ['antigravity'], gitTrack: false });
    fs.mkdirSync(path.join(tmpDir, 'wiki/current/.claims'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'wiki/current/overview.md'),
      [
        '---',
        'id: overview',
        'type: overview',
        'title: Overview',
        'description: Service overview.',
        'sources: [src/service.ts]',
        'generated: { by: test, at: 2026-12-19T00:00:00Z, commit: null }',
        '---',
        '# Overview',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'wiki/current/.claims/overview.claims.json'),
      JSON.stringify({
        page: 'wiki/current/overview.md',
        commit: null,
        claims: [
          { statement: 'alpha returns 1', source: 'src/service.ts#L1-L3', symbol: 'alpha' },
          { statement: 'beta returns 2', source: 'src/service.ts#L5-L7', symbol: 'beta' },
        ],
      }),
      'utf8',
    );

    const stampRes = stampAllClaims(tmpDir);
    expect(stampRes.errors).toEqual([]);
    expect(stampRes.claimsStamped).toBe(2);

    // Shift file down by 4 lines — both claims should be RELOCATED, not stale
    fs.writeFileSync(
      srcFile,
      [
        '// header 1',
        '// header 2',
        '// header 3',
        '// header 4',
        'export function alpha() {',
        '  return 1;',
        '}',
        '',
        'export function beta() {',
        '  return 2;',
        '}',
      ].join('\n'),
      'utf8',
    );

    const eval1 = evaluateAllClaims(tmpDir);
    expect(eval1.relocated.length).toBe(2);
    expect(eval1.stale.length).toBe(0);

    const reloc = relocateClaims(tmpDir);
    expect(reloc.claimsRelocated).toBe(2);

    const eval2 = evaluateAllClaims(tmpDir);
    expect(eval2.verified.length).toBe(2);

    // Modify beta logic — alpha stays verified, beta becomes stale!
    fs.writeFileSync(
      srcFile,
      [
        '// header 1',
        '// header 2',
        '// header 3',
        '// header 4',
        'export function alpha() {',
        '  return 1;',
        '}',
        '',
        'export function beta() {',
        '  return 999;',
        '}',
      ].join('\n'),
      'utf8',
    );

    const eval3 = evaluateAllClaims(tmpDir);
    expect(eval3.verified.length).toBe(1);
    expect(eval3.stale.length).toBe(1);
    expect(eval3.stale[0].symbol).toBe('beta');

    const diff = findAffectedWikiPages(tmpDir);
    expect(diff.staleClaims.length).toBe(1);
    expect(diff.affectedPages).toContain('wiki/current/overview.md');

    const lintFail = lintWiki(tmpDir);
    expect(lintFail.ok).toBe(false);
    expect(lintFail.issues.some((i) => i.message.includes('Stale claim'))).toBe(true);
  });

  it('builds graph.json, enforces strict lint, runs BM25 retrieval, and finalizes .run.json', () => {
    fs.mkdirSync(path.join(tmpDir, 'src/core'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'src/core/engine.ts'),
      'export function computeDigest(x: string) {\n  return x.trim();\n}\n',
      'utf8',
    );

    initProject(tmpDir, { tools: ['antigravity'], gitTrack: false });
    scanProjectForWiki(tmpDir);

    const plan = planWikiRun(tmpDir, { mode: 'init' });
    expect(plan.status).toBe('in_progress');
    expect(plan.jobs.length).toBeGreaterThan(0);

    // Write interlinked overview + module page (matching module_tree.json wiki_page)
    fs.mkdirSync(path.join(tmpDir, 'wiki/current/modules'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'wiki/current/.claims'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'wiki/current/overview.md'),
      [
        '---',
        'id: overview',
        'type: overview',
        'title: Project Overview',
        'description: Root overview.',
        'sources: [src/core/engine.ts]',
        'generated: { by: test, at: 2026-12-19T00:00:00Z, commit: null }',
        '---',
        '# Project Overview',
        '',
        'Core logic lives in [Core Module](./modules/src.md).',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'wiki/current/modules/src.md'),
      [
        '---',
        'id: mod-src',
        'type: module',
        'title: Core Module',
        'description: Digest engine module.',
        'sources: [src/core/engine.ts]',
        'generated: { by: test, at: 2026-12-19T00:00:00Z, commit: null }',
        '---',
        '# Core Module',
        '',
        '## Hashing',
        'Implements `computeDigest` for normalization.',
      ].join('\n'),
      'utf8',
    );

    // Strict finish MUST fail because mod-src lacks a .claims sidecar
    const failFinish = finishWikiRun(tmpDir);
    expect(failFinish.ok).toBe(false);
    expect(failFinish.issues.some((i) => i.message.includes('missing grounded claims sidecar'))).toBe(true);

    // Add valid claims sidecar & finish again
    fs.writeFileSync(
      path.join(tmpDir, 'wiki/current/.claims/mod-src.claims.json'),
      JSON.stringify({
        page: 'wiki/current/modules/src.md',
        commit: null,
        claims: [
          { statement: 'computeDigest trims input text', source: 'src/core/engine.ts#L1-L3', symbol: 'computeDigest' },
        ],
      }),
      'utf8',
    );

    const okFinish = finishWikiRun(tmpDir);
    expect(okFinish.ok).toBe(true);
    expect(okFinish.stamped).toBe(1);

    // Verify graph.json prose_link & backlink
    const g = queryWikiGraph(tmpDir, 'mod-src');
    expect(g.node?.backlinks).toContain('overview');

    // Verify BM25 search hits symbol & claim
    const hits = searchWiki(tmpDir, 'computeDigest');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].id).toBe('mod-src');
    expect(hits[0].matchedSymbols).toContain('computeDigest');

    // Verify section read + live verified claim
    const sec = readWikiPage(tmpDir, 'mod-src', { section: 'Hashing', withClaims: true });
    expect(sec.section).toBe('Hashing');
    expect(sec.claims?.[0].status).toBe('verified');

    // Verify .run.json sealed as completed
    const runJson = JSON.parse(fs.readFileSync(path.join(tmpDir, 'wiki/current/.run.json'), 'utf8'));
    expect(runJson.status).toBe('completed');
  });
});
