import fs from 'node:fs';
import path from 'node:path';
import type {
  ClaimDriftEntry,
  ClaimsSidecar,
  CodeGraph,
  WikiGraphNode,
  WikiPageFrontmatter,
  WikiPageType,
} from './types.js';
import { getWikiCurrentDir, toPosixPath } from './paths.js';
import { parseFrontmatter } from './frontmatter.js';
import { evaluateClaimEntry } from './claims.js';
import { loadOrBuildWikiGraph } from './graph.js';

export interface WikiSearchOptions {
  type?: WikiPageType;
  scope?: string;
  limit?: number;
}

export interface WikiSearchHit {
  id: string;
  page: string;
  type: WikiPageType;
  title: string;
  sectionAnchor: string | null;
  score: number;
  snippet: string;
  matchedClaims: string[];
  matchedSymbols: string[];
}

export interface WikiReadOptions {
  section?: string;
  withClaims?: boolean;
}

export interface WikiReadResult {
  id: string;
  page: string;
  frontmatter: Partial<WikiPageFrontmatter>;
  section: string | null;
  content: string;
  claims?: ClaimDriftEntry[];
}

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);
}

interface MarkdownSection {
  heading: string;
  anchor: string;
  body: string;
}

function splitMarkdownSections(body: string): MarkdownSection[] {
  const lines = body.split(/\r?\n/);
  const sections: MarkdownSection[] = [];
  let curHeading = 'Introduction';
  let curAnchor = '';
  let curLines: string[] = [];

  for (const line of lines) {
    const m = /^(#{1,6})\s+(.+)$/.exec(line);
    if (m) {
      if (curLines.some((l) => l.trim().length > 0)) {
        sections.push({ heading: curHeading, anchor: curAnchor, body: curLines.join('\n').trim() });
      }
      curHeading = m[2].trim();
      curAnchor = slugifyHeading(curHeading);
      curLines = [];
    } else {
      curLines.push(line);
    }
  }
  if (curLines.some((l) => l.trim().length > 0) || sections.length === 0) {
    sections.push({ heading: curHeading, anchor: curAnchor, body: curLines.join('\n').trim() });
  }
  return sections;
}

function loadClaimsByPage(currentDir: string): Map<string, { sidecarPath: string; sidecar: ClaimsSidecar }> {
  const map = new Map<string, { sidecarPath: string; sidecar: ClaimsSidecar }>();
  const claimsDir = path.join(currentDir, '.claims');
  if (!fs.existsSync(claimsDir)) return map;
  for (const file of fs.readdirSync(claimsDir)) {
    if (!file.endsWith('.json')) continue;
    const rel = `wiki/current/.claims/${file}`;
    try {
      const sidecar = JSON.parse(fs.readFileSync(path.join(claimsDir, file), 'utf8')) as ClaimsSidecar;
      if (sidecar.page) {
        map.set(toPosixPath(sidecar.page), { sidecarPath: rel, sidecar });
      }
    } catch {
      // ignore invalid JSON
    }
  }
  return map;
}

function loadSymbolsBySource(currentDir: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const cgPath = path.join(currentDir, 'code_graph.json');
  if (!fs.existsSync(cgPath)) return map;
  try {
    const cg = JSON.parse(fs.readFileSync(cgPath, 'utf8')) as CodeGraph;
    for (const f of cg.files) {
      map.set(
        toPosixPath(f.path),
        f.symbols.map((s) => s.name),
      );
    }
  } catch {
    // ignore invalid code_graph.json
  }
  return map;
}

function buildSnippet(text: string, queryTerms: string[]): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= 180) return clean;
  const lower = clean.toLowerCase();
  let firstIdx = -1;
  for (const term of queryTerms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) firstIdx = idx;
  }
  if (firstIdx === -1) return clean.slice(0, 177) + '...';
  const start = Math.max(0, firstIdx - 60);
  const end = Math.min(clean.length, start + 180);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < clean.length ? '...' : '';
  return prefix + clean.slice(start, end) + suffix;
}

/**
 * Zero-dependency BM25 + field-boosted local retrieval across wiki pages, headings,
 * grounded claims, source paths, and extracted code symbols.
 */
