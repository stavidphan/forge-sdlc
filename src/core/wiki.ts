import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type {
  ClaimsSidecar,
  ModuleNode,
  ModuleTree,
  ProfileName,
  WikiPageFrontmatter,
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
import { validateWikiPageFrontmatter } from './schema.js';
import { readRegistry } from './registry.js';
import { listChangeStates } from './state.js';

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
): ModuleNode[] {
  const chunks: ModuleNode[] = [];
  for (let i = 0; i < files.length; i += threshold) {
    const partIndex = Math.floor(i / threshold) + 1;
    const partFiles = files.slice(i, i + threshold);
    chunks.push({
      id: `${baseId}-part-${partIndex}`,
      name: `${baseName}-part-${partIndex}`,
      scope,
      path: relDir,
      wiki_page: `${wikiPrefix}/${baseName}/part-${partIndex}.md`,
      files: partFiles,
      children: [],
    });
  }
  return chunks;
}

function buildModuleNode(
  absDir: string,
  projectDir: string,
  threshold: number,
  wikiPrefix: string,
  depth: number,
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

  // If max depth reached or no subdirectories, split deterministically into bounded chunks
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
      children: chunkFilesToNodes(id, name, scope, relDir, wikiPrefix, allFiles, threshold),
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
      const child = buildModuleNode(full, projectDir, threshold, `${wikiPrefix}/${name}`, depth + 1);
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

  const modules: ModuleNode[] = [];
  const rootDirectFiles: string[] = [];

  for (const entry of fs
    .readdirSync(projectDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(projectDir, entry.name);
    if (entry.isDirectory()) {
      if (shouldIgnoreDir(entry.name, projectDir, projectDir)) continue;
      const node = buildModuleNode(full, projectDir, threshold, 'wiki/current/modules', 0);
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

  const tree: ModuleTree = {
    generated_at: new Date().toISOString(),
    commit: getGitHeadShort(projectDir),
    profiles,
    modules,
  };

  const currentDir = getWikiCurrentDir(projectDir);
  fs.mkdirSync(currentDir, { recursive: true });
  writeFileAtomic(
    path.join(currentDir, 'module_tree.json'),
    JSON.stringify(tree, null, 2) + '\n',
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

export function lintWiki(projectDir: string): WikiLintResult {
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
  const linkedPages = new Set<string>();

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
            linkedPages.add(toPosixPath(path.relative(projectDir, targetAbs)));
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
          }
        }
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

  // Validate .claims/*.claims.json sidecars
  const claimsDir = path.join(currentDir, '.claims');
  if (fs.existsSync(claimsDir)) {
    for (const file of fs.readdirSync(claimsDir)) {
      if (!file.endsWith('.json')) continue;
      const relSidecar = `wiki/current/.claims/${file}`;
      try {
        const sidecar = JSON.parse(
          fs.readFileSync(path.join(claimsDir, file), 'utf8'),
        ) as ClaimsSidecar;
        if (!sidecar.page || !fs.existsSync(path.join(projectDir, sidecar.page))) {
          issues.push({
            file: relSidecar,
            message: `Claims sidecar references missing wiki page '${sidecar.page ?? ''}'.`,
          });
        }
        for (const claim of sidecar.claims ?? []) {
          const srcFile = claim.source.split('#')[0];
          if (!fs.existsSync(path.resolve(projectDir, srcFile))) {
            issues.push({
              file: relSidecar,
              message: `Claim source file not found: '${srcFile}'.`,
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

  return { ok: issues.length === 0, checked, issues };
}

export interface AffectedWikiResult {
  isGitRepo: boolean;
  sinceRef: string | null;
  changedFiles: string[];
  deletedFiles: string[];
  affectedPages: string[];
  unmappedChangedFiles: string[];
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

  // Map via .claims/*.claims.json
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
          affected.add(toPosixPath(sidecar.page));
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
