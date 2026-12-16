import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  initProject,
  detectProfiles,
  scanProjectForWiki,
  generateWikiIndexes,
  lintWiki,
  findAffectedWikiPages,
  checkWikiBoundary,
} from '../src/index.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('Wiki Engine: Scan, Lint, Diff, Boundary & Profiles (W1-W19)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-wiki-'));
    fs.mkdirSync(path.join(tmpDir, 'backend/app/auth'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'frontend/src/components'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'backend/pyproject.toml'), '[project]\nname="api"\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'backend/app/auth/service.py'), 'def login(): pass\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'frontend/vite.config.mts'), 'export default {}\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'frontend/src/components/App.tsx'),
      'export const App = () => null;\n',
      'utf8',
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('W11-W14: auto-detects python+vite, keeps src/build/, ignores root dist/, and chunks large flat dirs', () => {
    fs.mkdirSync(path.join(tmpDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'dist/bundle.js'), 'console.log(1)\n', 'utf8');

    // src/build/ is real source code, must NOT be ignored
    fs.mkdirSync(path.join(tmpDir, 'backend/app/build'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'backend/app/build/builder.py'), 'def build(): pass\n', 'utf8');

    // Large flat dir (> default threshold 12) must chunk into bounded parts
    fs.mkdirSync(path.join(tmpDir, 'backend/app/flat'), { recursive: true });
    for (let i = 1; i <= 15; i++) {
      fs.writeFileSync(path.join(tmpDir, `backend/app/flat/mod_${i}.py`), 'x = 1\n', 'utf8');
    }

    const profiles = detectProfiles(tmpDir);
    expect(profiles.sort()).toEqual(['python', 'vite']);

    initProject(tmpDir, { tools: ['antigravity'], gitTrack: false });
    const tree = scanProjectForWiki(tmpDir);
    const jsonText = JSON.stringify(tree);
    expect(jsonText).not.toContain('dist/bundle.js');
    expect(jsonText).toContain('backend/app/build/builder.py');

    // Verify chunking occurred for flat/
    const backend = tree.modules.find((m) => m.name === 'backend')!;
    const app = backend.children.find((m) => m.name === 'app')!;
    const flat = app.children.find((m) => m.name === 'flat')!;
    expect(flat.children.length).toBe(2);
    expect(flat.children[0].files.length).toBe(12);
    expect(flat.children[1].files.length).toBe(3);
  });

  it('W8-W10, W16: lints orphans, duplicate IDs, missing sources, code-fence links, heading anchors, and Mermaid variants', () => {
    initProject(tmpDir, { tools: ['antigravity'], gitTrack: false });

    const validPage = [
      '---',
      'id: overview',
      'type: overview',
      'title: System Overview | Core',
      'description: High-level [architecture] of app.',
      'sources:',
      '  - backend/app/auth/service.py',
      'generated:',
      '  by: forge-wiki-init',
      '  at: 2026-12-16T16:00:00Z',
      '  commit: null',
      '---',
      '',
      '# System Overview',
      '',
      '## Details',
      '',
      '```markdown',
      '[fake link inside code fence](./nonexistent.md)',
      '```',
      '',
      '~~~mermaid',
      '---',
      'title: Auth Split',
      '---',
      'pie',
      '  "Auth" : 50',
      '~~~',
      '',
    ].join('\n');

    fs.writeFileSync(path.join(tmpDir, 'wiki/current/overview.md'), validPage, 'utf8');
    generateWikiIndexes(tmpDir);

    const lintOk = lintWiki(tmpDir);
    expect(lintOk.ok).toBe(true);

    // Add an orphan page with duplicate id and missing source
    const badPage = [
      '---',
      'id: overview',
      'type: module',
      'title: Orphan Page',
      'description: Not indexed yet.',
      'sources:',
      '  - backend/app/does_not_exist.py',
      'generated:',
      '  by: forge-wiki-init',
      '  at: 2026-12-16T16:00:00Z',
      '---',
      '',
      'See [missing anchor](./overview.md#unknown-heading).',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, 'wiki/current/orphan.md'), badPage, 'utf8');

    const lintFail = lintWiki(tmpDir);
    expect(lintFail.ok).toBe(false);
    expect(lintFail.issues.some((i) => i.message.includes('Duplicate wiki page id'))).toBe(true);
    expect(lintFail.issues.some((i) => i.message.includes('Missing source file'))).toBe(true);
    expect(lintFail.issues.some((i) => i.message.includes('Broken heading anchor'))).toBe(true);
    expect(lintFail.issues.some((i) => i.message.includes('Orphan wiki page'))).toBe(true);
  });

  it('W1-W7, W15, W17: tracks committed diffs since generated.commit, uncommitted files, ancestor overviews, sources[], and boundary', () => {
    git(tmpDir, 'init');
    git(tmpDir, 'config', 'user.name', 'Test User');
    git(tmpDir, 'config', 'user.email', 'test@example.com');
    git(tmpDir, 'add', '.');
    git(tmpDir, 'commit', '-m', 'initial');
    const baseCommit = git(tmpDir, 'rev-parse', '--short', 'HEAD');

    initProject(tmpDir, { tools: ['antigravity'], gitTrack: true });
    scanProjectForWiki(tmpDir);

    fs.mkdirSync(path.join(tmpDir, 'wiki/current/modules/backend'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'wiki/current/overview.md'),
      [
        '---',
        'id: overview',
        'type: overview',
        'title: Overview',
        'description: Root overview.',
        'sources:',
        '  - backend/app/auth/service.py',
        'generated:',
        '  by: forge-wiki-init',
        '  at: 2026-12-16T16:00:00Z',
        `  commit: ${baseCommit}`,
        '---',
        '# Overview',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'wiki/current/modules/backend.md'),
      [
        '---',
        'id: mod-backend',
        'type: module',
        'title: Backend',
        'description: Backend module.',
        'sources:',
        '  - backend/app/auth/service.py',
        'generated:',
        '  by: forge-wiki-init',
        '  at: 2026-12-16T16:00:00Z',
        `  commit: ${baseCommit}`,
        '---',
        '# Backend',
      ].join('\n'),
      'utf8',
    );

    git(tmpDir, 'add', '.');
    git(tmpDir, 'commit', '-m', 'add wiki');

    // Commit a change to backend/app/auth/service.py (W1: must detect committed diff!)
    fs.writeFileSync(
      path.join(tmpDir, 'backend/app/auth/service.py'),
      'def login(): return True\n',
      'utf8',
    );
    // Also add an unmapped untracked file
    fs.writeFileSync(path.join(tmpDir, 'backend/app/new_feature.py'), 'def feat(): pass\n', 'utf8');
    git(tmpDir, 'add', 'backend/app/auth/service.py');
    git(tmpDir, 'commit', '-m', 'update auth service');

    const diffRes = findAffectedWikiPages(tmpDir);
    expect(diffRes.sinceRef).toBe(baseCommit);
    expect(diffRes.changedFiles).toContain('backend/app/auth/service.py');
    expect(diffRes.changedFiles).toContain('backend/app/new_feature.py');
    expect(diffRes.affectedPages).toContain('wiki/current/modules/backend.md');
    expect(diffRes.affectedPages).toContain('wiki/current/overview.md');
    expect(diffRes.unmappedChangedFiles).toContain('backend/app/new_feature.py');

    // W2/W15: invalid --since ref throws explicitly
    expect(() => findAffectedWikiPages(tmpDir, 'nonexistent-ref')).toThrow(/Invalid git ref/);

    // W17: checkWikiBoundary catches writes to wiki/artifacts/
    expect(checkWikiBoundary(tmpDir).ok).toBe(true);
    fs.writeFileSync(path.join(tmpDir, 'wiki/artifacts/requirements/hack.md'), 'bad', 'utf8');
    const boundary = checkWikiBoundary(tmpDir);
    expect(boundary.ok).toBe(false);
    expect(boundary.violations).toContain('wiki/artifacts/requirements/hack.md');
  });
});
