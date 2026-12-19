#!/usr/bin/env node
import { Command } from 'commander';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import type {
  ArtifactType,
  ChangeStatus,
  ProfileName,
  SkillPack,
  ToolTarget,
} from '../core/types.js';
import { initProject, installHooks, syncProject } from '../core/installer.js';
import { detectGitUser, readConfig } from '../core/config.js';
import { lockArtifactFile, readRegistry, verifyAllApproved } from '../core/registry.js';
import {
  approveLight,
  approveStage,
  createArtifactFromTemplate,
  createChange,
  listChangeStates,
  readChangeState,
  transitionChangeState,
  upgradeToFull,
} from '../core/state.js';
import { checkGate } from '../core/gates.js';
import {
  checkWikiBoundary,
  findAffectedWikiPages,
  finishWikiRun,
  generateWikiIndexes,
  lintWiki,
  planWikiRun,
  scanProjectForWiki,
} from '../core/wiki.js';
import { evaluateAllClaims, relocateClaims, stampAllClaims } from '../core/claims.js';
import { queryWikiGraph, readWikiPage, searchWiki } from '../core/retrieval.js';
import type { WikiPageType } from '../core/types.js';

const program = new Command();

function parseCsv<T extends string>(val?: string): T[] | undefined {
  if (!val) return undefined;
  return val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as T[];
}

async function resolveApprover(projectDir: string, explicit?: string): Promise<string> {
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  const gitUser = detectGitUser(projectDir);
  if (gitUser) return gitUser;
  if (!process.stdin.isTTY) {
    throw new Error(
      'Unable to detect git user.name in non-interactive mode. Pass --by "<Your Name>".',
    );
  }
  const rl = readline.createInterface({ input, output });
  try {
    const answer = (await rl.question('Approver name (git user.name not configured): ')).trim();
    if (!answer) throw new Error('Approver name is required.');
    return answer;
  } finally {
    rl.close();
  }
}

program
  .name('forge')
  .description('Forge SDLC — Skills-first Project Knowledge & Human-Gated Autonomous SDLC CLI')
  .version('0.1.0');

// ── init ─────────────────────────────────────────────────────────────────────
program
  .command('init')
  .description('Initialize Forge in the current repository')
  .option('--tools <list>', 'Comma-separated target tools (antigravity,copilot,claude)')
  .option('--profile <list>', 'Comma-separated stack profiles (python,vite,java)')
  .option('--packs <list>', 'Comma-separated skill packs (core,wiki,change,sdlc-ra-sd,sdlc-exec)')
  .option('--git-track <bool>', 'Whether .forge/ and wiki/ are tracked in git (true|false)', 'true')
  .option('--lang <code>', 'Artifact language (e.g., en, vi)', 'en')
  .option('--hooks', 'Also install optional git pre-commit and GitHub Actions CI hooks', false)
  .option('--force', 'Overwrite user-modified managed files', false)
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const projectDir = opts.cwd as string;
    const summary = initProject(projectDir, {
      tools: parseCsv<ToolTarget>(opts.tools),
      profiles: parseCsv<ProfileName>(opts.profile),
      packs: parseCsv<SkillPack>(opts.packs),
      gitTrack: opts.gitTrack !== 'false',
      artifactLanguage: opts.lang as string,
      hooks: Boolean(opts.hooks),
      force: Boolean(opts.force),
    });
    console.log(`Forge initialized in ${projectDir}`);
    console.log(`  Tools:     ${summary.config.tools.join(', ')}`);
    console.log(`  Profiles:  ${summary.config.profiles.join(', ')}`);
    console.log(`  Packs:     ${summary.config.packs.join(', ')}`);
    console.log(`  Git track: ${summary.config.git_track}`);
    console.log(
      `  Files:     ${summary.written.length} written, ${summary.unchanged.length} unchanged, ${summary.skippedModified.length} skipped (user-modified)`,
    );
  });