export function searchWiki(
  projectDir: string,
  query: string,
  options: WikiSearchOptions = {},
): WikiSearchHit[] {
  const currentDir = getWikiCurrentDir(projectDir);
  if (!fs.existsSync(currentDir)) return [];

  const queryTerms = Array.from(new Set(tokenize(query)));
  if (queryTerms.length === 0) return [];
  const lowerQuery = query.trim().toLowerCase();

  const claimsByPage = loadClaimsByPage(currentDir);
  const symbolsBySource = loadSymbolsBySource(currentDir);

  interface IndexedDoc {
    id: string;
    page: string;
    type: WikiPageType;
    title: string;
    sections: MarkdownSection[];
    claimTexts: string[];
    symbols: string[];
    fieldTokens: {
      titleId: string[];
      description: string[];
      headings: string[];
      sourcesSymbols: string[];
      claims: string[];
      body: string[];
    };
    totalLen: number;
  }

  const docs: IndexedDoc[] = [];

  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'index.md') {
        const rel = toPosixPath(path.relative(projectDir, full));
        const parsed = parseFrontmatter<Partial<WikiPageFrontmatter>>(fs.readFileSync(full, 'utf8'));
        const fm = parsed.frontmatter;
        const pageType = fm.type ?? 'module';
        if (options.type && pageType !== options.type) continue;
        if (options.scope && (fm.scope ?? '') !== options.scope) continue;

        const id = fm.id ?? rel;
        const title = fm.title ?? path.basename(rel, '.md');
        const sections = splitMarkdownSections(parsed.body);
        const claimEntry = claimsByPage.get(rel);
        const claimTexts = (claimEntry?.sidecar.claims ?? []).map((c) => `${c.statement} ${c.source} ${c.symbol ?? ''}`);
        const symbols: string[] = [];
        for (const s of fm.sources ?? []) {
          symbols.push(...(symbolsBySource.get(toPosixPath(s)) ?? []));
        }

        const titleId = tokenize(`${id} ${title}`);
        const description = tokenize(fm.description ?? '');
        const headings = tokenize(sections.map((s) => s.heading).join(' '));
        const sourcesSymbols = tokenize(`${(fm.sources ?? []).join(' ')} ${symbols.join(' ')}`);
        const claims = tokenize(claimTexts.join(' '));
        const body = tokenize(parsed.body);

        const totalLen = titleId.length + description.length + headings.length + sourcesSymbols.length + claims.length + body.length;
        docs.push({
          id,
          page: rel,
          type: pageType,
          title,
          sections,
          claimTexts,
          symbols: Array.from(new Set(symbols)),
          fieldTokens: { titleId, description, headings, sourcesSymbols, claims, body },
          totalLen: Math.max(1, totalLen),
        });
      }
    }
  };

  walk(currentDir);
  if (docs.length === 0) return [];

  const avgLen = docs.reduce((acc, d) => acc + d.totalLen, 0) / docs.length;
  const k1 = 1.2;
  const b = 0.75;

  // Compute document frequency per query term
  const df = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const d of docs) {
      const all = new Set([
        ...d.fieldTokens.titleId,
        ...d.fieldTokens.description,
        ...d.fieldTokens.headings,
        ...d.fieldTokens.sourcesSymbols,
        ...d.fieldTokens.claims,
        ...d.fieldTokens.body,
      ]);
      if (all.has(term)) count++;
    }
    df.set(term, count);
  }

  const hits: WikiSearchHit[] = [];

  for (const d of docs) {
    let score = 0;
    const countTerm = (tokens: string[], term: string): number => {
      let c = 0;
      for (const t of tokens) {
        if (t === term) c++;
        else if (t.includes(term) && term.length >= 3) c += 0.5;
      }
      return c;
    };

    for (const term of queryTerms) {
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + (docs.length - docFreq + 0.5) / (docFreq + 0.5));
      const weightedTf =
        4.0 * countTerm(d.fieldTokens.titleId, term) +
        3.0 * countTerm(d.fieldTokens.sourcesSymbols, term) +
        2.5 * countTerm(d.fieldTokens.description, term) +
        2.5 * countTerm(d.fieldTokens.headings, term) +
        2.0 * countTerm(d.fieldTokens.claims, term) +
        1.0 * countTerm(d.fieldTokens.body, term);
      if (weightedTf > 0) {
        score += idf * ((weightedTf * (k1 + 1)) / (weightedTf + k1 * (1 - b + (b * d.totalLen) / avgLen)));
      }
    }

    // Exact phrase bonus
    const fullLower = `${d.id} ${d.title} ${d.sections.map((s) => `${s.heading} ${s.body}`).join(' ')} ${d.claimTexts.join(' ')}`.toLowerCase();
    if (fullLower.includes(lowerQuery)) score += 2.0;

    if (score <= 0) continue;

    // Pick best matching section for snippet & anchor
    let bestSec: MarkdownSection | null = null;
    let bestSecScore = -1;
    for (const sec of d.sections) {
      const secText = `${sec.heading} ${sec.body}`.toLowerCase();
      let sScore = 0;
      for (const term of queryTerms) {
        if (secText.includes(term)) sScore += 1;
        if (sec.heading.toLowerCase().includes(term)) sScore += 2;
      }
      if (sScore > bestSecScore) {
        bestSecScore = sScore;
        bestSec = sec;
      }
    }

    const matchedClaims = d.claimTexts.filter((ct) =>
      queryTerms.some((t) => ct.toLowerCase().includes(t)),
    );
    const matchedSymbols = d.symbols.filter((sym) =>
      queryTerms.some((t) => sym.toLowerCase().includes(t)),
    );

    hits.push({
      id: d.id,
      page: d.page,
      type: d.type,
      title: d.title,
      sectionAnchor: bestSec?.anchor || null,
      score: Math.round(score * 1000) / 1000,
      snippet: buildSnippet(bestSec?.body ?? d.sections[0]?.body ?? '', queryTerms),
      matchedClaims: matchedClaims.slice(0, 3),
      matchedSymbols: matchedSymbols.slice(0, 5),
    });
  }

  hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return hits.slice(0, options.limit ?? 8);
}

