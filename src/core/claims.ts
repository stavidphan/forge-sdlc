import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ClaimDriftEntry, ClaimEntry, ClaimsSidecar } from './types.js';
import { getWikiCurrentDir, toPosixPath, writeFileAtomic } from './paths.js';
import { getGitHeadShort } from './config.js';

export interface ParsedClaimSource {
  file: string;
  startLine: number | null;
  endLine: number | null;
}

export function parseClaimSource(source: string): ParsedClaimSource {
  const hashIdx = source.indexOf('#');
  if (hashIdx === -1) {
    return { file: toPosixPath(source.trim()), startLine: null, endLine: null };
  }
  const file = toPosixPath(source.slice(0, hashIdx).trim());
  const frag = source.slice(hashIdx + 1).trim();
  const rangeMatch = /^L(\d+)(?:-L?(\d+))?$/i.exec(frag);
  if (!rangeMatch) {
    return { file, startLine: null, endLine: null };
  }
  const startLine = parseInt(rangeMatch[1], 10);
  const endLine = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : startLine;
  return { file, startLine, endLine };
}

export function formatClaimSource(file: string, startLine: number, endLine: number): string {
  const norm = toPosixPath(file);
  if (startLine === endLine) return `${norm}#L${startLine}`;
  return `${norm}#L${startLine}-L${endLine}`;
}