// ── sync / update ────────────────────────────────────────────────────────────
program
  .command('sync')
  .description('Regenerate tool adapters and skills from .forge/config.yaml without clobbering user edits')
  .option('--force', 'Overwrite user-modified managed files', false)
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const summary = syncProject(opts.cwd as string, Boolean(opts.force));
    console.log(
      `Forge synced: ${summary.written.length} written, ${summary.unchanged.length} unchanged, ${summary.skippedModified.length} skipped (user-modified).`,
    );
    if (summary.skippedModified.length > 0) {
      console.log('Skipped modified files (pass --force to overwrite):');
      for (const f of summary.skippedModified) console.log(`  - ${f}`);
    }
  });

program
  .command('update')
  .description('Update installed Forge framework files and version in .forge/config.yaml & manifest.json')
  .option('--force', 'Overwrite user-modified managed files', false)
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const summary = syncProject(opts.cwd as string, Boolean(opts.force));
    console.log(
      `Forge updated to v${summary.config.version}: ${summary.written.length} written, ${summary.unchanged.length} unchanged, ${summary.skippedModified.length} skipped (user-modified).`,
    );
  });

// ── status ───────────────────────────────────────────────────────────────────
program
  .command('status')
  .description('Show Forge configuration, active changes, and locked artifact counts')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const projectDir = opts.cwd as string;
    const config = readConfig(projectDir);
    if (!config) {
      console.error("Forge is not initialized here. Run 'forge init' first.");
      process.exit(1);
    }
    const registry = readRegistry(projectDir);
    const changes = listChangeStates(projectDir);
    const approvedCount = Object.values(registry.artifacts).filter(
      (a) => a.status === 'approved',
    ).length;

    console.log(`Forge v${config.version}`);
    console.log(`  Tools:     ${config.tools.join(', ')}`);
    console.log(`  Profiles:  ${config.profiles.join(', ')}`);
    console.log(`  Git track: ${config.git_track}`);
    console.log(`  Artifacts: ${approvedCount} approved / ${Object.keys(registry.artifacts).length} total`);
    console.log(`  Changes (${changes.length}):`);
    for (const c of changes) {
      console.log(`    - ${c.change_id} [${c.status}] ${c.title}`);
    }
  });

// ── lock ─────────────────────────────────────────────────────────────────────
program
  .command('lock <file>')
  .description('Validate and lock a single controlled artifact file in .forge/registry.yaml')
  .option('--by <name>', 'Approver name (defaults to git config user.name)')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action(async (file, opts) => {
    const projectDir = opts.cwd as string;
    const approver = await resolveApprover(projectDir, opts.by as string | undefined);
    const { key, entry } = lockArtifactFile(projectDir, file as string, approver);
    console.log(`LOCKED ${key} (${entry.path}) by ${entry.approved_by}`);
    console.log(`  sha256: ${entry.content_hash}`);
  });

// ── verify ───────────────────────────────────────────────────────────────────
program
  .command('verify')
  .description('Verify SHA-256 hashes and immutability of all approved artifacts')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const result = verifyAllApproved(opts.cwd as string);
    if (result.ok) {
      console.log(`OK: Verified ${result.checked} approved artifact(s). No tampering detected.`);
      return;
    }
    console.error(`FAILED: ${result.issues.length} integrity issue(s) found:`);
    for (const issue of result.issues) {
      console.error(`  - [${issue.key}] ${issue.path}: ${issue.reason}`);
    }
    process.exit(1);
  });

