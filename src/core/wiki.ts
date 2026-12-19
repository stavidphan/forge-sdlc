import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type {
  ClaimDriftEntry,
  ClaimsSidecar,
  CodeFileNode,
  ModuleNode,
  ModuleTree,
  ProfileName,
  WikiPageFrontmatter,
  WikiPageJob,
  WikiRunState,
} from './types.js';
import {
  getWikiArtifactsDir,
  getWikiChangesDir,
  getWikiCurrentDir,
  getWikiDir,
  toPosixPath,
  writeFileAtomic,
} from './paths.js';
import { getGitHeadShort, readConfig } from './config.js';
import { parseFrontmatter } from './frontmatter.js';
import { validateClaimsSidecar, validateWikiPageFrontmatter } from './schema.js';
import { readRegistry } from './registry.js';
import { listChangeStates } from './state.js';
import {
  analyzeCodeFiles,
  buildCodeGraph,
  clusterFilesByAffinity,
  computeModuleDependenciesAndWaves,
} from './analyzer.js';
import { evaluateAllClaims, evaluateClaimEntry, relocateClaims, stampAllClaims } from './claims.js';
import { buildWikiGraph } from './graph.js';

const ALWAYS_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.next',
  '.nuxt',
  '.forge',
  'wiki',
  '.claude',
  '.github',
  '.agents',
]);

const BUILD_ARTIFACT_DIRS = new Set(['dist', 'build', 'target', 'coverage']);

const MARKER_FILES = new Set([
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'setup.py',
  'Pipfile',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
]);

const CODE_EXTENSIONS = new Set([
  '.py',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.vue',
  '.java',
  '.kt',
  '.go',
  '.rs',
  '.cs',
  '.cpp',
  '.c',
  '.h',
  '.sql',
]);

function shouldIgnoreDir(dirName: string, parentDir: string, projectDir: string): boolean {
  if (ALWAYS_IGNORED_DIRS.has(dirName) || dirName.startsWith('.')) return true;
  if (!BUILD_ARTIFACT_DIRS.has(dirName)) return false;
  if (path.resolve(parentDir) === path.resolve(projectDir)) return true;
  try {
    const siblings = fs.readdirSync(parentDir);
    return siblings.some((s) => MARKER_FILES.has(s));
  } catch {
    return false;
  }
}

export function detectProfileRoots(projectDir: string): Partial<Record<ProfileName, string>> {
  const roots: Partial<Record<ProfileName, string>> = {};

  function scanMarkers(dir: string, depth: number): void {
    if (depth > 3 || !fs.existsSync(dir)) return;
    const rel = toPosixPath(path.relative(projectDir, dir)) || '.';
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!shouldIgnoreDir(entry.name, dir, projectDir)) {
          scanMarkers(path.join(dir, entry.name), depth + 1);
        }
        continue;
      }
      const name = entry.name;
      if (
        !roots.python &&
        (name === 'pyproject.toml' ||
          name === 'requirements.txt' ||
          name === 'setup.py' ||
          name === 'Pipfile')
      ) {
        roots.python = rel;
      } else if (
        !roots.vite &&
        (name === 'vite.config.ts' ||
          name === 'vite.config.js' ||
          name === 'vite.config.mjs' ||
          name === 'vite.config.mts' ||
          name === 'vite.config.cts')
      ) {
        roots.vite = rel;
      } else if (!roots.vite && name === 'package.json') {
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as {
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
          };
          if (pkg.dependencies?.vite || pkg.devDependencies?.vite) {
            roots.vite = rel;
          }
        } catch {
          // ignore malformed package.json
        }
      } else if (
        !roots.java &&
        (name === 'pom.xml' || name === 'build.gradle' || name === 'build.gradle.kts')
      ) {
        roots.java = rel;
      }
    }
  }

  scanMarkers(projectDir, 0);
  return roots;
}

export function detectProfiles(projectDir: string): ProfileName[] {
  return Object.keys(detectProfileRoots(projectDir)) as ProfileName[];
}

function collectCodeFiles(absDir: string, projectDir: string): string[] {
  const files: string[] = [];
  if (!fs.existsSync(absDir)) return files;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (shouldIgnoreDir(entry.name, absDir, projectDir)) continue;
      files.push(...collectCodeFiles(path.join(absDir, entry.name), projectDir));
    } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      files.push(toPosixPath(path.relative(projectDir, path.join(absDir, entry.name))));
    }
  }
  return files.sort();
}

function inferScope(absDir: string, projectDir: string, files: string[]): string {
  // Walk up from absDir to projectDir looking for stack marker files
  let cur = path.resolve(absDir);
  const root = path.resolve(projectDir);
  while (cur.startsWith(root)) {
    try {
      const entries = fs.readdirSync(cur);
      if (entries.some((e) => ['pyproject.toml', 'requirements.txt', 'setup.py'].includes(e))) {
        return 'python';
      }
      if (entries.some((e) => e.startsWith('vite.config.'))) {
        return 'vite';
      }
      if (entries.some((e) => ['pom.xml', 'build.gradle', 'build.gradle.kts'].includes(e))) {
        return 'java';
      }
    } catch {
      // ignore
    }
    if (cur === root) break;
    cur = path.dirname(cur);
  }

  const rel = toPosixPath(path.relative(projectDir, absDir)).toLowerCase();
  if (files.some((f) => f.endsWith('.py'))) return 'python';
  if (files.some((f) => f.endsWith('.java'))) return 'java';
  if (rel.includes('frontend') || files.some((f) => f.endsWith('.tsx') || f.endsWith('.vue'))) {
    return 'vite';
  }
  return 'core';
}

