import fs from 'node:fs';
import path from 'node:path';
import type {
  ModuleNode,
  ModuleTree,
  WikiGraph,
  WikiGraphEdge,
  WikiGraphNode,
  WikiPageFrontmatter,
} from './types.js';
import { getWikiCurrentDir, toPosixPath, writeFileAtomic } from './paths.js';
import { getGitHeadShort } from './config.js';
import { parseFrontmatter } from './frontmatter.js';
import { readRegistry } from './registry.js';

function stripCodeBlocks(markdown: string): string {
  return markdown.replace(/(?:```|~~~)[\s\S]*?(?:```|~~~)/g, '');
}

function collectWikiPages(currentDir: string, projectDir: string): Array<{
  rel: string;
  abs: string;
  fm: Partial<WikiPageFrontmatter>;
  body: string;
}> {
  const pages: Array<{
    rel: string;
    abs: string;
    fm: Partial<WikiPageFrontmatter>;
    body: string;
  }> = [];

  if (!fs.existsSync(currentDir)) return pages;

  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'index.md') {
        const raw = fs.readFileSync(full, 'utf8');
        const parsed = parseFrontmatter<Partial<WikiPageFrontmatter>>(raw);
        pages.push({
          rel: toPosixPath(path.relative(projectDir, full)),
          abs: full,
          fm: parsed.frontmatter,
          body: parsed.body,
        });
      }
    }
  }

  walk(currentDir);
  return pages;
}

export function buildWikiGraph(projectDir: string): WikiGraph {
  const currentDir = getWikiCurrentDir(projectDir);
  const pages = collectWikiPages(currentDir, projectDir);
  const nodeByPath = new Map<string, WikiGraphNode>();
  const nodeById = new Map<string, WikiGraphNode>();
  const edgeSet = new Set<string>();
  const edges: WikiGraphEdge[] = [];

  const addEdge = (from: string, to: string, kind: WikiGraphEdge['kind'], weight?: number): void => {
    const key = `${kind}:${from}->${to}`;
    if (edgeSet.has(key)) return;
    edgeSet.add(key);
    edges.push(weight !== undefined ? { from, to, kind, weight } : { from, to, kind });
  };

  for (const p of pages) {
    const id = p.fm.id ?? p.rel.replace(/[^a-zA-Z0-9]+/g, '-');
    const node: WikiGraphNode = {
      id,
      path: p.rel,
      type: p.fm.type ?? 'module',
      title: p.fm.title ?? path.basename(p.rel, '.md'),
      description: p.fm.description ?? '',
      scope: p.fm.scope ?? null,
      sources: (p.fm.sources ?? []).map((s) => toPosixPath(s)),
      prose_links: [],
      backlinks: [],
      code_depends_on: [],
      code_depended_by: [],
      governed_by_artifacts: [],
    };
    nodeByPath.set(p.rel, node);
    nodeById.set(id, node);
  }

  // 1. Prose markdown links between wiki/current/ pages (excluding index.md!)
  for (const p of pages) {
    const srcNode = nodeByPath.get(p.rel)!;
    const bodyNoCode = stripCodeBlocks(p.body);
    const linkRegex = /\[[^\]]+\]\(([^)\s]+)\)/g;
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(bodyNoCode)) !== null) {
      const href = match[1];
      if (/^[a-z]+:/i.test(href) || href.startsWith('#')) continue;
      const targetRel = href.split('#')[0];
      if (!targetRel) continue;
      const targetAbs = targetRel.startsWith('/')
        ? path.join(projectDir, targetRel)
        : path.resolve(path.dirname(p.abs), targetRel);
      const normTarget = toPosixPath(path.relative(projectDir, targetAbs));
      const dstNode = nodeByPath.get(normTarget);
      if (dstNode && dstNode.id !== srcNode.id) {
        if (!srcNode.prose_links.includes(dstNode.id)) srcNode.prose_links.push(dstNode.id);
        if (!dstNode.backlinks.includes(srcNode.id)) dstNode.backlinks.push(srcNode.id);
        addEdge(srcNode.id, dstNode.id, 'prose_link');
      }
    }
  }

  // 2. Code dependency edges from module_tree.json
  const treePath = path.join(currentDir, 'module_tree.json');
  if (fs.existsSync(treePath)) {
    try {
      const tree = JSON.parse(fs.readFileSync(treePath, 'utf8')) as ModuleTree;
      const modPageById = new Map<string, string>();
      const allMods: ModuleNode[] = [];
      const walkMod = (node: ModuleNode): void => {
        allMods.push(node);
        modPageById.set(node.id, toPosixPath(node.wiki_page));
        for (const c of node.children) walkMod(c);
      };
      for (const m of tree.modules) walkMod(m);

      for (const mod of allMods) {
        const srcPage = modPageById.get(mod.id);
        const srcNode = srcPage ? nodeByPath.get(srcPage) : undefined;
        if (!srcNode) continue;
        for (const depId of mod.depends_on ?? []) {
          const dstPage = modPageById.get(depId);
          const dstNode = dstPage ? nodeByPath.get(dstPage) : undefined;
          if (!dstNode || dstNode.id === srcNode.id) continue;
          if (!srcNode.code_depends_on.includes(dstNode.id)) srcNode.code_depends_on.push(dstNode.id);
          if (!dstNode.code_depended_by.includes(srcNode.id)) dstNode.code_depended_by.push(srcNode.id);
          addEdge(srcNode.id, dstNode.id, 'code_dependency');
        }
      }
    } catch {
      // ignore malformed module_tree.json here; lintWiki reports it explicitly
    }
  }

  // 3. Approved artifact governance edges from .forge/registry.yaml
  const registry = readRegistry(projectDir);
  for (const [key, entry] of Object.entries(registry.artifacts)) {
    if (entry.status !== 'approved') continue;
    const artifactAbs = path.join(projectDir, entry.path);
    const artifactText = fs.existsSync(artifactAbs) ? fs.readFileSync(artifactAbs, 'utf8') : '';
    for (const node of nodeByPath.values()) {
      const mentionsSource = node.sources.some((s) => artifactText.includes(s));
      const mentionsId = artifactText.includes(node.id) || artifactText.includes(node.path);
      if (mentionsSource || mentionsId) {
        if (!node.governed_by_artifacts.includes(key)) {
          node.governed_by_artifacts.push(key);
        }
        addEdge(key, node.id, 'artifact_governance');
      }
    }
  }

  const nodes = Array.from(nodeByPath.values())
    .map((n) => ({
      ...n,
      prose_links: n.prose_links.sort(),
      backlinks: n.backlinks.sort(),
      code_depends_on: n.code_depends_on.sort(),
      code_depended_by: n.code_depended_by.sort(),
      governed_by_artifacts: n.governed_by_artifacts.sort(),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const graph: WikiGraph = {
    generated_at: new Date().toISOString(),
    commit: getGitHeadShort(projectDir),
    nodes,
    edges: edges.sort((a, b) => a.kind.localeCompare(b.kind) || a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
  };

  fs.mkdirSync(currentDir, { recursive: true });
  writeFileAtomic(path.join(currentDir, 'graph.json'), JSON.stringify(graph, null, 2) + '\n');
  return graph;
}

export function loadOrBuildWikiGraph(projectDir: string): WikiGraph {
  const graphPath = path.join(getWikiCurrentDir(projectDir), 'graph.json');
  if (fs.existsSync(graphPath)) {
    try {
      return JSON.parse(fs.readFileSync(graphPath, 'utf8')) as WikiGraph;
    } catch {
      // rebuild below
    }
  }
  return buildWikiGraph(projectDir);
}