// ── approve ──────────────────────────────────────────────────────────────────
program
  .command('approve')
  .description('Approve & lock all artifacts for a gate stage (ra | sd | light) on a Change Record')
  .requiredOption('--stage <stage>', 'Gate stage to approve (ra | sd | light)')
  .requiredOption('--change <id>', 'Change ID (e.g., CHG-0001)')
  .option('--by <name>', 'Approver name (defaults to git config user.name)')
  .option('--yes', 'Confirm approval non-interactively', false)
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action(async (opts) => {
    const stage = opts.stage as string;
    if (stage !== 'ra' && stage !== 'sd' && stage !== 'light') {
      console.error(`Invalid stage "${stage}". Must be 'ra', 'sd', or 'light'.`);
      process.exit(1);
    }
    const stageLabel =
      stage === 'light' ? 'Light Gate' : stage === 'ra' ? 'Gate 1 (RA)' : 'Gate 2 (SD)';
    if (!opts.yes) {
      if (!process.stdin.isTTY) {
        console.error(
          'Approval requires human confirmation. Pass --yes after explicit human confirmation.',
        );
        process.exit(1);
      }
      const rl = readline.createInterface({ input, output });
      try {
        const ans = (await rl.question(`Lock ${stageLabel} for ${opts.change}? [y/N]: `))
          .trim()
          .toLowerCase();
        if (ans !== 'y' && ans !== 'yes') {
          console.log('Approval cancelled.');
          process.exit(1);
        }
      } finally {
        rl.close();
      }
    }
    const projectDir = opts.cwd as string;
    const approver = await resolveApprover(projectDir, opts.by as string | undefined);
    if (stage === 'light') {
      const res = approveLight(projectDir, opts.change as string, approver);
      generateWikiIndexes(projectDir);
      console.log(`APPROVED Light Gate for ${res.changeId} by ${approver}`);
      console.log(`  Light baseline: ${res.baselinePath} (${res.contentHash})`);
      return;
    }
    const res = approveStage(projectDir, opts.change as string, stage, approver);
    generateWikiIndexes(projectDir);
    console.log(
      `APPROVED Gate ${stage === 'ra' ? '1 (RA)' : '2 (SD)'} for ${res.changeId} by ${approver}`,
    );
    console.log(`  Locked artifacts: ${res.lockedKeys.join(', ')}`);
    if (res.baselinePath) {
      console.log(`  Execution baseline: ${res.baselinePath}`);
    }
  });

// ── check gate ───────────────────────────────────────────────────────────────
const checkCmd = program.command('check').description('Deterministic gate & policy checks');
checkCmd
  .command('gate <stage>')
  .description('Check whether preconditions are met for stage (sd | exec | wiki)')
  .requiredOption('--change <id>', 'Change ID (e.g., CHG-0001)')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((stage, opts) => {
    if (stage !== 'sd' && stage !== 'exec' && stage !== 'wiki') {
      console.error(`Invalid gate stage "${stage}". Must be 'sd', 'exec', or 'wiki'.`);
      process.exit(1);
    }
    const res = checkGate(opts.cwd as string, stage, opts.change as string);
    if (res.ok) {
      console.log(`PASS: Gate '${stage}' satisfied for ${res.change_id}.`);
      return;
    }
    for (const err of res.errors) {
      console.error(err);
    }
    process.exit(1);
  });

// ── change ───────────────────────────────────────────────────────────────────
const changeCmd = program.command('change').description('Manage Change Records and state machine');

changeCmd
  .command('new <title>')
  .description('Create a new Change Record and initialize its state machine')
  .option('--supersedes <list>', 'Comma-separated artifact keys to supersede (e.g., REQ-001@v1)')
  .option('--type <type>', 'Change type (feature|bugfix|behavior|refactor|migration|debt)', 'feature')
  .option('--fast', 'Use fast-track flow (Light Gate) for small bugfix or refactor without supersedes', false)
  .option('--skip-wiki-check', 'Allow creating a change before wiki/current/overview.md exists', false)
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((title, opts) => {
    const projectDir = opts.cwd as string;
    const state = createChange(projectDir, {
      title: title as string,
      supersedes: parseCsv<string>(opts.supersedes),
      changeType: opts.type as string,
      fast: Boolean(opts.fast),
      skipWikiCheck: Boolean(opts.skipWikiCheck),
    });
    generateWikiIndexes(projectDir);
    console.log(
      `Created ${state.change_id} (${state.slug}) — flow: ${state.flow ?? 'full'}, status: ${state.status}`,
    );
  });