function resolveWikiPagePath(projectDir: string, idOrPath: string): { rel: string; abs: string } | null {
  const currentDir = getWikiCurrentDir(projectDir);
  if (!fs.existsSync(currentDir)) return null;

  // Direct path match
  const asPath = path.resolve(projectDir, idOrPath);
  if (fs.existsSync(asPath) && fs.statSync(asPath).isFile()) {
    return { rel: toPosixPath(path.relative(projectDir, asPath)), abs: asPath };
  }

  // Match by frontmatter id or basename
  let found: { rel: string; abs: string } | null = null;
  const walk = (dir: string): void => {
    if (found) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'index.md') {
        const parsed = parseFrontmatter<Partial<WikiPageFrontmatter>>(fs.readFileSync(full, 'utf8'));
        if (parsed.frontmatter.id === idOrPath) {
          found = { rel: toPosixPath(path.relative(projectDir, full)), abs: full };
          return;
        }
      }
    }
  };
  walk(currentDir);
  return found;
}

export function readWikiPage(
  projectDir: string,
  idOrPath: string,
  options: WikiReadOptions = {},
): WikiReadResult {
  const resolved = resolveWikiPagePath(projectDir, idOrPath);
  if (!resolved) {
    throw new Error(`Wiki page not found for '${idOrPath}'.`);
  }

  const parsed = parseFrontmatter<Partial<WikiPageFrontmatter>>(fs.readFileSync(resolved.abs, 'utf8'));
  let content = parsed.body.trim();
  let matchedSection: string | null = null;

  if (options.section) {
    const sections = splitMarkdownSections(parsed.body);
    const needle = slugifyHeading(options.section);
    const hit = sections.find(
      (s) =>
        s.anchor === needle ||
        s.heading.toLowerCase().includes(options.section!.toLowerCase()),
    );
    if (!hit) {
      throw new Error(
        `Section '${options.section}' not found in ${resolved.rel}. Available sections: ${sections.map((s) => s.heading).join(', ')}`,
      );
    }
    matchedSection = hit.heading;
    content = `## ${hit.heading}\n\n${hit.body}`;
  }

  const result: WikiReadResult = {
    id: parsed.frontmatter.id ?? resolved.rel,
    page: resolved.rel,
    frontmatter: parsed.frontmatter,
    section: matchedSection,
    content,
  };

  if (options.withClaims) {
    const claimsByPage = loadClaimsByPage(getWikiCurrentDir(projectDir));
    const entry = claimsByPage.get(resolved.rel);
    result.claims = entry
      ? (entry.sidecar.claims ?? []).map((c) =>
          evaluateClaimEntry(projectDir, entry.sidecarPath, resolved.rel, c),
        )
      : [];
  }

  return result;
}

export function queryWikiGraph(projectDir: string, idOrPath?: string): {
  node: WikiGraphNode | null;
  totalNodes: number;
  totalEdges: number;
  nodes?: WikiGraphNode[];
} {
  const graph = loadOrBuildWikiGraph(projectDir);
  if (!idOrPath) {
    return {
      node: null,
      totalNodes: graph.nodes.length,
      totalEdges: graph.edges.length,
      nodes: graph.nodes,
    };
  }
  const norm = toPosixPath(idOrPath);
  const hit = graph.nodes.find((n) => n.id === idOrPath || n.path === norm) ?? null;
  if (!hit) {
    throw new Error(`Wiki graph node not found for '${idOrPath}'.`);
  }
  return {
    node: hit,
    totalNodes: graph.nodes.length,
    totalEdges: graph.edges.length,
  };
}