function chunkFilesToNodes(
  baseId: string,
  baseName: string,
  scope: string,
  relDir: string,
  wikiPrefix: string,
  files: string[],
  threshold: number,
  fileGraph?: Map<string, CodeFileNode>,
): ModuleNode[] {
  const groups = fileGraph
    ? clusterFilesByAffinity(files, fileGraph, threshold)
    : (() => {
        const out: string[][] = [];
        for (let i = 0; i < files.length; i += threshold) {
          out.push(files.slice(i, i + threshold));
        }
        return out;
      })();
  return groups.map((partFiles, idx) => {
    const partIndex = idx + 1;
    return {
      id: `${baseId}-part-${partIndex}`,
      name: `${baseName}-part-${partIndex}`,
      scope,
      path: relDir,
      wiki_page: `${wikiPrefix}/${baseName}/part-${partIndex}.md`,
      files: partFiles,
      children: [],
    };
  });
}

function buildModuleNode(
  absDir: string,
  projectDir: string,
  threshold: number,
  wikiPrefix: string,
  depth: number,
  fileGraph?: Map<string, CodeFileNode>,
): ModuleNode | null {
  const allFiles = collectCodeFiles(absDir, projectDir);
  if (allFiles.length === 0) return null;

  const relDir = toPosixPath(path.relative(projectDir, absDir));
  const name = path.basename(absDir);
  const id = `mod-${relDir.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase()}`;
  const scope = inferScope(absDir, projectDir, allFiles);

  if (allFiles.length <= threshold) {
    return {
      id,
      name,
      scope,
      path: relDir,
      wiki_page: `${wikiPrefix}/${name}.md`,
      files: allFiles,
      children: [],
    };
  }

  // If max depth reached or no subdirectories, split by dependency cohesion into bounded chunks
  const subdirs = fs
    .readdirSync(absDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !shouldIgnoreDir(e.name, absDir, projectDir))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (depth >= 3 || subdirs.length === 0) {
    return {
      id,
      name,
      scope,
      path: relDir,
      wiki_page: `${wikiPrefix}/${name}/overview.md`,
      files: [],
      children: chunkFilesToNodes(id, name, scope, relDir, wikiPrefix, allFiles, threshold, fileGraph),
    };
  }

  const directFiles: string[] = [];
  const children: ModuleNode[] = [];

  for (const entry of fs
    .readdirSync(absDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      if (shouldIgnoreDir(entry.name, absDir, projectDir)) continue;
      const child = buildModuleNode(full, projectDir, threshold, `${wikiPrefix}/${name}`, depth + 1, fileGraph);
      if (child) children.push(child);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      directFiles.push(toPosixPath(path.relative(projectDir, full)));
    }
  }

  if (directFiles.length > threshold) {
    children.unshift(
      ...chunkFilesToNodes(
        `${id}-direct`,
        `${name}-direct`,
        scope,
        relDir,
        `${wikiPrefix}/${name}`,
        directFiles,
        threshold,
        fileGraph,
      ),
    );
    return {
      id,
      name,
      scope,
      path: relDir,
      wiki_page: `${wikiPrefix}/${name}/overview.md`,
      files: [],
      children,
    };
  }

  return {
    id,
    name,
    scope,
    path: relDir,
    wiki_page: `${wikiPrefix}/${name}/overview.md`,
    files: directFiles,
    children,
  };
}