changeCmd
  .command('upgrade <changeId>')
  .description('Upgrade a fast-track Change Record to full flow (moves to RA_DRAFT)')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((changeId, opts) => {
    const projectDir = opts.cwd as string;
    const state = upgradeToFull(projectDir, changeId as string);
    generateWikiIndexes(projectDir);
    console.log(`${state.change_id} upgraded to full flow -> ${state.status}`);
  });

changeCmd
  .command('list')
  .description('List all Change Records')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const changes = listChangeStates(opts.cwd as string);
    if (changes.length === 0) {
      console.log('No changes yet.');
      return;
    }
    for (const c of changes) {
      console.log(`${c.change_id}\t${c.flow ?? 'full'}\t${c.status}\t${c.title}`);
    }
  });

changeCmd
  .command('transition <changeId> <targetStatus>')
  .description('Transition a Change Record to a new valid state')
  .option('--note <text>', 'Optional audit note')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((changeId, targetStatus, opts) => {
    const state = transitionChangeState(
      opts.cwd as string,
      changeId as string,
      targetStatus as ChangeStatus,
      undefined,
      opts.note as string | undefined,
    );
    generateWikiIndexes(opts.cwd as string);
    console.log(`${state.change_id} -> ${state.status}`);
  });

changeCmd
  .command('close <changeId>')
  .description('Close a WIKI_SYNCED change and mark it DONE')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((changeId, opts) => {
    const state = transitionChangeState(
      opts.cwd as string,
      changeId as string,
      'DONE',
      undefined,
      'Closed via CLI',
    );
    generateWikiIndexes(opts.cwd as string);
    console.log(`${state.change_id} closed (DONE).`);
  });

changeCmd
  .command('show <changeId>')
  .description('Show detailed state for a Change Record')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((changeId, opts) => {
    const state = readChangeState(opts.cwd as string, changeId as string);
    if (!state) {
      console.error(`Change not found: ${changeId}`);
      process.exit(1);
    }
    console.log(JSON.stringify(state, null, 2));
  });

// ── wiki ─────────────────────────────────────────────────────────────────────
const wikiCmd = program.command('wiki').description('Wiki scanning, indexing, grounded claims, retrieval, and durable queue');

wikiCmd
  .command('scan')
  .description('Scan codebase (static imports/symbols + artifacts), build code_graph.json and topo module_tree.json')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const tree = scanProjectForWiki(opts.cwd as string);
    console.log(
      `Scanned repository: profiles=[${tree.profiles.join(', ')}], top-level modules=${tree.modules.length}, waves=${tree.generation_waves?.length ?? 0}, cycles=${tree.cycles?.length ?? 0}, artifacts=${tree.artifacts?.length ?? 0}`,
    );
    console.log(`Wrote wiki/current/module_tree.json and wiki/current/code_graph.json`);
  });

wikiCmd
  .command('plan')
  .description('Initialize or resume durable wave-ordered wiki job queue (wiki/current/.run.json)')
  .option('--mode <mode>', 'Plan mode (init | update)', 'init')
  .option('--since <ref>', 'Git commit/ref to diff against HEAD (update mode)')
  .option('--reset', 'Discard any in-progress .run.json and replan', false)
  .option('--json', 'Output JSON', false)
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const mode = opts.mode as 'init' | 'update';
    if (mode !== 'init' && mode !== 'update') {
      console.error(`Invalid --mode "${mode}". Must be 'init' or 'update'.`);
      process.exit(1);
    }
    const run = planWikiRun(opts.cwd as string, {
      mode,
      sinceRef: opts.since as string | undefined,
      reset: Boolean(opts.reset),
    });
    if (opts.json) {
      console.log(JSON.stringify(run, null, 2));
      return;
    }
    const pending = run.jobs.filter((j) => j.status === 'pending').length;
    console.log(
      `Wiki run plan (${run.mode}, status=${run.status}): ${run.jobs.length} job(s), ${pending} pending across ${run.waves.length} wave(s).`,
    );
    run.waves.forEach((wave, idx) => {
      console.log(`  Wave ${idx}: ${wave.join(', ')}`);
    });
    console.log(`Saved to wiki/current/.run.json`);
  });

