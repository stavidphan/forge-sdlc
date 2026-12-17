import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  initProject,
  syncProject,
  createChange,
  approveStage,
  approveLight,
  upgradeToFull,
  checkGate,
  transitionChangeState,
  readRegistry,
  serializeFrontmatter,
} from '../src/index.js';
import type { ArtifactFrontmatter } from '../src/index.js';

function writeArtifact(projectDir: string, relPath: string, fm: ArtifactFrontmatter, body: string) {
  const abs = path.join(projectDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, serializeFrontmatter(fm as unknown as Record<string, unknown>, body), 'utf8');
}

describe('Workflow: Installer, Adapters, Gates, State Machine & Claude Hook', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-wf-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('installs cleanly for all 3 tools, respects git_track=false, and protects user edits on sync', () => {
    const res = initProject(tmpDir, {
      tools: ['antigravity', 'copilot', 'claude'],
      profiles: ['python', 'vite'],
      gitTrack: false,
    });

    expect(res.written.length).toBeGreaterThan(10);
    // Antigravity
    expect(fs.existsSync(path.join(tmpDir, '.agents/skills/forge-execute/SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.agents/rules/forge.md'))).toBe(true);
    // Copilot
    expect(fs.existsSync(path.join(tmpDir, '.github/skills/forge-wiki-init/SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.github/agents/forge-spec-reviewer.agent.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.github/copilot-instructions.md'))).toBe(true);
    // Claude
    expect(fs.existsSync(path.join(tmpDir, '.claude/skills/forge-ra/SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude/agents/forge-ut-engineer.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude/settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'CLAUDE.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'AGENTS.md'))).toBe(true);
    // Gitignore block
    const gitignore = fs.readFileSync(path.join(tmpDir, '.gitignore'), 'utf8');
    expect(gitignore).toContain('.forge/');
    expect(gitignore).toContain('wiki/');

    // Simulate user modifying a managed skill file
    const skillPath = path.join(tmpDir, '.claude/skills/forge-ra/SKILL.md');
    fs.appendFileSync(skillPath, '\n# Custom company note\n', 'utf8');

    const syncRes = syncProject(tmpDir, false);
    expect(syncRes.skippedModified).toContain('.claude/skills/forge-ra/SKILL.md');
    expect(fs.readFileSync(skillPath, 'utf8')).toContain('# Custom company note');
  });

  it('enforces Gate 1, Gate 2, baseline traceability, rework limits, supersede, and Claude PreToolUse lock-guard', () => {
    initProject(tmpDir, {
      tools: ['claude'],
      profiles: ['python', 'vite'],
      gitTrack: false,
    });

    const chg = createChange(tmpDir, {
      title: 'Export CSV Report',
      actor: 'Duy Pham',
      skipWikiCheck: true,
    });
    expect(chg.change_id).toBe('CHG-0001');

    // Gate checks must block before approval
    expect(checkGate(tmpDir, 'sd', 'CHG-0001').ok).toBe(false);
    expect(checkGate(tmpDir, 'exec', 'CHG-0001').ok).toBe(false);

    // Draft RA artifacts
    writeArtifact(
      tmpDir,
      'wiki/artifacts/prd/PRD-001.md',
      {
        id: 'PRD-001',
        type: 'prd',
        title: 'Export CSV PRD',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
      },
      '# PRD-001\nExport CSV report.',
    );
    writeArtifact(
      tmpDir,
      'wiki/artifacts/requirements/REQ-001.md',
      {
        id: 'REQ-001',
        type: 'req',
        title: 'Export CSV Requirements',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
        links: { derived_from: ['PRD-001'] },
        acceptance_criteria: [{ id: 'AC-001', statement: 'GET /api/export returns CSV' }],
      },
      '# REQ-001\nRequirements.',
    );

    // Gate 1 approve
    const raApprove = approveStage(tmpDir, 'CHG-0001', 'ra', 'Duy Pham');
    expect(raApprove.lockedKeys).toContain('REQ-001@v1');
    expect(checkGate(tmpDir, 'sd', 'CHG-0001').ok).toBe(true);
    expect(checkGate(tmpDir, 'exec', 'CHG-0001').ok).toBe(false); // Still blocked at Gate 2!

    // Test Claude PreToolUse lock-guard hook blocks editing locked REQ-001.md
    const hookScript = path.join(tmpDir, '.forge/hooks/claude-lock-guard.mjs');
    let hookExit = 0;
    try {
      execFileSync('node', [hookScript], {
        cwd: tmpDir,
        env: { ...process.env, CLAUDE_PROJECT_DIR: tmpDir },
        input: JSON.stringify({
          tool_name: 'Edit',
          tool_input: { file_path: 'wiki/artifacts/requirements/REQ-001.md' },
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err: unknown) {
      hookExit = (err as { status?: number }).status ?? 1;
    }
    expect(hookExit).toBe(2);

    // Hook allows editing normal source files
    execFileSync('node', [hookScript], {
      cwd: tmpDir,
      env: { ...process.env, CLAUDE_PROJECT_DIR: tmpDir },
      input: JSON.stringify({
        tool_name: 'Edit',
        tool_input: { file_path: 'backend/app/export.py' },
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Draft SD + TD with proper traceability
    writeArtifact(
      tmpDir,
      'wiki/artifacts/design/SD-001.md',
      {
        id: 'SD-001',
        type: 'sd',
        title: 'Export CSV System Design',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
        links: { implements: ['REQ-001'] },
      },
      '# SD-001\nAPI contract.',
    );
    writeArtifact(
      tmpDir,
      'wiki/artifacts/test-design/TD-001.md',
      {
        id: 'TD-001',
        type: 'td',
        title: 'Export CSV Test Design',
        version: 1,
        status: 'draft',
        change_id: 'CHG-0001',
        links: { derived_from: ['SD-001'], verifies: ['REQ-001'] },
      },
      '# TD-001\nAPI-level test matrix.',
    );

    // Gate 2 approve -> baseline.yaml
    const sdApprove = approveStage(tmpDir, 'CHG-0001', 'sd', 'Duy Pham');
    expect(sdApprove.baselinePath).toBeTruthy();
    expect(checkGate(tmpDir, 'exec', 'CHG-0001').ok).toBe(true);

    // Execute -> Review -> Rework up to max_rework (3) -> 4th fails
    transitionChangeState(tmpDir, 'CHG-0001', 'EXECUTING', 'Duy Pham');
    transitionChangeState(tmpDir, 'CHG-0001', 'REVIEWING', 'Duy Pham');
    for (let i = 0; i < 3; i++) {
      transitionChangeState(tmpDir, 'CHG-0001', 'REWORK', 'Duy Pham');
      transitionChangeState(tmpDir, 'CHG-0001', 'REVIEWING', 'Duy Pham');
    }
    expect(() => transitionChangeState(tmpDir, 'CHG-0001', 'REWORK', 'Duy Pham')).toThrow(
      /Max rework limit/,
    );

    // Provide passing 2-stage review findings before OFFICIAL_UT
    const findingsDir = path.join(tmpDir, '.forge/runs/CHG-0001/findings');
    fs.mkdirSync(findingsDir, { recursive: true });
    fs.writeFileSync(path.join(findingsDir, 'review-spec-r1.yaml'), 'verdict: PASS\nfindings: []\n', 'utf8');
    fs.writeFileSync(path.join(findingsDir, 'review-quality-r1.yaml'), 'verdict: PASS\nfindings: []\n', 'utf8');

    // Proceed to OFFICIAL_UT -> PR_READY -> WIKI_SYNCED -> DONE
    transitionChangeState(tmpDir, 'CHG-0001', 'OFFICIAL_UT', 'Duy Pham');

    // Provide Official UT evidence before PR_READY
    const evidenceDir = path.join(tmpDir, '.forge/runs/CHG-0001/evidence');
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'ut-spec.md'), '# UT Spec\n', 'utf8');
    fs.writeFileSync(path.join(evidenceDir, 'official-ut.log'), '4 passed\n', 'utf8');
    fs.writeFileSync(path.join(evidenceDir, 'summary.md'), '# Summary\n', 'utf8');

    transitionChangeState(tmpDir, 'CHG-0001', 'PR_READY', 'Duy Pham');
    expect(checkGate(tmpDir, 'wiki', 'CHG-0001').ok).toBe(true);
    transitionChangeState(tmpDir, 'CHG-0001', 'WIKI_SYNCED', 'Duy Pham');
    transitionChangeState(tmpDir, 'CHG-0001', 'DONE', 'Duy Pham');

    // Supersede REQ-001@v1 via CHG-0002
    const chg2 = createChange(tmpDir, {
      title: 'Async Excel Export',
      supersedes: ['REQ-001@v1'],
      actor: 'Duy Pham',
      skipWikiCheck: true,
    });
    expect(chg2.change_id).toBe('CHG-0002');
    writeArtifact(
      tmpDir,
      'wiki/artifacts/requirements/REQ-001-v2.md',
      {
        id: 'REQ-001',
        type: 'req',
        title: 'Async Excel Export Requirements',
        version: 2,
        status: 'draft',
        change_id: 'CHG-0002',
        supersedes: 'REQ-001@v1',
        acceptance_criteria: [{ id: 'AC-001', statement: 'POST /api/export queues Excel job' }],
      },
      '# REQ-001 v2\nAsync Excel.',
    );
    approveStage(tmpDir, 'CHG-0002', 'ra', 'Duy Pham');

    const reg = readRegistry(tmpDir);
    expect(reg.artifacts['REQ-001@v1'].status).toBe('superseded');
    expect(reg.artifacts['REQ-001@v2'].status).toBe('approved');
    // Original v1 file remains untouched on disk
    expect(fs.existsSync(path.join(tmpDir, 'wiki/artifacts/requirements/REQ-001.md'))).toBe(true);
  });

  it('fast-track flow: Light Gate, hash tampering check, regression-proof, and upgrade to full', () => {
    initProject(tmpDir, {
      tools: ['antigravity'],
      profiles: ['python'],
      packs: ['core', 'change', 'sdlc-exec'],
    });

    // Rejects --fast for feature
    expect(() =>
      createChange(tmpDir, {
        title: 'New feature fast',
        changeType: 'feature',
        fast: true,
        skipWikiCheck: true,
      }),
    ).toThrow(/only allowed for 'bugfix' or 'refactor'/);

    // Create bugfix --fast
    const chg = createChange(tmpDir, {
      title: 'Fix null pointer in parser',
      changeType: 'bugfix',
      fast: true,
      actor: 'Duy Pham',
      skipWikiCheck: true,
    });
    expect(chg.flow).toBe('fast');
    expect(chg.change_type).toBe('bugfix');

    // checkGate exec fails before Light Gate
    expect(checkGate(tmpDir, 'exec', chg.change_id).ok).toBe(false);
    // checkGate sd is not applicable for fast-track
    expect(checkGate(tmpDir, 'sd', chg.change_id).ok).toBe(false);

    // approveLight fails while placeholders remain
    expect(() => approveLight(tmpDir, chg.change_id, 'Duy Pham')).toThrow(/placeholders/);

    // Fill change.md
    const changeMdPath = path.join(
      tmpDir,
      `wiki/changes/${chg.change_id}-${chg.slug}/change.md`,
    );
    const validChangeMd = [
      '---',
      `change_id: ${chg.change_id}`,
      `title: "Fix null pointer in parser"`,
      `change_type: bugfix`,
      `flow: fast`,
      `status: CREATED`,
      '---',
      '',
      `# ${chg.change_id}: Fix null pointer in parser`,
      '',
      '## Motivation',
      'Parser crashes when input line is empty.',
      '',
      '## Before / After Behavior',
      '- **Before:** Throws TypeError on empty line.',
      '- **After:** Returns empty token list.',
      '',
      '## Scope',
      '- `src/parser.py`',
      '- `tests/test_parser.py`',
      '',
      '## Repro / Test Plan',
      'Add regression test with empty string input; verify fail before fix and pass after.',
      '',
    ].join('\n');
    fs.writeFileSync(changeMdPath, validChangeMd, 'utf8');

    // Light Gate approval succeeds
    const lightRes = approveLight(tmpDir, chg.change_id, 'Duy Pham');
    expect(lightRes.stage).toBe('light');
    expect(checkGate(tmpDir, 'exec', chg.change_id).ok).toBe(true);

    // Tampering change.md after Light Gate blocks exec gate
    fs.writeFileSync(changeMdPath, validChangeMd + '\nSneaky edit\n', 'utf8');
    const tamperedCheck = checkGate(tmpDir, 'exec', chg.change_id);
    expect(tamperedCheck.ok).toBe(false);
    expect(tamperedCheck.errors.some((e) => e.includes('hash mismatch'))).toBe(true);

    // Restore change.md -> passes again
    fs.writeFileSync(changeMdPath, validChangeMd, 'utf8');
    expect(checkGate(tmpDir, 'exec', chg.change_id).ok).toBe(true);

    // Execute -> Review -> Official UT -> PR_READY (without ut-spec.md, with regression-proof.md)
    transitionChangeState(tmpDir, chg.change_id, 'EXECUTING', 'Duy Pham');
    transitionChangeState(tmpDir, chg.change_id, 'REVIEWING', 'Duy Pham');
    const findingsDir = path.join(tmpDir, `.forge/runs/${chg.change_id}/findings`);
    fs.mkdirSync(findingsDir, { recursive: true });
    fs.writeFileSync(path.join(findingsDir, 'review-spec-r1.yaml'), 'verdict: PASS\n', 'utf8');
    fs.writeFileSync(path.join(findingsDir, 'review-quality-r1.yaml'), 'verdict: PASS\n', 'utf8');
    transitionChangeState(tmpDir, chg.change_id, 'OFFICIAL_UT', 'Duy Pham');

    const evidenceDir = path.join(tmpDir, `.forge/runs/${chg.change_id}/evidence`);
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'official-ut.log'), '1 passed\n', 'utf8');
    fs.writeFileSync(path.join(evidenceDir, 'summary.md'), '# Summary\n', 'utf8');

    // Missing regression-proof.md blocks PR_READY for bugfix
    expect(() => transitionChangeState(tmpDir, chg.change_id, 'PR_READY', 'Duy Pham')).toThrow(
      /regression-proof\.md/,
    );

    fs.writeFileSync(
      path.join(evidenceDir, 'regression-proof.md'),
      'Fail before fix -> Pass after fix\n',
      'utf8',
    );
    const prReady = transitionChangeState(tmpDir, chg.change_id, 'PR_READY', 'Duy Pham');
    expect(prReady.status).toBe('PR_READY');

    // Upgrade flow test: refactor --fast -> LIGHT_APPROVED -> EXECUTING -> ESCALATED -> upgradeToFull
    const chg2 = createChange(tmpDir, {
      title: 'Refactor auth helper',
      changeType: 'refactor',
      fast: true,
      actor: 'Duy Pham',
      skipWikiCheck: true,
    });
    const chg2Md = path.join(tmpDir, `wiki/changes/${chg2.change_id}-${chg2.slug}/change.md`);
    fs.writeFileSync(
      chg2Md,
      validChangeMd.replace(chg.change_id, chg2.change_id),
      'utf8',
    );
    approveLight(tmpDir, chg2.change_id, 'Duy Pham');
    transitionChangeState(tmpDir, chg2.change_id, 'EXECUTING', 'Duy Pham');
    transitionChangeState(tmpDir, chg2.change_id, 'ESCALATED', 'Duy Pham', 'Touches public API');

    const upgraded = upgradeToFull(tmpDir, chg2.change_id, 'Duy Pham');
    expect(upgraded.flow).toBe('full');
    expect(upgraded.status).toBe('RA_DRAFT');
    expect(upgraded.baseline_path).toBeNull();
  });
});
