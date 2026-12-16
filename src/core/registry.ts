import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type {
  ArtifactFrontmatter,
  Registry,
  RegistryEntry,
  VerifyIssue,
  VerifyResult,
} from './types.js';
import { getRegistryPath, toPosixPath, writeFileAtomic } from './paths.js';
import { parseFrontmatter, serializeFrontmatter } from './frontmatter.js';
import { computeArtifactHash } from './hash.js';
import { validateArtifactFrontmatter, validateRegistryData } from './schema.js';

export function makeArtifactKey(id: string, version: number): string {
  return `${id}@v${version}`;
}

export function readRegistry(projectDir: string): Registry {
  const registryPath = getRegistryPath(projectDir);
  if (!fs.existsSync(registryPath)) {
    return { version: 1, artifacts: {} };
  }
  const parsed = YAML.parse(fs.readFileSync(registryPath, 'utf8')) as Partial<Registry> | null;
  const registry: Registry = {
    version: parsed?.version ?? 1,
    artifacts: parsed?.artifacts ?? {},
  };
  const check = validateRegistryData(registry);
  if (!check.valid) {
    throw new Error(`Invalid .forge/registry.yaml:\n  - ${check.errors.join('\n  - ')}`);
  }
  return registry;
}

export function writeRegistry(projectDir: string, registry: Registry): void {
  writeFileAtomic(getRegistryPath(projectDir), YAML.stringify(registry, { lineWidth: 0 }));
}

export function validateNoPlaceholders(
  fm: ArtifactFrontmatter,
  body: string,
  relPath: string,
): void {
  if (/^<[^>]+>$/.test(fm.title.trim()) || /<Feature Title>|<Feature|<Architecture Decision Title>/i.test(fm.title)) {
    throw new Error(`Artifact ${relPath} still has an unfilled template title: "${fm.title}".`);
  }
  const placeholderPatterns = [
    /_Describe why this change is needed\._/,
    /_Why are we building this\?/,
    /_Clear, unambiguous behavior\._/,
    /_High-level component interaction/,
    /Given <precondition>, when <action>, then <observable outcome>\./,
  ];
  for (const rx of placeholderPatterns) {
    if (rx.test(body) || (fm.acceptance_criteria ?? []).some((ac) => rx.test(ac.statement))) {
      throw new Error(
        `Artifact ${relPath} still contains unfilled template placeholders (${rx.source}). Fill in real content before locking.`,
      );
    }
  }
}

export interface LockArtifactResult {
  key: string;
  entry: RegistryEntry;
}

/**
 * Validates an artifact markdown file, computes its canonical SHA-256 hash,
 * updates its frontmatter to status=approved, and records it in .forge/registry.yaml.
 */
export function lockArtifactFile(
  projectDir: string,
  relativeFilePath: string,
  approver: string,
): LockArtifactResult {
  const absPath = path.isAbsolute(relativeFilePath)
    ? relativeFilePath
    : path.join(projectDir, relativeFilePath);
  const relPosix = toPosixPath(path.relative(projectDir, absPath));

  if (!fs.existsSync(absPath)) {
    throw new Error(`Artifact file not found: ${relPosix}`);
  }

  const raw = fs.readFileSync(absPath, 'utf8');
  const parsed = parseFrontmatter<ArtifactFrontmatter>(raw, relPosix);
  if (!parsed.hasFrontmatter) {
    throw new Error(`Artifact ${relPosix} is missing YAML frontmatter.`);
  }

  const schemaCheck = validateArtifactFrontmatter(parsed.frontmatter);
  if (!schemaCheck.valid) {
    throw new Error(
      `Schema validation failed for ${relPosix}:\n  - ${schemaCheck.errors.join('\n  - ')}`,
    );
  }

  validateNoPlaceholders(parsed.frontmatter, parsed.body, relPosix);

  const fm = parsed.frontmatter;
  const key = makeArtifactKey(fm.id, fm.version);
  const registry = readRegistry(projectDir);

  const existing = registry.artifacts[key];
  if (existing && existing.status === 'approved') {
    const currentHash = computeArtifactHash(fm, parsed.body);
    if (currentHash !== existing.content_hash) {
      throw new Error(
        `Artifact ${key} is already approved and locked; content hash mismatch detected. Create a Change Record to supersede it instead.`,
      );
    }
    return { key, entry: existing };
  }

  const now = new Date().toISOString();
  const hash = computeArtifactHash(fm, parsed.body);

  const updatedFm: ArtifactFrontmatter = {
    ...fm,
    status: 'approved',
    approved_by: approver,
    approved_at: now,
    content_hash: hash,
  };

  fs.writeFileSync(
    absPath,
    serializeFrontmatter(updatedFm as unknown as Record<string, unknown>, parsed.body),
    'utf8',
  );

  // If this artifact supersedes an earlier version, mark the earlier entry superseded in registry
  if (fm.supersedes && registry.artifacts[fm.supersedes]) {
    registry.artifacts[fm.supersedes].status = 'superseded';
  }

  const entry: RegistryEntry = {
    id: fm.id,
    version: fm.version,
    type: fm.type,
    path: relPosix,
    status: 'approved',
    change_id: fm.change_id,
    content_hash: hash,
    approved_by: approver,
    approved_at: now,
    supersedes: fm.supersedes ?? null,
    links: fm.links,
  };

  registry.artifacts[key] = entry;
  writeRegistry(projectDir, registry);

  return { key, entry };
}

/**
 * Verifies every approved artifact in .forge/registry.yaml against disk.
 */
export function verifyAllApproved(projectDir: string, filterKeys?: string[]): VerifyResult {
  const registry = readRegistry(projectDir);
  const issues: VerifyIssue[] = [];
  let checked = 0;

  const entries = Object.entries(registry.artifacts).filter(([key, entry]) => {
    if (filterKeys && !filterKeys.includes(key)) return false;
    return entry.status === 'approved';
  });

  for (const [key, entry] of entries) {
    checked++;
    const absPath = path.join(projectDir, entry.path);
    if (!fs.existsSync(absPath)) {
      issues.push({
        key,
        path: entry.path,
        reason: 'Approved artifact file is missing from disk.',
      });
      continue;
    }

    const raw = fs.readFileSync(absPath, 'utf8');
    const parsed = parseFrontmatter<ArtifactFrontmatter>(raw);
    if (!parsed.hasFrontmatter) {
      issues.push({
        key,
        path: entry.path,
        reason: 'Frontmatter was removed from approved artifact.',
      });
      continue;
    }

    if (parsed.frontmatter.status !== 'approved') {
      issues.push({
        key,
        path: entry.path,
        reason: `Frontmatter status changed from 'approved' to '${parsed.frontmatter.status}'.`,
      });
    }

    const recomputed = computeArtifactHash(parsed.frontmatter, parsed.body);
    if (recomputed !== entry.content_hash) {
      issues.push({
        key,
        path: entry.path,
        reason: `Content hash mismatch (expected ${entry.content_hash.slice(0, 12)}..., got ${recomputed.slice(0, 12)}...). Approved artifacts are immutable; create a Change Record instead.`,
      });
    }
  }

  return {
    ok: issues.length === 0,
    checked,
    issues,
  };
}
