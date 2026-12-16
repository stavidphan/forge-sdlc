import fs from 'node:fs';
import path from 'node:path';
import type { ForgeManifest } from './types.js';
import { getManifestPath, toPosixPath, writeFileAtomic } from './paths.js';
import { sha256 } from './hash.js';

export function readManifest(projectDir: string): ForgeManifest | null {
  const manifestPath = getManifestPath(projectDir);
  if (!fs.existsSync(manifestPath)) return null;
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ForgeManifest;
}

export function writeManifest(projectDir: string, manifest: ForgeManifest): void {
  writeFileAtomic(getManifestPath(projectDir), JSON.stringify(manifest, null, 2) + '\n');
}

export type ManagedWriteStatus = 'written' | 'unchanged' | 'skipped_modified';

export interface ManagedWriteResult {
  relativePath: string;
  status: ManagedWriteStatus;
}

/**
 * Writes a framework-managed file safely:
 * - If file doesn't exist → writes it and records hash.
 * - If file exists and matches manifest hash → updates it.
 * - If file exists and was modified by user (hash differs from manifest) → skips unless force=true.
 */
export function writeManagedFile(
  projectDir: string,
  relativePath: string,
  content: string,
  manifest: ForgeManifest,
  force = false,
): ManagedWriteResult {
  const relPosix = toPosixPath(relativePath);
  const absPath = path.join(projectDir, relativePath);
  const nextHash = sha256(content);

  if (fs.existsSync(absPath)) {
    const currentHash = sha256(fs.readFileSync(absPath));
    if (currentHash === nextHash) {
      manifest.files[relPosix] = { path: relPosix, sha256: nextHash, managed: true };
      return { relativePath: relPosix, status: 'unchanged' };
    }
    const tracked = manifest.files[relPosix];
    if (!force && (!tracked || tracked.sha256 !== currentHash)) {
      return { relativePath: relPosix, status: 'skipped_modified' };
    }
  }

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, 'utf8');
  manifest.files[relPosix] = { path: relPosix, sha256: nextHash, managed: true };
  return { relativePath: relPosix, status: 'written' };
}

/**
 * Upserts a marked block (<!-- forge:start --> ... <!-- forge:end -->) inside a user-owned file
 * such as AGENTS.md, CLAUDE.md, or .github/copilot-instructions.md without touching surrounding content.
 */
export function upsertMarkedBlock(
  absPath: string,
  markerName: string,
  blockContent: string,
): void {
  const start = `<!-- ${markerName}:start -->`;
  const end = `<!-- ${markerName}:end -->`;
  const wrapped = `${start}\n${blockContent.trim()}\n${end}`;

  fs.mkdirSync(path.dirname(absPath), { recursive: true });

  if (!fs.existsSync(absPath)) {
    fs.writeFileSync(absPath, `${wrapped}\n`, 'utf8');
    return;
  }

  const existing = fs.readFileSync(absPath, 'utf8');
  const regex = new RegExp(`${start}[\\s\\S]*?${end}`, 'g');
  if (regex.test(existing)) {
    const updated = existing.replace(regex, wrapped);
    fs.writeFileSync(absPath, updated, 'utf8');
  } else {
    const trimmed = existing.trimEnd();
    const next = trimmed.length > 0 ? `${trimmed}\n\n${wrapped}\n` : `${wrapped}\n`;
    fs.writeFileSync(absPath, next, 'utf8');
  }
}
