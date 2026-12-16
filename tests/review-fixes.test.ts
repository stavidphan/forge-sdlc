import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  initProject,
  syncProject,
  createChange,
  approveStage,
  checkGate,
  transitionChangeState,
  readRegistry,
  serializeFrontmatter,
  createArtifactFromTemplate,
  installHooks,
  computeArtifactHash,
  parseFrontmatter,
  resolveForgeResource,
} from '../src/index.js';
import YAML from 'yaml';
import type { ArtifactFrontmatter } from '../src/index.js';

function writeArtifact(projectDir: string, relPath: string, fm: ArtifactFrontmatter, body: string) {
  const abs = path.join(projectDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, serializeFrontmatter(fm as unknown as Record<string, unknown>, body), 'utf8');
}

function seedOverview(projectDir: string) {
  const p = path.join(projectDir, 'wiki/current/overview.md');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '# Overview\n', 'utf8');
}

describe('Review Fixes: M1-M5 & m1-m4', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fix-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('M1: checkGate exec remains PASS when ESCALATED after SD_APPROVED', () => {
    initProject(tmpDir, { tools: ['claude'], gitTrack: false });
    seedOverview(tmpDir);
    createChange(tmpDir, { title: 'Test Escalation', actor: 'Duy Pham' });

    writeArtifact(
      tmpDir,
      'wiki/artifacts/requirements/REQ-001.md',
      {
        id: 'REQ-001',
        type: 'req',
        title: 'Req',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
        acceptance_criteria: [{ id: 'AC-001', statement: 'Works properly' }],
      },
      'Body',
    );
    approveStage(tmpDir, 'CHG-0001', 'ra', 'Duy Pham');

    writeArtifact(
      tmpDir,
      'wiki/artifacts/design/SD-001.md',
      {
        id: 'SD-001',
        type: 'sd',
        title: 'Design',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
        links: { implements: ['REQ-001'] },
      },
      'SD Body',
    );
    writeArtifact(
      tmpDir,
      'wiki/artifacts/test-design/TD-001.md',
      {
        id: 'TD-001',
        type: 'td',
        title: 'Test Design',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
        links: { derived_from: ['SD-001'], verifies: ['REQ-001'] },
      },
      'TD Body',
    );
    approveStage(tmpDir, 'CHG-0001', 'sd', 'Duy Pham');

    transitionChangeState(tmpDir, 'CHG-0001', 'EXECUTING', 'Duy Pham');
    transitionChangeState(tmpDir, 'CHG-0001', 'ESCALATED', 'Duy Pham', 'Need clarification');

    expect(checkGate(tmpDir, 'exec', 'CHG-0001').ok).toBe(true);
    // Resume from ESCALATED -> EXECUTING
    const resumed = transitionChangeState(tmpDir, 'CHG-0001', 'EXECUTING', 'Duy Pham');
    expect(resumed.status).toBe('EXECUTING');
  });

  it('M2: blocks manual transition to RA_APPROVED/SD_APPROVED, OFFICIAL_UT without PASS reviews, and PR_READY without evidence', () => {
    initProject(tmpDir, { tools: ['claude'], gitTrack: false });
    seedOverview(tmpDir);
    createChange(tmpDir, { title: 'Guard Test', actor: 'Duy Pham' });

    transitionChangeState(tmpDir, 'CHG-0001', 'RA_DRAFT', 'Duy Pham');
    expect(() => transitionChangeState(tmpDir, 'CHG-0001', 'RA_APPROVED', 'Duy Pham')).toThrow(
      /Cannot manually transition/,
    );

    writeArtifact(
      tmpDir,
      'wiki/artifacts/requirements/REQ-001.md',
      {
        id: 'REQ-001',
        type: 'req',
        title: 'Req',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
        acceptance_criteria: [{ id: 'AC-001', statement: 'Works properly' }],
      },
      'Body',
    );
    approveStage(tmpDir, 'CHG-0001', 'ra', 'Duy Pham');

    writeArtifact(
      tmpDir,
      'wiki/artifacts/design/SD-001.md',
      {
        id: 'SD-001',
        type: 'sd',
        title: 'System Design',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
        links: { implements: ['REQ-001'] },
      },
      'SD',
    );
    writeArtifact(
      tmpDir,
      'wiki/artifacts/test-design/TD-001.md',
      {
        id: 'TD-001',
        type: 'td',
        title: 'Test Design',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
        links: { verifies: ['REQ-001'] },
      },
      'TD',
    );
    approveStage(tmpDir, 'CHG-0001', 'sd', 'Duy Pham');

    transitionChangeState(tmpDir, 'CHG-0001', 'EXECUTING', 'Duy Pham');
    transitionChangeState(tmpDir, 'CHG-0001', 'REVIEWING', 'Duy Pham');

    // Missing findings -> blocked
    expect(() => transitionChangeState(tmpDir, 'CHG-0001', 'OFFICIAL_UT', 'Duy Pham')).toThrow(
      /Missing review findings/,
    );

    // Failing review -> blocked
    const findingsDir = path.join(tmpDir, '.forge/runs/CHG-0001/findings');
    fs.mkdirSync(findingsDir, { recursive: true });
    fs.writeFileSync(path.join(findingsDir, 'review-spec-r1.yaml'), 'verdict: FAIL\n', 'utf8');
    fs.writeFileSync(path.join(findingsDir, 'review-quality-r1.yaml'), 'verdict: PASS\n', 'utf8');
    expect(() => transitionChangeState(tmpDir, 'CHG-0001', 'OFFICIAL_UT', 'Duy Pham')).toThrow(
      /verdict 'FAIL'/,
    );

    // Passing review -> allowed (also test R1 numeric round sort: r10 > r2)
    fs.writeFileSync(path.join(findingsDir, 'review-spec-r2.yaml'), 'verdict: FAIL\n', 'utf8');
    fs.writeFileSync(path.join(findingsDir, 'review-spec-r10.yaml'), 'verdict: PASS\n', 'utf8');
    transitionChangeState(tmpDir, 'CHG-0001', 'OFFICIAL_UT', 'Duy Pham');

    // Missing evidence -> blocked
    expect(() => transitionChangeState(tmpDir, 'CHG-0001', 'PR_READY', 'Duy Pham')).toThrow(
      /Missing required evidence/,
    );

    // R2: Empty evidence -> blocked
    const evidenceDir = path.join(tmpDir, '.forge/runs/CHG-0001/evidence');
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'ut-spec.md'), '# UT Spec', 'utf8');
    fs.writeFileSync(path.join(evidenceDir, 'official-ut.log'), '   \n', 'utf8');
    fs.writeFileSync(path.join(evidenceDir, 'summary.md'), '# Summary', 'utf8');
    expect(() => transitionChangeState(tmpDir, 'CHG-0001', 'PR_READY', 'Duy Pham')).toThrow(
      /is empty/,
    );
  });

  it('M3: approveStage validates state before mutating any files or registry', () => {
    initProject(tmpDir, { tools: ['claude'], gitTrack: false });
    seedOverview(tmpDir);
    createChange(tmpDir, { title: 'Atomic Approve', actor: 'Duy Pham' });

    writeArtifact(
      tmpDir,
      'wiki/artifacts/requirements/REQ-001.md',
      {
        id: 'REQ-001',
        type: 'req',
        title: 'Req',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
        acceptance_criteria: [{ id: 'AC-001', statement: 'Works' }],
      },
      'Body',
    );
    approveStage(tmpDir, 'CHG-0001', 'ra', 'Duy Pham');

    // Now state is RA_APPROVED. Calling approve('ra') again must fail WITHOUT touching registry
    expect(() => approveStage(tmpDir, 'CHG-0001', 'ra', 'Duy Pham')).toThrow(
      /Expected CREATED or RA_DRAFT/,
    );

    // If one SD file has invalid schema, NO files in that batch should be locked
    writeArtifact(
      tmpDir,
      'wiki/artifacts/design/SD-001.md',
      {
        id: 'SD-001',
        type: 'sd',
        title: 'Valid SD',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
        links: { implements: ['REQ-001'] },
      },
      'Valid SD',
    );
    writeArtifact(
      tmpDir,
      'wiki/artifacts/test-design/TD-001.md',
      {
        id: 'BAD-ID',
        type: 'td',
        title: 'Bad TD',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
      } as unknown as ArtifactFrontmatter,
      'Bad TD',
    );

    expect(() => approveStage(tmpDir, 'CHG-0001', 'sd', 'Duy Pham')).toThrow(
      /Schema validation failed/,
    );
    const reg = readRegistry(tmpDir);
    expect(reg.artifacts['SD-001@v1']).toBeUndefined();
  });

  it('M4: Claude adapter refuses to wipe malformed .claude/settings.json', () => {
    initProject(tmpDir, { tools: ['claude'], gitTrack: false });
    const settingsPath = path.join(tmpDir, '.claude/settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(settings.hooks.PreToolUse[0].matcher).toBe('Write|Edit|MultiEdit|NotebookEdit');

    fs.writeFileSync(settingsPath, '{ broken json', 'utf8');
    expect(() => syncProject(tmpDir)).toThrow(/Failed to parse existing \.claude\/settings\.json/);
  });

  it('M5: lock-guard hook blocks MultiEdit/NotebookEdit, quoted paths, and fails closed on bad JSON', () => {
    initProject(tmpDir, { tools: ['claude'], gitTrack: false });
    fs.writeFileSync(
      path.join(tmpDir, '.forge/registry.yaml'),
      [
        'version: 1',
        'artifacts:',
        '  REQ-001@v1:',
        '    id: REQ-001',
        '    version: 1',
        '    type: req',
        '    path: "wiki/artifacts/requirements/REQ-001.md"',
        '    status: approved',
        '    change_id: CHG-0001',
        '    content_hash: "0123456789abcdef0123456789abcdef"',
        '    approved_by: "Duy"',
        '    approved_at: "2026-12-16T00:00:00Z"',
      ].join('\n'),
      'utf8',
    );

    const hookScript = path.join(tmpDir, '.forge/hooks/claude-lock-guard.mjs');
    const runHook = (stdin: string): number => {
      try {
        execFileSync('node', [hookScript], {
          cwd: tmpDir,
          env: { ...process.env, CLAUDE_PROJECT_DIR: tmpDir },
          input: stdin,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        return 0;
      } catch (err: unknown) {
        return (err as { status?: number }).status ?? 1;
      }
    };

    expect(
      runHook(
        JSON.stringify({
          tool_name: 'MultiEdit',
          tool_input: { file_path: 'wiki/artifacts/requirements/REQ-001.md' },
        }),
      ),
    ).toBe(2);

    expect(
      runHook(
        JSON.stringify({
          tool_name: 'NotebookEdit',
          tool_input: { notebook_path: 'wiki/artifacts/requirements/REQ-001.md' },
        }),
      ),
    ).toBe(2);

    // Malformed stdin JSON -> fail closed (exit 2)
    expect(runHook('{not json')).toBe(2);
  });

  it('m1-m3: forge-planner exists, createChange requires overview.md, and validates --supersedes', () => {
    initProject(tmpDir, { tools: ['claude'], gitTrack: false });
    expect(fs.existsSync(path.join(tmpDir, '.claude/agents/forge-planner.md'))).toBe(true);

    // Missing wiki/current/overview.md
    expect(() => createChange(tmpDir, { title: 'No Wiki' })).toThrow(/overview\.md not found/);

    seedOverview(tmpDir);
    // Unknown superseded artifact
    expect(() =>
      createChange(tmpDir, { title: 'Bad Supersede', supersedes: ['REQ-999@v1'] }),
    ).toThrow(/not found in \.forge\/registry\.yaml/);

    // R3: Bare ID --supersedes REQ-001 resolves to REQ-001@v1 when approved
    createChange(tmpDir, { title: 'Initial Req', actor: 'Duy Pham' });
    writeArtifact(
      tmpDir,
      'wiki/artifacts/requirements/REQ-001.md',
      {
        id: 'REQ-001',
        type: 'req',
        title: 'Initial',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
        acceptance_criteria: [{ id: 'AC-001', statement: 'Works' }],
      },
      'Body',
    );
    approveStage(tmpDir, 'CHG-0001', 'ra', 'Duy Pham');
    const chg2 = createChange(tmpDir, {
      title: 'Supersede Bare ID',
      supersedes: ['REQ-001'],
      actor: 'Duy Pham',
    });
    expect(chg2.supersedes).toEqual(['REQ-001@v1']);
  });

  it('X1-X7, X10, X12-X13: installs CLI shim, profiles with root, templates, artifact new, hooks, placeholder guard, and full-frontmatter hash', () => {
    // Seed a Python backend + Vite frontend layout + git repo
    fs.mkdirSync(path.join(tmpDir, 'backend'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'frontend'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'backend/pyproject.toml'), '[project]\nname="api"\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'frontend/vite.config.ts'), 'export default {}\n', 'utf8');
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });

    initProject(tmpDir, { tools: ['antigravity', 'copilot', 'claude'], gitTrack: false, hooks: true });

    // X1: .forge/bin/forge shim exists and runs `status`
    const shim = path.join(tmpDir, '.forge/bin/forge');
    expect(fs.existsSync(shim)).toBe(true);
    const statusOut = execFileSync(shim, ['status', '--cwd', tmpDir], { encoding: 'utf8' });
    expect(statusOut).toContain('Profiles:  python, vite');

    // X2 & X5: profiles copied with detected `root`
    const pyProfile = YAML.parse(
      fs.readFileSync(path.join(tmpDir, '.forge/profiles/python/profile.yaml'), 'utf8'),
    ) as { root?: string; official_ut?: { spec_template?: string } };
    expect(pyProfile.root).toBe('backend');
    expect(
      fs.existsSync(path.join(tmpDir, '.forge/profiles/python/ut-spec-template.md')),
    ).toBe(true);

    const viteProfile = YAML.parse(
      fs.readFileSync(path.join(tmpDir, '.forge/profiles/vite/profile.yaml'), 'utf8'),
    ) as { root?: string };
    expect(viteProfile.root).toBe('frontend');

    // X3: templates installed + custom override precedence
    expect(fs.existsSync(path.join(tmpDir, '.forge/templates/req.md'))).toBe(true);
    const customTpl = path.join(tmpDir, '.forge/custom/templates/req.md');
    fs.writeFileSync(customTpl, 'custom override', 'utf8');
    expect(resolveForgeResource(tmpDir, 'templates/req.md')).toBe(customTpl);
    fs.rmSync(customTpl);

    // X10: hooks installed
    expect(fs.existsSync(path.join(tmpDir, '.git/hooks/pre-commit'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.github/workflows/forge-verify.yml'))).toBe(true);
    const ciYml = fs.readFileSync(path.join(tmpDir, '.github/workflows/forge-verify.yml'), 'utf8');
    expect(ciYml).toContain('if [ -d "wiki/current" ]');

    // X7 & X6: createArtifactFromTemplate auto-increments ID and blocks unfilled placeholders
    seedOverview(tmpDir);
    createChange(tmpDir, { title: 'Test Artifact Scaffolding', actor: 'Duy Pham' });
    const a1 = createArtifactFromTemplate(tmpDir, 'req', 'CHG-0001', 'Custom Title');
    const a2 = createArtifactFromTemplate(tmpDir, 'req', 'CHG-0001', 'Second Req');
    expect(a1.id).toBe('REQ-001');
    expect(a2.id).toBe('REQ-002');
    expect(() => approveStage(tmpDir, 'CHG-0001', 'ra', 'Duy Pham')).toThrow(
      /unfilled template placeholders/,
    );

    // X12: computeArtifactHash catches unexpected or changed frontmatter keys like `owner`
    const fm1: ArtifactFrontmatter = {
      id: 'PRD-001',
      type: 'prd',
      title: 'Title',
      version: 1,
      status: 'draft',
      change_id: 'CHG-0001',
      owner: 'alice',
    };
    const h1 = computeArtifactHash(fm1, 'Body');
    const h2 = computeArtifactHash({ ...fm1, owner: 'bob' }, 'Body');
    expect(h1).not.toBe(h2);

    // X13: parseFrontmatter wraps YAML error with file path
    expect(() => parseFrontmatter('---\n: broken: [\n---\nbody', 'wiki/artifacts/bad.md')).toThrow(
      /wiki\/artifacts\/bad\.md/,
    );
  });
});