export function scanProjectForWiki(projectDir: string): ModuleTree {
  const config = readConfig(projectDir);
  const threshold = config?.policy.wiki_split_threshold_files ?? 12;
  const detected = detectProfiles(projectDir);
  const profiles = config?.profiles?.length ? config.profiles : detected;
  const commit = getGitHeadShort(projectDir);

  // Collect all code files first to run static import/symbol analysis for cohesion clustering
  const allRepoCodeFiles = collectCodeFiles(projectDir, projectDir);
  const analyzed = analyzeCodeFiles(projectDir, allRepoCodeFiles);
  const fileGraph = new Map<string, CodeFileNode>(analyzed.files.map((f) => [f.path, f]));

  const modules: ModuleNode[] = [];
  const rootDirectFiles: string[] = [];

  for (const entry of fs
    .readdirSync(projectDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(projectDir, entry.name);
    if (entry.isDirectory()) {
      if (shouldIgnoreDir(entry.name, projectDir, projectDir)) continue;
      const node = buildModuleNode(full, projectDir, threshold, 'wiki/current/modules', 0, fileGraph);
      if (node) modules.push(node);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      rootDirectFiles.push(entry.name);
    }
  }

  if (rootDirectFiles.length > 0) {
    modules.unshift({
      id: 'mod-root',
      name: 'root',
      scope: inferScope(projectDir, projectDir, rootDirectFiles),
      path: '.',
      wiki_page: 'wiki/current/modules/root.md',
      files: rootDirectFiles,
      children: [],
    });
  }

  const codeGraph = buildCodeGraph(projectDir, commit, modules, analyzed.files, analyzed.artifacts);
  const { cycles, waves } = computeModuleDependenciesAndWaves(modules, analyzed.files);

  const tree: ModuleTree = {
    generated_at: new Date().toISOString(),
    commit,
    profiles,
    modules,
    cycles,
    generation_waves: waves,
    artifacts: analyzed.artifacts,
  };

  const currentDir = getWikiCurrentDir(projectDir);
  fs.mkdirSync(currentDir, { recursive: true });
  writeFileAtomic(
    path.join(currentDir, 'module_tree.json'),
    JSON.stringify(tree, null, 2) + '\n',
  );
  writeFileAtomic(
    path.join(currentDir, 'code_graph.json'),
    JSON.stringify(codeGraph, null, 2) + '\n',
  );

  return tree;
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').replace(/\[/g, '\\[').replace(/\]/g, '\\]').trim();
}

function writeIfChanged(absPath: string, content: string): boolean {
  if (fs.existsSync(absPath) && fs.readFileSync(absPath, 'utf8') === content) {
    return false;
  }
  writeFileAtomic(absPath, content);
  return true;
}

export function generateWikiIndexes(projectDir: string): string[] {
  const generated: string[] = [];
  const wikiDir = getWikiDir(projectDir);
  if (!fs.existsSync(wikiDir)) return generated;

  function buildDirIndex(dir: string, heading: string): void {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    const subdirs: string[] = [];
    const pages: Array<{ file: string; title: string; description: string }> = [];

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(entry.name);
        buildDirIndex(full, entry.name);
      } else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'index.md') {
        const parsed = parseFrontmatter<Partial<WikiPageFrontmatter>>(fs.readFileSync(full, 'utf8'));
        const title = escapeMarkdownCell(
          parsed.frontmatter.title ?? entry.name.replace(/\.md$/, ''),
        );
        const description = escapeMarkdownCell(parsed.frontmatter.description ?? '');
        pages.push({ file: entry.name, title, description });
      }
    }

    const lines: string[] = [
      `<!-- AUTO-GENERATED by 'forge wiki index'. Do not edit manually. -->`,
      `# ${heading}`,
      '',
    ];

    if (pages.length > 0) {
      lines.push('## Pages', '');
      for (const p of pages) {
        const desc = p.description ? ` — ${p.description}` : '';
        lines.push(`- [${p.title}](./${p.file})${desc}`);
      }
      lines.push('');
    }

    if (subdirs.length > 0) {
      lines.push('## Sections', '');
      for (const sub of subdirs) {
        lines.push(`- [${sub}/](./${sub}/index.md)`);
      }
      lines.push('');
    }

    const indexPath = path.join(dir, 'index.md');
    writeIfChanged(indexPath, lines.join('\n'));
    generated.push(toPosixPath(path.relative(projectDir, indexPath)));
  }

  const currentDir = getWikiCurrentDir(projectDir);
  if (fs.existsSync(currentDir)) {
    buildDirIndex(currentDir, 'Living Project Wiki');
    buildWikiGraph(projectDir);
  }

  // Artifacts index grouped by status
  const artifactsDir = getWikiArtifactsDir(projectDir);
  if (fs.existsSync(artifactsDir)) {
    const registry = readRegistry(projectDir);
    const grouped = new Map<string, Array<[string, (typeof registry.artifacts)[string]]>>();
    for (const entry of Object.entries(registry.artifacts).sort(([a], [b]) => a.localeCompare(b))) {
      const status = entry[1].status;
      if (!grouped.has(status)) grouped.set(status, []);
      grouped.get(status)!.push(entry);
    }

    const lines = [
      `<!-- AUTO-GENERATED by 'forge wiki index'. Do not edit manually. -->`,
      '# Controlled Artifacts',
      '',
    ];
    for (const [status, items] of grouped) {
      lines.push(`## ${status.toUpperCase()}`, '', '| Key | Type | Change | Path |', '|---|---|---|---|');
      for (const [key, e] of items) {
        lines.push(
          `| \`${key}\` | ${e.type.toUpperCase()} | ${e.change_id} | [${e.path}](../../${e.path}) |`,
        );
      }
      lines.push('');
    }

    const p = path.join(artifactsDir, 'index.md');
    writeIfChanged(p, lines.join('\n'));
    generated.push(toPosixPath(path.relative(projectDir, p)));
  }

  // Changes index (resilient to individual corrupt state files)
  const changesDir = getWikiChangesDir(projectDir);
  if (fs.existsSync(changesDir)) {
    let states: ReturnType<typeof listChangeStates> = [];
    try {
      states = listChangeStates(projectDir);
    } catch {
      states = [];
    }
    const lines = [
      `<!-- AUTO-GENERATED by 'forge wiki index'. Do not edit manually. -->`,
      '# Change Records',
      '',
      '| Change ID | Title | Status | Updated |',
      '|---|---|---|---|',
      ...states.map(
        (s) =>
          `| [${s.change_id}](./${s.change_id}-${s.slug}/change.md) | ${escapeMarkdownCell(s.title)} | **${s.status}** | ${s.updated_at} |`,
      ),
      '',
    ];
    const p = path.join(changesDir, 'index.md');
    writeIfChanged(p, lines.join('\n'));
    generated.push(toPosixPath(path.relative(projectDir, p)));
  }

  // Root wiki/index.md
  const rootLines = [
    `<!-- AUTO-GENERATED by 'forge wiki index'. Do not edit manually. -->`,
    '# Project Knowledge Wiki',
    '',
    '- [Living Wiki (`current/`)](./current/index.md) — Current codebase architecture, modules, and workflows',
    '- [Controlled Artifacts (`artifacts/`)](./artifacts/index.md) — Approved PRDs, Requirements, System Designs, ADRs, Test Designs',
    '- [Change Records (`changes/`)](./changes/index.md) — History of behavior changes and Execution Baselines',
    '',
  ];
  const rootIndex = path.join(wikiDir, 'index.md');
  writeIfChanged(rootIndex, rootLines.join('\n'));
  generated.push(toPosixPath(path.relative(projectDir, rootIndex)));

  return generated;
}

export interface WikiLintIssue {
  file: string;
  message: string;
}

export interface WikiLintResult {
  ok: boolean;
  checked: number;
  issues: WikiLintIssue[];
}

const VALID_MERMAID_STARTS = [
  'flowchart',
  'graph',
  'sequenceDiagram',
  'stateDiagram',
  'stateDiagram-v2',
  'classDiagram',
  'erDiagram',
  'xychart-beta',
  'C4Context',
  'C4Container',
  'C4Component',
  'pie',
  'gantt',
  'journey',
  'mindmap',
  'timeline',
  'gitGraph',
  'quadrantChart',
  'requirementDiagram',
  'sankey-beta',
  'block-beta',
];