wikiCmd
  .command('claims <action>')
  .description('Manage grounded claims sidecars (stamp | relocate | check)')
  .option('--json', 'Output JSON', false)
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((action: string, opts) => {
    const cwd = opts.cwd as string;
    if (action === 'stamp') {
      const res = stampAllClaims(cwd);
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`Stamped ${res.claimsStamped} claim(s) across ${res.sidecarsUpdated} updated sidecar(s).`);
        for (const err of res.errors) {
          console.error(`  - ${err.sidecar} (${err.source}): ${err.reason}`);
        }
      }
      if (res.errors.length > 0) process.exit(1);
    } else if (action === 'relocate') {
      const res = relocateClaims(cwd);
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`Relocated ${res.claimsRelocated} claim(s) across ${res.sidecarsUpdated} sidecar(s).`);
        for (const r of res.relocated) {
          console.log(`  - ${r.sidecar}: ${r.source} -> ${r.new_source}`);
        }
      }
    } else if (action === 'check') {
      const res = evaluateAllClaims(cwd);
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `Claims check (${res.total} total): verified=${res.verified.length}, relocated=${res.relocated.length}, stale=${res.stale.length}, unstamped=${res.unstamped.length}`,
        );
        for (const r of res.relocated) {
          console.log(`  [RELOCATED] ${r.sidecar}: ${r.source} -> ${r.new_source}`);
        }
        for (const s of res.stale) {
          console.error(`  [STALE] ${s.sidecar} (${s.source}): ${s.reason ?? 'drifted'}`);
        }
      }
      if (res.stale.length > 0) process.exit(1);
    } else {
      console.error(`Unknown claims action "${action}". Must be 'stamp', 'relocate', or 'check'.`);
      process.exit(1);
    }
  });

wikiCmd
  .command('index')
  .description('Deterministically rebuild all wiki/**/index.md files and wiki/current/graph.json')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const files = generateWikiIndexes(opts.cwd as string);
    console.log(`Generated ${files.length} index.md file(s) and wiki/current/graph.json.`);
  });

wikiCmd
  .command('lint')
  .description('Validate wiki/current/ frontmatter schemas, internal links, Mermaid syntax, and grounded claims')
  .option('--strict', 'Enforce claims coverage, zero relocated/stale claims, prose cross-links, and diagram coverage', false)
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const res = lintWiki(opts.cwd as string, { strict: Boolean(opts.strict) });
    if (res.ok) {
      console.log(`OK: Linted ${res.checked} wiki page(s)${opts.strict ? ' (strict)' : ''} with 0 issues.`);
      return;
    }
    console.error(`FAILED: ${res.issues.length} wiki lint issue(s):`);
    for (const issue of res.issues) {
      console.error(`  - ${issue.file}: ${issue.message}`);
    }
    process.exit(1);
  });

wikiCmd
  .command('finish')
  .description('Fail-closed finalizer: relocate & stamp claims, rebuild index/graph, run strict lint & boundary check, seal .run.json')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const res = finishWikiRun(opts.cwd as string);
    console.log(
      `Wiki finish: relocated=${res.relocated}, stamped=${res.stamped}, linted=${res.checked}`,
    );
    if (res.ok) {
      console.log(`OK: Wiki finalized with 0 issues.`);
      return;
    }
    for (const e of res.stampErrors) {
      console.error(`  [STAMP ERROR] ${e.sidecar} (${e.source}): ${e.reason}`);
    }
    for (const i of res.issues) {
      console.error(`  [LINT] ${i.file}: ${i.message}`);
    }
    for (const v of res.boundaryViolations) {
      console.error(`  [BOUNDARY] ${v}`);
    }
    process.exit(1);
  });

