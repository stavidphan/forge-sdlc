import crypto from 'node:crypto';
import type { ArtifactFrontmatter } from './types.js';

export function sha256(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function normalizeMarkdownBody(body: string): string {
  return body
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .trim();
}

const LIFECYCLE_ONLY_KEYS = new Set([
  'status',
  'approved_by',
  'approved_at',
  'content_hash',
  'amended_by',
]);

function canonicalizeValue(val: unknown): unknown {
  if (Array.isArray(val)) {
    return val.map(canonicalizeValue);
  }
  if (val && typeof val === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      sorted[key] = canonicalizeValue((val as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return val ?? null;
}

/**
 * Computes a deterministic SHA-256 hash over ALL frontmatter fields except lifecycle metadata
 * (status, approved_by, approved_at, content_hash, amended_by) + normalized markdown body.
 * Any unexpected or mutated frontmatter field breaks verification.
 */
export function computeArtifactHash(frontmatter: ArtifactFrontmatter, body: string): string {
  const rawObj = frontmatter as unknown as Record<string, unknown>;
  const semantic: Record<string, unknown> = {};

  for (const key of Object.keys(rawObj).sort()) {
    if (LIFECYCLE_ONLY_KEYS.has(key)) continue;
    semantic[key] = canonicalizeValue(rawObj[key]);
  }

  // Normalize links arrays order if present
  if (semantic.links && typeof semantic.links === 'object') {
    const links = semantic.links as Record<string, unknown>;
    for (const k of Object.keys(links)) {
      if (Array.isArray(links[k])) {
        links[k] = [...(links[k] as string[])].sort();
      }
    }
  }

  const payload = JSON.stringify(semantic) + '\n---\n' + normalizeMarkdownBody(body);
  return sha256(payload);
}