function stripCodeBlocks(markdown: string): string {
  return markdown.replace(/(```|~~~)[\s\S]*?\1/g, '');
}

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

export interface WikiLintOptions {
  strict?: boolean;
}

export function lintWiki(projectDir: string, options: WikiLintOptions = {}): WikiLintResult {
  const currentDir = getWikiCurrentDir(projectDir);
  const issues: WikiLintIssue[] = [];
  let checked = 0;

  if (!fs.existsSync(currentDir)) {
    return {
      ok: false,
      checked: 0,
      issues: [{ file: 'wiki/current', message: 'wiki/current/ directory does not exist.' }],
    };
  }

  const seenIds = new Map<string, string>();
  const allPages = new Set<string>();
  const pageTypes = new Map<string, string>();
  const pageIds = new Map<string, string>();
  const pageMermaidHeaders = new Map<string, string[]>();
  const linkedPages = new Set<string>();
  const proseLinkedPages = new Set<string>();
  const outgoingProseLinks = new Map<string, number>();

  function collectLinkedFromIndex(dir: string): void {
    const idx = path.join(dir, 'index.md');
    if (fs.existsSync(idx)) {
      const content = fs.readFileSync(idx, 'utf8');
      const linkRegex = /\[[^\]]+\]\(([^)#\s]+)(?:#[^)]+)?\)/g;
      let m: RegExpExecArray | null;
      while ((m = linkRegex.exec(content)) !== null) {
        if (/^[a-z]+:/i.test(m[1])) continue;
        const resolved = toPosixPath(path.relative(projectDir, path.resolve(dir, m[1])));
        linkedPages.add(resolved);
      }
    }
  }

  function walk(dir: string): void {
    collectLinkedFromIndex(dir);

    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'index.md') {
        checked++;
        const rel = toPosixPath(path.relative(projectDir, full));
        allPages.add(rel);
        const raw = fs.readFileSync(full, 'utf8');
        const parsed = parseFrontmatter<WikiPageFrontmatter>(raw);
        if (parsed.frontmatter.type) pageTypes.set(rel, parsed.frontmatter.type);
        if (parsed.frontmatter.id) pageIds.set(rel, parsed.frontmatter.id);
        outgoingProseLinks.set(rel, 0);
        const mermaidHeaders: string[] = [];

        if (!parsed.hasFrontmatter) {
          issues.push({ file: rel, message: 'Missing YAML frontmatter.' });
        } else {
          const check = validateWikiPageFrontmatter(parsed.frontmatter);
          if (!check.valid) {
            for (const err of check.errors) {
              issues.push({ file: rel, message: `Frontmatter schema error: ${err}` });
            }
          }
          if (parsed.frontmatter.id) {
            const prev = seenIds.get(parsed.frontmatter.id);
            if (prev) {
              issues.push({
                file: rel,
                message: `Duplicate wiki page id '${parsed.frontmatter.id}' (already used in ${prev}).`,
              });
            } else {
              seenIds.set(parsed.frontmatter.id, rel);
            }
          }
          for (const src of parsed.frontmatter.sources ?? []) {
            if (!fs.existsSync(path.resolve(projectDir, src))) {
              issues.push({ file: rel, message: `Missing source file referenced in frontmatter: ${src}` });
            }
          }
        }

        // Check relative markdown links outside code blocks
        const bodyNoCode = stripCodeBlocks(parsed.body);
        const linkRegex = /\[[^\]]+\]\(([^)\s]+)\)/g;
        let match: RegExpExecArray | null;
        while ((match = linkRegex.exec(bodyNoCode)) !== null) {
          const href = match[1];
          if (/^[a-z]+:/i.test(href) || href.startsWith('#')) continue;
          const [targetRel, anchor] = href.split('#');
          const targetAbs = targetRel.startsWith('/')
            ? path.join(projectDir, targetRel)
            : path.resolve(path.dirname(full), targetRel);
          if (!fs.existsSync(targetAbs)) {
            issues.push({ file: rel, message: `Broken relative link: ${href}` });
          } else {
            const targetNorm = toPosixPath(path.relative(projectDir, targetAbs));
            linkedPages.add(targetNorm);
            if (targetNorm !== rel) {
              proseLinkedPages.add(targetNorm);
              outgoingProseLinks.set(rel, (outgoingProseLinks.get(rel) ?? 0) + 1);
            }
            if (anchor && targetAbs.endsWith('.md')) {
              const targetMd = fs.readFileSync(targetAbs, 'utf8');
              const headings = Array.from(targetMd.matchAll(/^#{1,6}\s+(.+)$/gm)).map((h) =>
                slugifyHeading(h[1]),
              );
              if (!headings.includes(anchor.toLowerCase())) {
                issues.push({ file: rel, message: `Broken heading anchor '#${anchor}' in ${targetRel}` });
              }
            }
          }
        }

        // Check Mermaid blocks (```mermaid or ~~~mermaid), skipping optional YAML frontmatter
        const mermaidRegex = /(?:```|~~~)mermaid\r?\n([\s\S]*?)(?:```|~~~)/g;
        while ((match = mermaidRegex.exec(parsed.body)) !== null) {
          let block = match[1];
          block = block.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
          const firstLine = block
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l.length > 0 && !l.startsWith('%%'));
          if (!firstLine || !VALID_MERMAID_STARTS.some((s) => firstLine.startsWith(s))) {
            issues.push({
              file: rel,
              message: `Invalid or unrecognized Mermaid diagram header: "${firstLine ?? ''}"`,
            });
          } else {
            mermaidHeaders.push(firstLine);
          }
        }
        pageMermaidHeaders.set(rel, mermaidHeaders);
      }
    }
  }

  walk(currentDir);

  // Check orphan pages
  for (const page of allPages) {
    if (page === 'wiki/current/overview.md') continue;
    if (!linkedPages.has(page)) {
      issues.push({ file: page, message: 'Orphan wiki page (not listed in index.md or linked).' });
    }
  }

  // Validate module_tree.json wiki_page targets if present
  const treePath = path.join(currentDir, 'module_tree.json');
  if (fs.existsSync(treePath)) {
    try {
      const tree = JSON.parse(fs.readFileSync(treePath, 'utf8')) as ModuleTree;
      const checkNode = (node: ModuleNode): void => {
        if (!fs.existsSync(path.join(projectDir, node.wiki_page))) {
          issues.push({
            file: 'wiki/current/module_tree.json',
            message: `Module '${node.id}' points to missing wiki_page '${node.wiki_page}'.`,
          });
        }
        for (const c of node.children) checkNode(c);
      };
      for (const m of tree.modules) checkNode(m);
    } catch (err) {
      issues.push({
        file: 'wiki/current/module_tree.json',
        message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // Validate .claims/*.claims.json sidecars (schema + line bounds + snippet hash drift)
  const claimsDir = path.join(currentDir, '.claims');
  const pagesWithClaims = new Set<string>();
  if (fs.existsSync(claimsDir)) {
    for (const file of fs.readdirSync(claimsDir)) {
      if (!file.endsWith('.json')) continue;
      const relSidecar = `wiki/current/.claims/${file}`;
      try {
        const sidecar = JSON.parse(
          fs.readFileSync(path.join(claimsDir, file), 'utf8'),
        ) as ClaimsSidecar;
        const schemaCheck = validateClaimsSidecar(sidecar);
        if (!schemaCheck.valid) {
          for (const err of schemaCheck.errors) {
            issues.push({
              file: relSidecar,
              message: `Claims sidecar schema error: ${err}`,
            });
          }
        }
        if (!sidecar.page || !fs.existsSync(path.join(projectDir, sidecar.page))) {
          issues.push({
            file: relSidecar,
            message: `Claims sidecar references missing wiki page '${sidecar.page ?? ''}'.`,
          });
        } else if ((sidecar.claims ?? []).length > 0) {
          pagesWithClaims.add(toPosixPath(sidecar.page));
        }
        for (const claim of sidecar.claims ?? []) {
          const ev = evaluateClaimEntry(projectDir, relSidecar, sidecar.page ?? '', claim);
          if (ev.status === 'stale') {
            issues.push({
              file: relSidecar,
              message: `Stale claim (${ev.source}): ${ev.reason ?? 'source drifted.'}`,
            });
          } else if (options.strict && ev.status === 'relocated') {
            issues.push({
              file: relSidecar,
              message: `Relocated claim (${ev.source} -> ${ev.new_source}): run 'forge wiki claims relocate'.`,
            });
          }
        }
      } catch (err) {
        issues.push({
          file: relSidecar,
          message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // Strict checks: claims coverage, prose cross-linking, and diagram coverage
  if (options.strict) {
    for (const page of allPages) {
      const pType = pageTypes.get(page);
      if ((pType === 'module' || pType === 'architecture') && !pagesWithClaims.has(page)) {
        issues.push({
          file: page,
          message: `Strict lint: missing grounded claims sidecar (.claims/${pageIds.get(page) ?? 'id'}.claims.json) with at least 1 claim.`,
        });
      }
      if (allPages.size > 1 && page !== 'wiki/current/overview.md') {
        const hasProseEdge = proseLinkedPages.has(page) || (outgoingProseLinks.get(page) ?? 0) > 0;
        if (!hasProseEdge) {
          issues.push({
            file: page,
            message: `Strict lint: island page has no prose Markdown cross-links (only listed in index.md).`,
          });
        }
      }
    }

    const depHeaders = pageMermaidHeaders.get('wiki/current/dependencies.md');
    if (depHeaders && !depHeaders.some((h) => h.startsWith('flowchart') || h.startsWith('graph'))) {
      issues.push({
        file: 'wiki/current/dependencies.md',
        message: 'Strict lint: dependencies.md must include a Mermaid flowchart or graph diagram.',
      });
    }
    const flowHeaders = pageMermaidHeaders.get('wiki/current/architecture/data-flow.md');
    if (
      flowHeaders &&
      !flowHeaders.some((h) => h.startsWith('sequenceDiagram') || h.startsWith('stateDiagram'))
    ) {
      issues.push({
        file: 'wiki/current/architecture/data-flow.md',
        message:
          'Strict lint: architecture/data-flow.md must include a Mermaid sequenceDiagram or stateDiagram.',
      });
    }
  }

  return { ok: issues.length === 0, checked, issues };
}

export interface AffectedWikiResult {
  isGitRepo: boolean;
  sinceRef: string | null;
  changedFiles: string[];
  deletedFiles: string[];
  affectedPages: string[];
  unmappedChangedFiles: string[];
  staleClaims: ClaimDriftEntry[];
  relocatedClaims: ClaimDriftEntry[];
  warnings: string[];
}

function isGitRepo(projectDir: string): boolean {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: projectDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out === 'true';
  } catch {
    return false;
  }
}

function getGitPrefix(projectDir: string): string {
  try {
    return execFileSync('git', ['rev-parse', '--show-prefix'], {
      cwd: projectDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function collectWikiPagesAndSources(
  currentDir: string,
  projectDir: string,
): { commits: string[]; sourcesMap: Map<string, string[]> } {
  const commits: string[] = [];
  const sourcesMap = new Map<string, string[]>();

  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'index.md') {
        const rel = toPosixPath(path.relative(projectDir, full));
        const parsed = parseFrontmatter<Partial<WikiPageFrontmatter>>(fs.readFileSync(full, 'utf8'));
        if (parsed.frontmatter.generated?.commit) {
          commits.push(parsed.frontmatter.generated.commit);
        }
        for (const src of parsed.frontmatter.sources ?? []) {
          const norm = toPosixPath(src);
          if (!sourcesMap.has(norm)) sourcesMap.set(norm, []);
          sourcesMap.get(norm)!.push(rel);
        }
      }
    }
  }

  walk(currentDir);
  return { commits, sourcesMap };
}

/**
 * Finds wiki/current/ pages impacted by code changes since `sinceRef`, or since the oldest
 * `generated.commit` in wiki/current/ + uncommitted working tree changes.
 */
export function findAffectedWikiPages(
  projectDir: string,
  sinceRef?: string,
): AffectedWikiResult {
  const currentDir = getWikiCurrentDir(projectDir);
  const warnings: string[] = [];

  if (!fs.existsSync(currentDir)) {
    return {
      isGitRepo: isGitRepo(projectDir),
      sinceRef: sinceRef ?? null,
      changedFiles: [],
      deletedFiles: [],
      affectedPages: [],
      unmappedChangedFiles: [],
      staleClaims: [],
      relocatedClaims: [],
      warnings: ['wiki/current/ does not exist.'],
    };
  }

  const { commits, sourcesMap } = collectWikiPagesAndSources(currentDir, projectDir);
  const gitAvailable = isGitRepo(projectDir);
  let resolvedRef: string | null = sinceRef ?? null;

  if (sinceRef) {
    if (!gitAvailable) {
      throw new Error(`Cannot resolve --since '${sinceRef}': not a git repository.`);
    }
    try {
      execFileSync('git', ['rev-parse', '--verify', '--end-of-options', sinceRef], {
        cwd: projectDir,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      throw new Error(`Invalid git ref '${sinceRef}' passed to --since.`);
    }
  } else if (gitAvailable && commits.length > 0) {
    // Pick the oldest valid commit among wiki pages
    const uniqueCommits = Array.from(new Set(commits));
    let oldestCommit: string | null = null;
    let oldestTime = Infinity;
    for (const c of uniqueCommits) {
      try {
        const ts = parseInt(
          execFileSync('git', ['show', '-s', '--format=%ct', '--end-of-options', c], {
            cwd: projectDir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim(),
          10,
        );
        if (!Number.isNaN(ts) && ts < oldestTime) {
          oldestTime = ts;
          oldestCommit = c;
        }
      } catch {
        // Ignore unknown commit SHAs from other clones
      }
    }
    resolvedRef = oldestCommit;
  }

  const changedSet = new Set<string>();
  const deletedSet = new Set<string>();

  if (!gitAvailable) {
    warnings.push('Not a git repository; using file mtime fallback against module_tree.json.');
    const treePath = path.join(currentDir, 'module_tree.json');
    if (fs.existsSync(treePath)) {
      const refTime = fs.statSync(treePath).mtimeMs;
      for (const file of collectCodeFiles(projectDir, projectDir)) {
        const abs = path.join(projectDir, file);
        if (fs.statSync(abs).mtimeMs > refTime) changedSet.add(file);
      }
    }
  } else {
    // 1. Committed diff: <resolvedRef>..HEAD
    if (resolvedRef) {
      const diffBuf = execFileSync(
        'git',
        ['diff', '--name-status', '-z', '--relative', resolvedRef, 'HEAD'],
        { cwd: projectDir },
      );
      const tokens = diffBuf.toString('utf8').split('\0').filter(Boolean);
      for (let i = 0; i < tokens.length; i++) {
        const status = tokens[i];
        if (status.startsWith('R') || status.startsWith('C')) {
          const oldPath = tokens[++i];
          const newPath = tokens[++i];
          if (oldPath) deletedSet.add(oldPath);
          if (newPath) changedSet.add(newPath);
        } else if (status === 'D') {
          const p = tokens[++i];
          if (p) deletedSet.add(p);
        } else {
          const p = tokens[++i];
          if (p) changedSet.add(p);
        }
      }
    }

    // 2. Working tree uncommitted changes via git status --porcelain -z -uall
    const prefix = getGitPrefix(projectDir);
    const statusBuf = execFileSync('git', ['status', '--porcelain', '-z', '-uall'], {
      cwd: projectDir,
    });
    const statusTokens = statusBuf.toString('utf8').split('\0').filter(Boolean);
    for (let i = 0; i < statusTokens.length; i++) {
      const entry = statusTokens[i];
      const xy = entry.slice(0, 2);
      let filePath = entry.slice(3);
      if (prefix && filePath.startsWith(prefix)) {
        filePath = filePath.slice(prefix.length);
      } else if (prefix) {
        continue; // Outside projectDir in monorepo
      }
      if (xy.includes('R') || xy.includes('C')) {
        const origPath = statusTokens[++i];
        const normOrig = prefix && origPath?.startsWith(prefix) ? origPath.slice(prefix.length) : origPath;
        if (normOrig) deletedSet.add(normOrig);
        if (filePath) changedSet.add(filePath);
      } else if (xy.includes('D')) {
        deletedSet.add(filePath);
      } else {
        changedSet.add(filePath);
      }
    }
  }

  const allTouched = new Set([...changedSet, ...deletedSet]);
  const affected = new Set<string>();
  const mappedFiles = new Set<string>();

  // Map via module_tree.json (including ancestor overview pages!)
  const treePath = path.join(currentDir, 'module_tree.json');
  if (fs.existsSync(treePath)) {
    let tree: ModuleTree;
    try {
      tree = JSON.parse(fs.readFileSync(treePath, 'utf8')) as ModuleTree;
    } catch (err) {
      throw new Error(
        `Failed to parse wiki/current/module_tree.json: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const visit = (node: ModuleNode, ancestors: string[]): void => {
      const hit = node.files.some((f) => allTouched.has(f));
      if (hit) {
        for (const f of node.files) {
          if (allTouched.has(f)) mappedFiles.add(f);
        }
        affected.add(toPosixPath(node.wiki_page));
        for (const anc of ancestors) affected.add(anc);
        if (fs.existsSync(path.join(currentDir, 'overview.md'))) {
          affected.add('wiki/current/overview.md');
        }
      }
      for (const child of node.children) {
        visit(child, [...ancestors, toPosixPath(node.wiki_page)]);
      }
    };
    for (const mod of tree.modules) visit(mod, []);
  }

  // Map via .claims/*.claims.json + evaluate live 3-state claim drift
  const claimEval = evaluateAllClaims(projectDir);
  for (const stale of claimEval.stale) {
    affected.add(toPosixPath(stale.page));
    const srcFile = toPosixPath(stale.source.split('#')[0]);
    if (allTouched.has(srcFile)) mappedFiles.add(srcFile);
  }
  const claimsDir = path.join(currentDir, '.claims');
  if (fs.existsSync(claimsDir)) {
    for (const file of fs.readdirSync(claimsDir)) {
      if (!file.endsWith('.json')) continue;
      const fullSidecar = path.join(claimsDir, file);
      let sidecar: ClaimsSidecar;
      try {
        sidecar = JSON.parse(fs.readFileSync(fullSidecar, 'utf8')) as ClaimsSidecar;
      } catch (err) {
        throw new Error(
          `Failed to parse wiki/current/.claims/${file}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      for (const claim of sidecar.claims ?? []) {
        const srcFile = toPosixPath(claim.source.split('#')[0]);
        if (allTouched.has(srcFile)) {
          mappedFiles.add(srcFile);
          // Only mark page affected when claim is unstamped or stale (not merely relocated/verified)
          if (!claim.snippet_hash) {
            affected.add(toPosixPath(sidecar.page));
          }
        }
      }
    }
  }

  // Map via frontmatter sources[]
  for (const [srcFile, pages] of sourcesMap) {
    if (allTouched.has(srcFile)) {
      mappedFiles.add(srcFile);
      for (const p of pages) affected.add(p);
    }
  }

  const unmappedChangedFiles = Array.from(changedSet)
    .filter((f) => !mappedFiles.has(f) && CODE_EXTENSIONS.has(path.extname(f).toLowerCase()))
    .sort();

  return {
    isGitRepo: gitAvailable,
    sinceRef: resolvedRef,
    changedFiles: Array.from(changedSet).sort(),
    deletedFiles: Array.from(deletedSet).sort(),
    affectedPages: Array.from(affected).sort(),
    unmappedChangedFiles,
    staleClaims: claimEval.stale,
    relocatedClaims: claimEval.relocated,
    warnings,
  };
}

export interface WikiBoundaryResult {
  ok: boolean;
  violations: string[];
}

/**
 * Checks git working tree to ensure wiki maintenance did not modify wiki/artifacts/ or wiki/changes/.
 */
export function checkWikiBoundary(projectDir: string): WikiBoundaryResult {
  if (!isGitRepo(projectDir)) {
    return { ok: true, violations: [] };
  }
  const prefix = getGitPrefix(projectDir);
  const statusBuf = execFileSync('git', ['status', '--porcelain', '-z', '-uall'], {
    cwd: projectDir,
  });
  const tokens = statusBuf.toString('utf8').split('\0').filter(Boolean);
  const violations: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    const xy = entry.slice(0, 2);
    let filePath = entry.slice(3);
    if (prefix && filePath.startsWith(prefix)) {
      filePath = filePath.slice(prefix.length);
    } else if (prefix) {
      continue;
    }
    if (xy.includes('R') || xy.includes('C')) i++;
    if (filePath.startsWith('wiki/artifacts/') || filePath.startsWith('wiki/changes/')) {
      violations.push(filePath);
    }
  }

  return { ok: violations.length === 0, violations };
}

function getWikiRunPath(projectDir: string): string {
  return path.join(getWikiCurrentDir(projectDir), '.run.json');
}

export function getWikiRunStatus(projectDir: string): WikiRunState | null {
  const runPath = getWikiRunPath(projectDir);
  if (!fs.existsSync(runPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(runPath, 'utf8')) as WikiRunState;
  } catch {
    return null;
  }
}

export interface PlanWikiRunOptions {
  mode: 'init' | 'update';
  sinceRef?: string;
  reset?: boolean;
}

/**
 * Builds or resumes a durable wave-ordered page job queue at wiki/current/.run.json.
 * In update mode, auto-relocates shifted claims first and surfaces only truly stale claims.
 */
export function planWikiRun(projectDir: string, options: PlanWikiRunOptions): WikiRunState {
  const currentDir = getWikiCurrentDir(projectDir);
  const runPath = getWikiRunPath(projectDir);

  if (!options.reset && fs.existsSync(runPath)) {
    const existing = getWikiRunStatus(projectDir);
    if (existing && existing.status === 'in_progress' && existing.mode === options.mode) {
      return existing;
    }
  }

  let tree: ModuleTree;
  const treePath = path.join(currentDir, 'module_tree.json');
  if (fs.existsSync(treePath)) {
    tree = JSON.parse(fs.readFileSync(treePath, 'utf8')) as ModuleTree;
  } else {
    tree = scanProjectForWiki(projectDir);
  }

  // Flatten module tree
  const nodeById = new Map<string, ModuleNode>();
  const parentNodes: ModuleNode[] = [];
  const walk = (n: ModuleNode): void => {
    nodeById.set(n.id, n);
    if (n.children.length > 0) parentNodes.push(n);
    for (const c of n.children) walk(c);
  };
  for (const m of tree.modules) walk(m);

  const jobs: WikiPageJob[] = [];
  const waves: string[][] = [];

  if (options.mode === 'init') {
    const leafWaves = tree.generation_waves ?? [
      Array.from(nodeById.values())
        .filter((n) => n.children.length === 0)
        .map((n) => n.id)
        .sort(),
    ];

    leafWaves.forEach((waveIds, wIdx) => {
      const jobIds: string[] = [];
      for (const modId of waveIds) {
        const mod = nodeById.get(modId);
        if (!mod) continue;
        jobs.push({
          id: mod.id,
          page: toPosixPath(mod.wiki_page),
          kind: 'leaf',
          wave: wIdx,
          depends_on: (mod.depends_on ?? []).filter((d) => nodeById.has(d)),
          files: mod.files,
          stale_claims: [],
          status: fs.existsSync(path.join(projectDir, mod.wiki_page)) ? 'done' : 'pending',
        });
        jobIds.push(mod.id);
      }
      if (jobIds.length > 0) waves.push(jobIds);
    });

    // Parent overview wave
    const parentWaveIdx = waves.length;
    const parentJobIds: string[] = [];
    for (const p of parentNodes.sort((a, b) => a.id.localeCompare(b.id))) {
      jobs.push({
        id: p.id,
        page: toPosixPath(p.wiki_page),
        kind: 'parent_overview',
        wave: parentWaveIdx,
        depends_on: p.children.map((c) => c.id),
        files: p.files,
        stale_claims: [],
        status: fs.existsSync(path.join(projectDir, p.wiki_page)) ? 'done' : 'pending',
      });
      parentJobIds.push(p.id);
    }
    if (parentJobIds.length > 0) waves.push(parentJobIds);

    // Architecture & synthesis wave
    const archWaveIdx = waves.length;
    const archSpecs: Array<{ id: string; page: string; kind: WikiPageJob['kind'] }> = [
      { id: 'arch-system-context', page: 'wiki/current/architecture/system-context.md', kind: 'architecture' },
      { id: 'arch-data-flow', page: 'wiki/current/architecture/data-flow.md', kind: 'architecture' },
      { id: 'arch-tech-stack', page: 'wiki/current/architecture/tech-stack.md', kind: 'architecture' },
      { id: 'dependencies', page: 'wiki/current/dependencies.md', kind: 'architecture' },
      { id: 'workflow-local-dev', page: 'wiki/current/workflows/local-dev.md', kind: 'synthesis' },
      { id: 'workflow-build-and-test', page: 'wiki/current/workflows/build-and-test.md', kind: 'synthesis' },
      { id: 'overview', page: 'wiki/current/overview.md', kind: 'synthesis' },
      { id: 'glossary', page: 'wiki/current/glossary.md', kind: 'synthesis' },
    ];
    for (const s of archSpecs) {
      jobs.push({
        id: s.id,
        page: s.page,
        kind: s.kind,
        wave: archWaveIdx,
        depends_on: parentJobIds.length > 0 ? parentJobIds : (leafWaves[leafWaves.length - 1] ?? []),
        files: [],
        stale_claims: [],
        status: fs.existsSync(path.join(projectDir, s.page)) ? 'done' : 'pending',
      });
    }
    waves.push(archSpecs.map((s) => s.id));
  } else {
    // Update mode: relocate shifted claims first so only truly stale claims enter jobs
    relocateClaims(projectDir);
    const diff = findAffectedWikiPages(projectDir, options.sinceRef);
    const staleByPage = new Map<string, ClaimDriftEntry[]>();
    for (const sc of diff.staleClaims) {
      const p = toPosixPath(sc.page);
      if (!staleByPage.has(p)) staleByPage.set(p, []);
      staleByPage.get(p)!.push(sc);
    }

    const waveIds: string[] = [];
    for (const page of diff.affectedPages) {
      const id = page.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();
      const kind: WikiPageJob['kind'] = page.includes('/architecture/') || page.endsWith('/dependencies.md')
        ? 'architecture'
        : page.endsWith('/overview.md')
          ? 'synthesis'
          : 'leaf';
      jobs.push({
        id,
        page,
        kind,
        wave: 0,
        depends_on: [],
        files: diff.changedFiles,
        stale_claims: staleByPage.get(page) ?? [],
        status: 'pending',
      });
      waveIds.push(id);
    }
    if (waveIds.length > 0) waves.push(waveIds);
  }

  const now = new Date().toISOString();
  const state: WikiRunState = {
    version: 1,
    mode: options.mode,
    status: 'in_progress',
    base_commit: getGitHeadShort(projectDir),
    since_ref: options.sinceRef ?? null,
    started_at: now,
    updated_at: now,
    completed_at: null,
    waves,
    jobs,
  };

  fs.mkdirSync(currentDir, { recursive: true });
  writeFileAtomic(runPath, JSON.stringify(state, null, 2) + '\n');
  return state;
}

export function markWikiJobDone(projectDir: string, jobIdOrPage: string): WikiRunState {
  const run = getWikiRunStatus(projectDir);
  if (!run) {
    throw new Error(`No active wiki run found at wiki/current/.run.json.`);
  }
  const job = run.jobs.find((j) => j.id === jobIdOrPage || j.page === toPosixPath(jobIdOrPage));
  if (!job) {
    throw new Error(`Wiki job '${jobIdOrPage}' not found in .run.json.`);
  }
  job.status = 'done';
  run.updated_at = new Date().toISOString();
  writeFileAtomic(getWikiRunPath(projectDir), JSON.stringify(run, null, 2) + '\n');
  return run;
}

export interface FinishWikiRunResult {
  ok: boolean;
  relocated: number;
  stamped: number;
  checked: number;
  issues: WikiLintIssue[];
  boundaryViolations: string[];
  stampErrors: Array<{ sidecar: string; source: string; reason: string }>;
}

/**
 * Fail-closed finalizer: relocates shifted claims, stamps fresh snippet hashes,
 * rebuilds indexes + graph.json, runs strict lint + boundary checks, and seals .run.json.
 */
export function finishWikiRun(projectDir: string): FinishWikiRunResult {
  const relocRes = relocateClaims(projectDir);
  const stampRes = stampAllClaims(projectDir);
  generateWikiIndexes(projectDir);
  const lintRes = lintWiki(projectDir, { strict: true });
  const boundaryRes = checkWikiBoundary(projectDir);

  const ok =
    stampRes.errors.length === 0 && lintRes.ok && boundaryRes.ok;

  if (ok) {
    const run = getWikiRunStatus(projectDir);
    if (run) {
      const now = new Date().toISOString();
      for (const j of run.jobs) {
        if (fs.existsSync(path.join(projectDir, j.page))) j.status = 'done';
      }
      run.status = 'completed';
      run.updated_at = now;
      run.completed_at = now;
      writeFileAtomic(getWikiRunPath(projectDir), JSON.stringify(run, null, 2) + '\n');
    }
  }

  return {
    ok,
    relocated: relocRes.claimsRelocated,
    stamped: stampRes.claimsStamped,
    checked: lintRes.checked,
    issues: lintRes.issues,
    boundaryViolations: boundaryRes.violations,
    stampErrors: stampRes.errors,
  };
}