wikiCmd
  .command('diff')
  .description('List wiki/current/ pages and stale/relocated claims affected by recent code changes')
  .option('--since <ref>', 'Git commit/ref to diff against HEAD')
  .option('--json', 'Output JSON', false)
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const res = findAffectedWikiPages(opts.cwd as string, opts.since as string | undefined);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    for (const w of res.warnings) console.warn(`Warning: ${w}`);
    console.log(`Since ref: ${res.sinceRef ?? '(working tree / mtime)'}`);
    console.log(`Changed source files (${res.changedFiles.length}):`);
    for (const f of res.changedFiles) console.log(`  - ${f}`);
    if (res.deletedFiles.length > 0) {
      console.log(`Deleted/renamed files (${res.deletedFiles.length}):`);
      for (const f of res.deletedFiles) console.log(`  - ${f}`);
    }
    if (res.relocatedClaims.length > 0) {
      console.log(`Relocated claims (${res.relocatedClaims.length}) — run 'forge wiki claims relocate':`);
      for (const r of res.relocatedClaims) console.log(`  - ${r.sidecar}: ${r.source} -> ${r.new_source}`);
    }
    if (res.staleClaims.length > 0) {
      console.log(`Stale claims (${res.staleClaims.length}):`);
      for (const s of res.staleClaims) console.log(`  - ${s.page} (${s.source}): ${s.reason ?? 'drifted'}`);
    }
    console.log(`Affected wiki pages (${res.affectedPages.length}):`);
    for (const p of res.affectedPages) console.log(`  - ${p}`);
    if (res.unmappedChangedFiles.length > 0) {
      console.log(`Unmapped changed code files (${res.unmappedChangedFiles.length}) — consider running 'forge wiki scan':`);
      for (const f of res.unmappedChangedFiles) console.log(`  - ${f}`);
    }
  });

wikiCmd
  .command('search <query>')
  .description('Local BM25 search across wiki pages, headings, claims, source paths, and code symbols')
  .option('--type <type>', 'Filter by wiki page type (overview|architecture|module|workflow|runbook|glossary)')
  .option('--scope <scope>', 'Filter by scope')
  .option('--limit <n>', 'Max results', '8')
  .option('--json', 'Output JSON', false)
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((query: string, opts) => {
    const hits = searchWiki(opts.cwd as string, query, {
      type: opts.type as WikiPageType | undefined,
      scope: opts.scope as string | undefined,
      limit: parseInt(opts.limit as string, 10) || 8,
    });
    if (opts.json) {
      console.log(JSON.stringify(hits, null, 2));
      return;
    }
    if (hits.length === 0) {
      console.log(`No wiki matches found for "${query}".`);
      return;
    }
    console.log(`Found ${hits.length} match(es) for "${query}":`);
    for (const h of hits) {
      const anchor = h.sectionAnchor ? `#${h.sectionAnchor}` : '';
      console.log(`  [${h.score}] ${h.title} (${h.id}) — ${h.page}${anchor}`);
      if (h.matchedSymbols.length > 0) console.log(`      symbols: ${h.matchedSymbols.join(', ')}`);
      if (h.snippet) console.log(`      ${h.snippet}`);
    }
  });

wikiCmd
  .command('read <idOrPath>')
  .description('Read a wiki page (or specific --section) with optional live grounded claim verification')
  .option('--section <heading>', 'Return only the matching section heading')
  .option('--with-claims', 'Attach live drift status for each claim on the page', false)
  .option('--json', 'Output JSON', false)
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((idOrPath: string, opts) => {
    const res = readWikiPage(opts.cwd as string, idOrPath, {
      section: opts.section as string | undefined,
      withClaims: Boolean(opts.withClaims),
    });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`# [${res.id}] ${res.page}${res.section ? ` — ${res.section}` : ''}`);
    console.log('');
    console.log(res.content);
    if (res.claims && res.claims.length > 0) {
      console.log('\n## Grounded Claims');
      for (const c of res.claims) {
        console.log(`- [${c.status.toUpperCase()}] (${c.source}) ${c.statement}`);
      }
    }
  });