export function computeSnippetHash(lines: string[]): string {
  const normalized = lines
    .map((l) => l.replace(/\r$/, '').trim())
    .filter((l) => l.length > 0)
    .join('\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16);
}

function readSourceLines(projectDir: string, relFile: string): string[] | null {
  const abs = path.resolve(projectDir, relFile);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
  return fs.readFileSync(abs, 'utf8').split(/\r?\n/);
}

function findRelocatedRange(
  fileLines: string[],
  origStart: number,
  windowSize: number,
  targetHash: string,
  symbol?: string,
): { startLine: number; endLine: number } | null {
  if (windowSize <= 0 || windowSize > fileLines.length) return null;

  let best: { startLine: number; endLine: number; score: number } | null = null;
  const maxStart = fileLines.length - windowSize;

  for (let i = 0; i <= maxStart; i++) {
    const slice = fileLines.slice(i, i + windowSize);
    if (computeSnippetHash(slice) !== targetHash) continue;
    const candidateStart = i + 1;
    const dist = Math.abs(candidateStart - origStart);
    const hasSymbol = symbol ? slice.some((l) => l.includes(symbol)) : false;
    // Prefer symbol match first, then closest line offset
    const score = (hasSymbol ? 0 : 1_000_000) + dist;
    if (!best || score < best.score) {
      best = { startLine: candidateStart, endLine: candidateStart + windowSize - 1, score };
    }
  }

  return best ? { startLine: best.startLine, endLine: best.endLine } : null;
}

export function evaluateClaimEntry(
  projectDir: string,
  sidecarPath: string,
  page: string,
  claim: ClaimEntry,
): ClaimDriftEntry {
  const parsed = parseClaimSource(claim.source);
  const fileLines = readSourceLines(projectDir, parsed.file);

  if (!fileLines) {
    return {
      page,
      sidecar: sidecarPath,
      statement: claim.statement,
      source: claim.source,
      symbol: claim.symbol,
      status: 'stale',
      reason: `Source file not found: '${parsed.file}'.`,
    };
  }

  // Whole-file claim (no line range)
  if (parsed.startLine === null || parsed.endLine === null) {
    if (!claim.snippet_hash) {
      return {
        page,
        sidecar: sidecarPath,
        statement: claim.statement,
        source: claim.source,
        symbol: claim.symbol,
        status: 'unstamped',
      };
    }
    const curHash = computeSnippetHash(fileLines);
    return curHash === claim.snippet_hash
      ? {
          page,
          sidecar: sidecarPath,
          statement: claim.statement,
          source: claim.source,
          symbol: claim.symbol,
          status: 'verified',
        }
      : {
          page,
          sidecar: sidecarPath,
          statement: claim.statement,
          source: claim.source,
          symbol: claim.symbol,
          status: 'stale',
          reason: `Whole-file hash changed for '${parsed.file}'.`,
        };
  }

  const inBounds =
    parsed.startLine >= 1 &&
    parsed.endLine >= parsed.startLine &&
    parsed.endLine <= fileLines.length;

  // If unstamped, we can only check line bounds
  if (!claim.snippet_hash) {
    if (!inBounds) {
      return {
        page,
        sidecar: sidecarPath,
        statement: claim.statement,
        source: claim.source,
        symbol: claim.symbol,
        status: 'stale',
        reason: `Line range #L${parsed.startLine}-L${parsed.endLine} is out of bounds (${fileLines.length} lines in '${parsed.file}').`,
      };
    }
    return {
      page,
      sidecar: sidecarPath,
      statement: claim.statement,
      source: claim.source,
      symbol: claim.symbol,
      status: 'unstamped',
    };
  }

  // Stamped claim: verify hash at original range first
  if (inBounds) {
    const slice = fileLines.slice(parsed.startLine - 1, parsed.endLine);
    if (computeSnippetHash(slice) === claim.snippet_hash) {
      return {
        page,
        sidecar: sidecarPath,
        statement: claim.statement,
        source: claim.source,
        symbol: claim.symbol,
        status: 'verified',
      };
    }
  }

  // Try fuzzy relocation by exact snippet hash match anywhere in the file
  const windowSize = parsed.endLine - parsed.startLine + 1;
  const relocated = findRelocatedRange(
    fileLines,
    parsed.startLine,
    windowSize,
    claim.snippet_hash,
    claim.symbol,
  );
  if (relocated) {
    return {
      page,
      sidecar: sidecarPath,
      statement: claim.statement,
      source: claim.source,
      symbol: claim.symbol,
      status: 'relocated',
      new_source: formatClaimSource(parsed.file, relocated.startLine, relocated.endLine),
      reason: `Snippet shifted from #L${parsed.startLine}-L${parsed.endLine} to #L${relocated.startLine}-L${relocated.endLine}.`,
    };
  }

  return {
    page,
    sidecar: sidecarPath,
    statement: claim.statement,
    source: claim.source,
    symbol: claim.symbol,
    status: 'stale',
    reason: inBounds
      ? `Snippet content changed at '${claim.source}'.`
      : `Line range #L${parsed.startLine}-L${parsed.endLine} is out of bounds (${fileLines.length} lines in '${parsed.file}') and no matching snippet was found.`,
  };
}

export interface ClaimsEvaluationSummary {
  verified: ClaimDriftEntry[];
  relocated: ClaimDriftEntry[];
  stale: ClaimDriftEntry[];
  unstamped: ClaimDriftEntry[];
  total: number;
}

export function evaluateAllClaims(projectDir: string): ClaimsEvaluationSummary {
  const summary: ClaimsEvaluationSummary = {
    verified: [],
    relocated: [],
    stale: [],
    unstamped: [],
    total: 0,
  };
  const claimsDir = path.join(getWikiCurrentDir(projectDir), '.claims');
  if (!fs.existsSync(claimsDir)) return summary;

  for (const file of fs.readdirSync(claimsDir).sort()) {
    if (!file.endsWith('.json')) continue;
    const relSidecar = `wiki/current/.claims/${file}`;
    const absSidecar = path.join(claimsDir, file);
    let sidecar: ClaimsSidecar;
    try {
      sidecar = JSON.parse(fs.readFileSync(absSidecar, 'utf8')) as ClaimsSidecar;
    } catch {
      continue;
    }
    for (const claim of sidecar.claims ?? []) {
      const entry = evaluateClaimEntry(projectDir, relSidecar, sidecar.page, claim);
      summary.total++;
      if (entry.status === 'verified') summary.verified.push(entry);
      else if (entry.status === 'relocated') summary.relocated.push(entry);
      else if (entry.status === 'stale') summary.stale.push(entry);
      else summary.unstamped.push(entry);
    }
  }
  return summary;
}

export interface StampResult {
  sidecarsUpdated: number;
  claimsStamped: number;
  errors: Array<{ sidecar: string; source: string; reason: string }>;
}

export function stampAllClaims(projectDir: string): StampResult {
  const result: StampResult = { sidecarsUpdated: 0, claimsStamped: 0, errors: [] };
  const claimsDir = path.join(getWikiCurrentDir(projectDir), '.claims');
  if (!fs.existsSync(claimsDir)) return result;

  const commit = getGitHeadShort(projectDir);

  for (const file of fs.readdirSync(claimsDir).sort()) {
    if (!file.endsWith('.json')) continue;
    const relSidecar = `wiki/current/.claims/${file}`;
    const absSidecar = path.join(claimsDir, file);
    const sidecar = JSON.parse(fs.readFileSync(absSidecar, 'utf8')) as ClaimsSidecar;
    let changed = false;

    for (const claim of sidecar.claims ?? []) {
      const parsed = parseClaimSource(claim.source);
      const fileLines = readSourceLines(projectDir, parsed.file);
      if (!fileLines) {
        result.errors.push({
          sidecar: relSidecar,
          source: claim.source,
          reason: `Source file not found: '${parsed.file}'.`,
        });
        continue;
      }

      let hash: string;
      if (parsed.startLine !== null && parsed.endLine !== null) {
        if (parsed.startLine < 1 || parsed.endLine < parsed.startLine || parsed.endLine > fileLines.length) {
          result.errors.push({
            sidecar: relSidecar,
            source: claim.source,
            reason: `Line range #L${parsed.startLine}-L${parsed.endLine} is out of bounds (${fileLines.length} lines).`,
          });
          continue;
        }
        hash = computeSnippetHash(fileLines.slice(parsed.startLine - 1, parsed.endLine));
      } else {
        hash = computeSnippetHash(fileLines);
      }

      if (claim.snippet_hash !== hash) {
        claim.snippet_hash = hash;
        changed = true;
      }
      result.claimsStamped++;
    }

    if (sidecar.commit !== commit) {
      sidecar.commit = commit;
      changed = true;
    }

    if (changed) {
      writeFileAtomic(absSidecar, JSON.stringify(sidecar, null, 2) + '\n');
      result.sidecarsUpdated++;
    }
  }

  return result;
}

export interface RelocateResult {
  sidecarsUpdated: number;
  claimsRelocated: number;
  relocated: ClaimDriftEntry[];
}

export function relocateClaims(projectDir: string): RelocateResult {
  const result: RelocateResult = { sidecarsUpdated: 0, claimsRelocated: 0, relocated: [] };
  const claimsDir = path.join(getWikiCurrentDir(projectDir), '.claims');
  if (!fs.existsSync(claimsDir)) return result;

  for (const file of fs.readdirSync(claimsDir).sort()) {
    if (!file.endsWith('.json')) continue;
    const relSidecar = `wiki/current/.claims/${file}`;
    const absSidecar = path.join(claimsDir, file);
    const sidecar = JSON.parse(fs.readFileSync(absSidecar, 'utf8')) as ClaimsSidecar;
    let changed = false;

    for (const claim of sidecar.claims ?? []) {
      const ev = evaluateClaimEntry(projectDir, relSidecar, sidecar.page, claim);
      if (ev.status === 'relocated' && ev.new_source) {
        claim.source = ev.new_source;
        changed = true;
        result.claimsRelocated++;
        result.relocated.push(ev);
      }
    }

    if (changed) {
      writeFileAtomic(absSidecar, JSON.stringify(sidecar, null, 2) + '\n');
      result.sidecarsUpdated++;
    }
  }

  return result;
}
