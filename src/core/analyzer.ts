import fs from 'node:fs';
import path from 'node:path';
import type {
  CodeFileNode,
  CodeGraph,
  CodeSymbol,
  ConfigArtifactNode,
  ModuleDependencyEdge,
  ModuleNode,
} from './types.js';
import { toPosixPath } from './paths.js';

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
  '.agents',
]);

const JS_TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue'];

/**
 * Strips comments and string literal bodies while preserving exact newline counts
 * so extracted line numbers remain 100% accurate.
 */
export function stripCommentsPreservingLines(raw: string, language: CodeFileNode['language']): string {
  if (language === 'py') {
    const out: string[] = [];
    let i = 0;
    const n = raw.length;
    while (i < n) {
      const ch = raw[i];
      if (ch === '#') {
        while (i < n && raw[i] !== '\n') i++;
        continue;
      }
      if (raw.startsWith('"""', i) || raw.startsWith("'''", i)) {
        const quote = raw.slice(i, i + 3);
        i += 3;
        while (i < n && !raw.startsWith(quote, i)) {
          if (raw[i] === '\n') out.push('\n');
          i++;
        }
        i += 3;
        continue;
      }
      out.push(ch);
      i++;
    }
    return out.join('');
  }

  // C-like comments (TS/JS/Java/Kotlin/Go/Rust/Vue script)
  const out: string[] = [];
  let i = 0;
  const n = raw.length;
  while (i < n) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (ch === '/' && next === '/') {
      while (i < n && raw[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(raw[i] === '*' && raw[i + 1] === '/')) {
        if (raw[i] === '\n') out.push('\n');
        i++;
      }
      i += 2;
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

function detectLanguage(filePath: string): CodeFileNode['language'] {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') return 'ts';
  if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') return 'js';
  if (ext === '.vue') return 'vue';
  if (ext === '.py') return 'py';
  if (ext === '.java') return 'java';
  if (ext === '.kt') return 'kt';
  if (ext === '.go') return 'go';
  if (ext === '.rs') return 'rs';
  return 'other';
}

function extractTsJs(clean: string): { imports: string[]; symbols: CodeSymbol[] } {
  const imports = new Set<string>();
  const symbols: CodeSymbol[] = [];
  const lines = clean.split('\n');

  const importPatterns = [
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const regex of importPatterns) {
    let m: RegExpExecArray | null;
    while ((m = regex.exec(clean)) !== null) {
      if (m[1]) imports.add(m[1]);
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    let m: RegExpExecArray | null;

    if ((m = /^\s*(export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[<(]/.exec(line))) {
      symbols.push({ name: m[2], kind: 'function', line: lineNo, exported: Boolean(m[1]) });
    } else if ((m = /^\s*(export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(line))) {
      symbols.push({ name: m[2], kind: 'class', line: lineNo, exported: Boolean(m[1]) });
    } else if ((m = /^\s*(export\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(line))) {
      symbols.push({ name: m[2], kind: 'interface', line: lineNo, exported: Boolean(m[1]) });
    } else if ((m = /^\s*(export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:=|<)/.exec(line))) {
      symbols.push({ name: m[2], kind: 'type', line: lineNo, exported: Boolean(m[1]) });
    } else if ((m = /^\s*(export\s+)const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\(|[A-Za-z_$])/.exec(line))) {
      symbols.push({ name: m[2], kind: 'const', line: lineNo, exported: true });
    } else if ((m = /^\s*(export\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(line))) {
      symbols.push({ name: m[2], kind: 'enum', line: lineNo, exported: Boolean(m[1]) });
    }
  }

  return { imports: Array.from(imports), symbols };
}

function extractPython(clean: string): { imports: string[]; symbols: CodeSymbol[] } {
  const imports = new Set<string>();
  const symbols: CodeSymbol[] = [];
  const lines = clean.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    let m: RegExpExecArray | null;

    if ((m = /^\s*from\s+(\.+[\w.]*|[\w.]+)\s+import\s+(.+)$/.exec(line))) {
      const mod = m[1];
      imports.add(mod);
      if (mod.endsWith('.')) {
        for (const part of m[2].split(',')) {
          const name = part.trim().split(/\s+as\s+/)[0]?.trim();
          if (name && name !== '*') imports.add(`${mod}${name}`);
        }
      }
    } else if ((m = /^\s*import\s+(.+)$/.exec(line))) {
      for (const part of m[1].split(',')) {
        const mod = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (mod) imports.add(mod);
      }
    }

    if ((m = /^@(?:app|router)\.(get|post|put|patch|delete|websocket)\(\s*['"]([^'"]+)['"]/.exec(line.trim()))) {
      symbols.push({ name: `${m[1].toUpperCase()} ${m[2]}`, kind: 'route', line: lineNo, exported: true });
    } else if ((m = /^class\s+([A-Za-z_]\w*)/.exec(line))) {
      symbols.push({ name: m[1], kind: 'class', line: lineNo, exported: !m[1].startsWith('_') });
    } else if ((m = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line))) {
      symbols.push({ name: m[1], kind: 'function', line: lineNo, exported: !m[1].startsWith('_') });
    }
  }

  return { imports: Array.from(imports), symbols };
}

function extractJavaKotlin(clean: string): { imports: string[]; symbols: CodeSymbol[] } {
  const imports = new Set<string>();
  const symbols: CodeSymbol[] = [];
  const lines = clean.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    let m: RegExpExecArray | null;

    if ((m = /^\s*import\s+(?:static\s+)?([\w.]+)(?:\.\*)?;?\s*$/.exec(line))) {
      imports.add(m[1]);
    } else if ((m = /^\s*(?:public\s+|internal\s+)?(?:abstract\s+|final\s+|sealed\s+|data\s+)?(class|interface|enum|record)\s+([A-Za-z_]\w*)/.exec(line))) {
      const kind = m[1] as CodeSymbol['kind'];
      symbols.push({ name: m[2], kind, line: lineNo, exported: true });
    } else if ((m = /^\s*@(GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping)\(\s*(?:value\s*=\s*)?['"]([^'"]+)['"]/.exec(line))) {
      symbols.push({ name: `${m[1]} ${m[2]}`, kind: 'route', line: lineNo, exported: true });
    }
  }

  return { imports: Array.from(imports), symbols };
}

function extractGoRust(clean: string, lang: 'go' | 'rs'): { imports: string[]; symbols: CodeSymbol[] } {
  const imports = new Set<string>();
  const symbols: CodeSymbol[] = [];
  const lines = clean.split('\n');

  if (lang === 'go') {
    let inImportBlock = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      const lineNo = i + 1;
      let m: RegExpExecArray | null;
      if (/^import\s*\($/.test(line)) {
        inImportBlock = true;
        continue;
      }
      if (inImportBlock) {
        if (line === ')') {
          inImportBlock = false;
        } else if ((m = /"([^"]+)"/.exec(line))) {
          imports.add(m[1]);
        }
        continue;
      }
      if ((m = /^import\s+(?:[\w.]+\s+)?"([^"]+)"/.exec(line))) imports.add(m[1]);
      if ((m = /^func\s+(?:\([^)]+\)\s+)?([A-Za-z_]\w*)\s*\(/.exec(line))) {
        symbols.push({ name: m[1], kind: 'function', line: lineNo, exported: /^[A-Z]/.test(m[1]) });
      } else if ((m = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)/.exec(line))) {
        symbols.push({
          name: m[1],
          kind: m[2] === 'struct' ? 'struct' : 'interface',
          line: lineNo,
          exported: /^[A-Z]/.test(m[1]),
        });
      }
    }
  } else {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      const lineNo = i + 1;
      let m: RegExpExecArray | null;
      if ((m = /^(?:pub\s+)?mod\s+([A-Za-z_]\w*)/.exec(line))) imports.add(`mod:${m[1]}`);
      else if ((m = /^(?:pub\s+)?use\s+([\w:]+)/.exec(line))) imports.add(m[1]);
      if ((m = /^(pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/.exec(line))) {
        symbols.push({ name: m[2], kind: 'function', line: lineNo, exported: Boolean(m[1]) });
      } else if ((m = /^(pub\s+)?(struct|enum|trait)\s+([A-Za-z_]\w*)/.exec(line))) {
        symbols.push({ name: m[3], kind: m[2] as CodeSymbol['kind'], line: lineNo, exported: Boolean(m[1]) });
      }
    }
  }
  return { imports: Array.from(imports), symbols };
}

function loadTsConfigPaths(projectDir: string): Array<{ prefix: string; targets: string[] }> {
  const tsconfigPath = path.join(projectDir, 'tsconfig.json');
  if (!fs.existsSync(tsconfigPath)) return [];
  try {
    const raw = fs.readFileSync(tsconfigPath, 'utf8');
    // Strip simple line comments to tolerate JSONC in tsconfig.json
    const cleaned = stripCommentsPreservingLines(raw, 'ts');
    const parsed = JSON.parse(cleaned) as {
      compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
    };
    const baseUrl = parsed.compilerOptions?.baseUrl ?? '.';
    const paths = parsed.compilerOptions?.paths ?? {};
    return Object.entries(paths).map(([pattern, targets]) => ({
      prefix: pattern.replace(/\*$/, ''),
      targets: targets.map((t) => path.posix.join(toPosixPath(baseUrl), t.replace(/\*$/, ''))),
    }));
  } catch {
    return [];
  }
}

function resolveImportToFile(
  sourceFile: string,
  spec: string,
  language: CodeFileNode['language'],
  fileSet: Set<string>,
  javaPackageIndex: Map<string, string>,
  tsPaths: Array<{ prefix: string; targets: string[] }>,
): string | null {
  const dir = path.posix.dirname(sourceFile);

  const tryJsCandidates = (base: string): string | null => {
    const norm = path.posix.normalize(base);
    if (fileSet.has(norm)) return norm;
    // ESM TypeScript imports often use .js/.mjs/.cjs extension pointing to .ts/.tsx
    const extStripped = norm.replace(/\.(mjs|cjs|js|jsx)$/i, '');
    if (extStripped !== norm) {
      for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx']) {
        if (fileSet.has(extStripped + ext)) return extStripped + ext;
      }
    }
    for (const ext of JS_TS_EXTENSIONS) {
      if (fileSet.has(norm + ext)) return norm + ext;
      if (fileSet.has(path.posix.join(norm, `index${ext}`))) {
        return path.posix.join(norm, `index${ext}`);
      }
    }
    return null;
  };

  if (language === 'ts' || language === 'js' || language === 'vue') {
    if (spec.startsWith('./') || spec.startsWith('../')) {
      return tryJsCandidates(path.posix.join(dir, spec));
    }
    for (const alias of tsPaths) {
      if (alias.prefix && spec.startsWith(alias.prefix)) {
        const rest = spec.slice(alias.prefix.length);
        for (const target of alias.targets) {
          const hit = tryJsCandidates(path.posix.join(target, rest));
          if (hit) return hit;
        }
      }
    }
    return null;
  }

  if (language === 'py') {
    if (spec.startsWith('.')) {
      const dotMatch = /^(\.+)(.*)$/.exec(spec);
      if (!dotMatch) return null;
      const levelsUp = dotMatch[1].length - 1;
      let baseDir = dir;
      for (let i = 0; i < levelsUp; i++) baseDir = path.posix.dirname(baseDir);
      const rest = dotMatch[2].replace(/\./g, '/');
      const candBase = rest ? path.posix.join(baseDir, rest) : baseDir;
      if (fileSet.has(`${candBase}.py`)) return `${candBase}.py`;
      if (fileSet.has(path.posix.join(candBase, '__init__.py'))) {
        return path.posix.join(candBase, '__init__.py');
      }
      return null;
    }
    const relMod = spec.replace(/\./g, '/');
    for (const f of fileSet) {
      if (!f.endsWith('.py')) continue;
      if (f === `${relMod}.py` || f.endsWith(`/${relMod}.py`)) return f;
      if (f === `${relMod}/__init__.py` || f.endsWith(`/${relMod}/__init__.py`)) return f;
    }
    return null;
  }

  if (language === 'java' || language === 'kt') {
    return javaPackageIndex.get(spec) ?? null;
  }

  if (language === 'rs' && spec.startsWith('mod:')) {
    const modName = spec.slice(4);
    const c1 = path.posix.join(dir, `${modName}.rs`);
    const c2 = path.posix.join(dir, modName, 'mod.rs');
    if (fileSet.has(c1)) return c1;
    if (fileSet.has(c2)) return c2;
  }

  return null;
}

export function collectConfigArtifacts(projectDir: string): ConfigArtifactNode[] {
  const artifacts: ConfigArtifactNode[] = [];
  const seen = new Set<string>();

  const add = (rel: string, kind: ConfigArtifactNode['kind']): void => {
    const norm = toPosixPath(rel);
    if (!seen.has(norm)) {
      seen.add(norm);
      artifacts.push({ path: norm, kind });
    }
  };

  function walk(dir: string, depth: number): void {
    if (depth > 3 || !fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === '.github') {
          const wfDir = path.join(dir, '.github', 'workflows');
          if (fs.existsSync(wfDir)) {
            for (const wf of fs.readdirSync(wfDir)) {
              if (wf.endsWith('.yml') || wf.endsWith('.yaml')) {
                add(path.relative(projectDir, path.join(wfDir, wf)), 'ci');
              }
            }
          }
          continue;
        }
        if (ALWAYS_IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        const name = entry.name;
        const rel = path.relative(projectDir, path.join(dir, name));
        if (name === 'package.json') add(rel, 'package');
        else if (['pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile'].includes(name)) add(rel, 'python');
        else if (['pom.xml', 'build.gradle', 'build.gradle.kts'].includes(name)) add(rel, 'java');
        else if (name.startsWith('vite.config.')) add(rel, 'vite');
        else if (/^Dockerfile(\.|$)/i.test(name) || /^docker-compose.*\.ya?ml$/i.test(name)) add(rel, 'docker');
        else if (['tsconfig.json', 'vitest.config.ts', 'vitest.config.js'].includes(name)) add(rel, 'config');
      }
    }
  }

  walk(projectDir, 0);
  return artifacts.sort((a, b) => a.path.localeCompare(b.path));
}

export function analyzeCodeFiles(projectDir: string, relFiles: string[]): {
  files: CodeFileNode[];
  artifacts: ConfigArtifactNode[];
} {
  const fileSet = new Set(relFiles.map((f) => toPosixPath(f)));
  const tsPaths = loadTsConfigPaths(projectDir);
  const javaPackageIndex = new Map<string, string>();
  const rawNodes: Array<{ node: CodeFileNode; rawImports: string[] }> = [];

  for (const rel of Array.from(fileSet).sort()) {
    const abs = path.join(projectDir, rel);
    if (!fs.existsSync(abs)) continue;
    const raw = fs.readFileSync(abs, 'utf8');
    const language = detectLanguage(rel);
    const clean = stripCommentsPreservingLines(raw, language);
    const lineCount = raw.split('\n').length;

    let extracted: { imports: string[]; symbols: CodeSymbol[] } = { imports: [], symbols: [] };
    if (language === 'ts' || language === 'js' || language === 'vue') {
      extracted = extractTsJs(clean);
    } else if (language === 'py') {
      extracted = extractPython(clean);
    } else if (language === 'java' || language === 'kt') {
      const pkgMatch = /^\s*package\s+([\w.]+);?/m.exec(clean);
      if (pkgMatch) {
        const clsName = path.basename(rel, path.extname(rel));
        javaPackageIndex.set(`${pkgMatch[1]}.${clsName}`, rel);
      }
      extracted = extractJavaKotlin(clean);
    } else if (language === 'go' || language === 'rs') {
      extracted = extractGoRust(clean, language);
    }

    rawNodes.push({
      node: {
        path: rel,
        language,
        imports: extracted.imports,
        resolved_imports: [],
        symbols: extracted.symbols,
        lines: lineCount,
      },
      rawImports: extracted.imports,
    });
  }

  // Second pass: resolve imports to repository-local file paths
  for (const item of rawNodes) {
    const resolved = new Set<string>();
    for (const spec of item.rawImports) {
      const target = resolveImportToFile(
        item.node.path,
        spec,
        item.node.language,
        fileSet,
        javaPackageIndex,
        tsPaths,
      );
      if (target && target !== item.node.path) resolved.add(target);
    }
    item.node.resolved_imports = Array.from(resolved).sort();
  }

  return {
    files: rawNodes.map((r) => r.node),
    artifacts: collectConfigArtifacts(projectDir),
  };
}

/**
 * Groups files in an oversized directory by connected dependency components
 * so tightly coupled files stay together in the same bounded-context wiki chunk.
 */
export function clusterFilesByAffinity(
  files: string[],
  fileGraph: Map<string, CodeFileNode>,
  threshold: number,
): string[][] {
  const sorted = [...files].sort();
  const inSet = new Set(sorted);
  const adj = new Map<string, Set<string>>();
  for (const f of sorted) adj.set(f, new Set());

  for (const f of sorted) {
    const node = fileGraph.get(f);
    if (!node) continue;
    for (const target of node.resolved_imports) {
      if (inSet.has(target) && target !== f) {
        adj.get(f)!.add(target);
        adj.get(target)!.add(f);
      }
    }
  }

  const visited = new Set<string>();
  const components: string[][] = [];
  for (const f of sorted) {
    if (visited.has(f)) continue;
    const comp: string[] = [];
    const stack = [f];
    visited.add(f);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      comp.push(cur);
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          stack.push(nxt);
        }
      }
    }
    components.push(comp.sort());
  }

  // Sort components deterministically by first file; pack connected groups up to threshold
  components.sort((a, b) => a[0].localeCompare(b[0]));

  const chunks: string[][] = [];
  let current: string[] = [];
  for (const comp of components) {
    if (comp.length > threshold) {
      if (current.length > 0) {
        chunks.push(current);
        current = [];
      }
      for (let i = 0; i < comp.length; i += threshold) {
        chunks.push(comp.slice(i, i + threshold));
      }
      continue;
    }
    if (current.length > 0 && current.length + comp.length > threshold) {
      chunks.push(current);
      current = [];
    }
    current.push(...comp);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Computes module-level dependency edges, Tarjan SCC cycles, and Kahn level-wise
 * topological generation waves (Wave 0 = foundational leaves with 0 internal dependencies).
 */
export function computeModuleDependenciesAndWaves(
  modules: ModuleNode[],
  codeFiles: CodeFileNode[],
): {
  edges: ModuleDependencyEdge[];
  cycles: string[][];
  waves: string[][];
} {
  const allNodes: ModuleNode[] = [];
  const fileToModule = new Map<string, string>();
  const nodeById = new Map<string, ModuleNode>();

  const collect = (node: ModuleNode): void => {
    allNodes.push(node);
    nodeById.set(node.id, node);
    for (const f of node.files) {
      fileToModule.set(f, node.id);
    }
    for (const c of node.children) collect(c);
  };
  for (const m of modules) collect(m);

  // Leaf/owning modules participate in dependency edges
  const edgeCounts = new Map<string, number>();
  const dependsOn = new Map<string, Set<string>>();
  const dependedBy = new Map<string, Set<string>>();
  const symbolsCount = new Map<string, number>();

  for (const node of allNodes) {
    dependsOn.set(node.id, new Set());
    dependedBy.set(node.id, new Set());
    symbolsCount.set(node.id, 0);
  }

  for (const cf of codeFiles) {
    const fromMod = fileToModule.get(cf.path);
    if (!fromMod) continue;
    symbolsCount.set(fromMod, (symbolsCount.get(fromMod) ?? 0) + cf.symbols.length);
    for (const targetFile of cf.resolved_imports) {
      const toMod = fileToModule.get(targetFile);
      if (!toMod || toMod === fromMod) continue;
      dependsOn.get(fromMod)!.add(toMod);
      dependedBy.get(toMod)!.add(fromMod);
      const key = `${fromMod}->${toMod}`;
      edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
    }
  }

  for (const node of allNodes) {
    node.depends_on = Array.from(dependsOn.get(node.id) ?? []).sort();
    node.depended_by = Array.from(dependedBy.get(node.id) ?? []).sort();
    node.symbols_count = symbolsCount.get(node.id) ?? 0;
  }

  const edges: ModuleDependencyEdge[] = Array.from(edgeCounts.entries())
    .map(([k, count]) => {
      const [from, to] = k.split('->');
      return { from, to, count };
    })
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  // Tarjan SCC on leaf nodes (nodes that own files)
  const leafIds = allNodes
    .filter((n) => n.children.length === 0)
    .map((n) => n.id)
    .sort();
  const leafSet = new Set(leafIds);

  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    const neighbors = Array.from(dependsOn.get(v) ?? []).filter((w) => leafSet.has(w)).sort();
    for (const w of neighbors) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      sccs.push(scc.sort());
    }
  };

  for (const id of leafIds) {
    if (!indices.has(id)) strongConnect(id);
  }

  const cycles = sccs
    .filter((scc) => scc.length > 1)
    .sort((a, b) => a[0].localeCompare(b[0]));

  // Condense SCCs into a DAG and run level-wise Kahn sort (dependencies first!)
  const nodeToScc = new Map<string, number>();
  sccs.forEach((scc, sccIdx) => {
    for (const id of scc) nodeToScc.set(id, sccIdx);
  });

  // Edge direction in generation order: dependency SCC -> dependent SCC
  const sccDependents = new Map<number, Set<number>>();
  const sccInDegree = new Map<number, number>();
  for (let i = 0; i < sccs.length; i++) {
    sccDependents.set(i, new Set());
    sccInDegree.set(i, 0);
  }

  for (const id of leafIds) {
    const depIdx = nodeToScc.get(id)!;
    for (const target of dependsOn.get(id) ?? []) {
      if (!leafSet.has(target)) continue;
      const targetIdx = nodeToScc.get(target)!;
      if (targetIdx === depIdx) continue;
      // target must be generated before id
      if (!sccDependents.get(targetIdx)!.has(depIdx)) {
        sccDependents.get(targetIdx)!.add(depIdx);
        sccInDegree.set(depIdx, (sccInDegree.get(depIdx) ?? 0) + 1);
      }
    }
  }

  const waves: string[][] = [];
  let ready = Array.from(sccInDegree.entries())
    .filter(([, deg]) => deg === 0)
    .map(([i]) => i);

  while (ready.length > 0) {
    const waveIds = ready
      .flatMap((i) => sccs[i])
      .filter((id) => nodeById.has(id))
      .sort();
    waves.push(waveIds);

    const nextReady: number[] = [];
    for (const sccIdx of ready) {
      for (const nxt of sccDependents.get(sccIdx) ?? []) {
        const nd = (sccInDegree.get(nxt) ?? 1) - 1;
        sccInDegree.set(nxt, nd);
        if (nd === 0) nextReady.push(nxt);
      }
    }
    ready = nextReady;
  }

  return { edges, cycles, waves };
}

export function buildCodeGraph(
  projectDir: string,
  commit: string | null,
  modules: ModuleNode[],
  codeFiles: CodeFileNode[],
  artifacts: ConfigArtifactNode[],
): CodeGraph {
  const { edges, cycles } = computeModuleDependenciesAndWaves(modules, codeFiles);
  return {
    generated_at: new Date().toISOString(),
    commit,
    files: codeFiles,
    artifacts,
    module_edges: edges,
    cycles,
  };
}