wikiCmd
  .command('graph')
  .description('Inspect wiki/current/graph.json knowledge & dependency graph')
  .option('--page <idOrPath>', 'Show 1-hop links/backlinks/dependencies for a specific page')
  .option('--json', 'Output JSON', false)
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const res = queryWikiGraph(opts.cwd as string, opts.page as string | undefined);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (res.node) {
      const n = res.node;
      console.log(`Node: ${n.id} (${n.path}) [${n.type}]`);
      console.log(`  prose_links:           ${n.prose_links.join(', ') || '(none)'}`);
      console.log(`  backlinks:             ${n.backlinks.join(', ') || '(none)'}`);
      console.log(`  code_depends_on:       ${n.code_depends_on.join(', ') || '(none)'}`);
      console.log(`  code_depended_by:      ${n.code_depended_by.join(', ') || '(none)'}`);
      console.log(`  governed_by_artifacts: ${n.governed_by_artifacts.join(', ') || '(none)'}`);
      return;
    }
    console.log(`Wiki graph: ${res.totalNodes} node(s), ${res.totalEdges} edge(s).`);
    for (const n of res.nodes ?? []) {
      console.log(
        `  - ${n.id} (${n.type}): links=${n.prose_links.length}, backlinks=${n.backlinks.length}, deps=${n.code_depends_on.length}`,
      );
    }
  });

wikiCmd
  .command('check-boundary')
  .description('Verify wiki maintenance has not modified wiki/artifacts/ or wiki/changes/')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const res = checkWikiBoundary(opts.cwd as string);
    if (res.ok) {
      console.log('OK: Wiki write boundary respected (no changes in wiki/artifacts/ or wiki/changes/).');
      return;
    }
    console.error('FAILED: Wiki write boundary violation:');
    for (const v of res.violations) console.error(`  - ${v}`);
    process.exit(1);
  });

// ── artifact ─────────────────────────────────────────────────────────────────
const artifactCmd = program.command('artifact').description('Create and manage controlled artifacts');
artifactCmd
  .command('new <type>')
  .description('Create a new draft artifact (prd|req|sd|adr|td) from template with auto-incremented ID')
  .requiredOption('--change <id>', 'Change ID (e.g., CHG-0001)')
  .option('--title <title>', 'Artifact title')
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((type, opts) => {
    const t = (type as string).toLowerCase() as ArtifactType;
    if (!['prd', 'req', 'sd', 'adr', 'td'].includes(t)) {
      console.error(`Invalid artifact type '${type}'. Must be prd, req, sd, adr, or td.`);
      process.exit(1);
    }
    const res = createArtifactFromTemplate(
      opts.cwd as string,
      t,
      opts.change as string,
      opts.title as string | undefined,
    );
    console.log(`Created ${res.id} at ${res.path}`);
  });

// ── hooks ────────────────────────────────────────────────────────────────────
const hooksCmd = program.command('hooks').description('Install optional Git and CI enforcement hooks');
hooksCmd
  .command('install')
  .description('Install git pre-commit hook and/or GitHub Actions CI workflow')
  .option('--git', 'Install .git/hooks/pre-commit', false)
  .option('--ci', 'Install .github/workflows/forge-verify.yml', false)
  .option('--cwd <dir>', 'Target project directory', process.cwd())
  .action((opts) => {
    const gitFlag = Boolean(opts.git);
    const ciFlag = Boolean(opts.ci);
    if (!gitFlag && !ciFlag) {
      console.error('Specify at least one of --git or --ci.');
      process.exit(1);
    }
    const res = installHooks(opts.cwd as string, { git: gitFlag, ci: ciFlag });
    if (res.gitInstalled) console.log('Installed .git/hooks/pre-commit');
    if (res.ciInstalled) console.log('Installed .github/workflows/forge-verify.yml');
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`Error: ${msg}`);
  process.exit(1);
});
