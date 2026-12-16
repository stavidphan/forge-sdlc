import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseFrontmatter,
  serializeFrontmatter,
  computeArtifactHash,
  validateArtifactFrontmatter,
  lockArtifactFile,
  verifyAllApproved,
} from '../src/index.js';
import type { ArtifactFrontmatter } from '../src/index.js';

describe('Core: Frontmatter, Hashing, Schema & Registry', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-core-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('computes stable canonical hash ignoring approval metadata and CRLF', () => {
    const fmDraft: ArtifactFrontmatter = {
      id: 'REQ-001',
      type: 'req',
      title: 'Export CSV',
      version: 1,
      status: 'draft',
      change_id: 'CHG-0001',
      acceptance_criteria: [{ id: 'AC-001', statement: 'Returns HTTP 200 CSV.' }],
    };
    const fmApproved: ArtifactFrontmatter = {
      ...fmDraft,
      status: 'approved',
      approved_by: 'Duy Pham',
      approved_at: '2026-12-16T15:00:00Z',
      content_hash: 'ignored-in-payload',
    };

    const hash1 = computeArtifactHash(fmDraft, '# Title\r\nHello world   \r\n');
    const hash2 = computeArtifactHash(fmApproved, '# Title\nHello world\n');
    expect(hash1).toBe(hash2);

    const hashTampered = computeArtifactHash(fmApproved, '# Title\nHello mutated\n');
    expect(hashTampered).not.toBe(hash1);
  });

  it('rejects REQ artifact without acceptance_criteria', () => {
    const res = validateArtifactFrontmatter({
      id: 'REQ-001',
      type: 'req',
      title: 'Missing AC',
      version: 1,
      status: 'draft',
      change_id: 'CHG-0001',
    });
    expect(res.valid).toBe(false);
    expect(res.errors.join(' ')).toContain('acceptance_criteria');
  });

  it('locks an artifact and detects tampering via verifyAllApproved', () => {
    const reqRel = 'wiki/artifacts/requirements/REQ-001.md';
    const reqAbs = path.join(tmpDir, reqRel);
    fs.mkdirSync(path.dirname(reqAbs), { recursive: true });
    const fm: ArtifactFrontmatter = {
      id: 'REQ-001',
      type: 'req',
      title: 'Export CSV Requirements',
      version: 1,
      status: 'draft',
      change_id: 'CHG-0001',
      acceptance_criteria: [{ id: 'AC-001', statement: 'GET /api/export returns 200 CSV' }],
    };
    fs.writeFileSync(
      reqAbs,
      serializeFrontmatter(fm as unknown as Record<string, unknown>, '# REQ-001\n\nOriginal body.\n'),
      'utf8',
    );

    const locked = lockArtifactFile(tmpDir, reqRel, 'Duy Pham');
    expect(locked.key).toBe('REQ-001@v1');
    expect(locked.entry.status).toBe('approved');
    expect(locked.entry.approved_by).toBe('Duy Pham');

    // Verify clean
    const ok = verifyAllApproved(tmpDir);
    expect(ok.ok).toBe(true);
    expect(ok.checked).toBe(1);

    // Tamper with body
    const raw = fs.readFileSync(reqAbs, 'utf8');
    fs.writeFileSync(reqAbs, raw.replace('Original body.', 'Sneaky edit.'), 'utf8');

    const failed = verifyAllApproved(tmpDir);
    expect(failed.ok).toBe(false);
    expect(failed.issues[0].reason).toContain('Content hash mismatch');

    // Re-parsing preserves updated frontmatter
    const parsed = parseFrontmatter<ArtifactFrontmatter>(fs.readFileSync(reqAbs, 'utf8'));
    expect(parsed.frontmatter.approved_by).toBe('Duy Pham');
  });
});
