import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type {
  ArtifactFrontmatter,
  ArtifactType,
  BaselineArtifactRef,
  ChangeFlow,
  ChangeState,
  ChangeStatus,
  ExecutionBaseline,
} from './types.js';
import {
  getForgeDir,
  getPackageRoot,
  getRunDir,
  getRunsDir,
  getStatePath,
  getWikiArtifactsDir,
  getWikiChangesDir,
  getWikiCurrentDir,
  toPosixPath,
  writeFileAtomic,
} from './paths.js';
import { readConfig, detectGitUser } from './config.js';
import { parseFrontmatter, serializeFrontmatter } from './frontmatter.js';
import { computeArtifactHash, normalizeMarkdownBody, sha256 } from './hash.js';
import { validateArtifactFrontmatter, validateStateData } from './schema.js';
import {
  lockArtifactFile,
  makeArtifactKey,
  readRegistry,
  validateNoPlaceholders,
  verifyAllApproved,
} from './registry.js';

export const ALLOWED_TRANSITIONS: Record<ChangeStatus, ChangeStatus[]> = {
  CREATED: ['RA_DRAFT', 'LIGHT_DRAFT'],
  LIGHT_DRAFT: ['LIGHT_APPROVED'],
  LIGHT_APPROVED: ['EXECUTING'],
  RA_DRAFT: ['RA_APPROVED'],
  RA_APPROVED: ['SD_DRAFT'],
  SD_DRAFT: ['SD_APPROVED'],
  SD_APPROVED: ['EXECUTING'],
  EXECUTING: ['REVIEWING', 'ESCALATED'],
  REVIEWING: ['REWORK', 'OFFICIAL_UT', 'ESCALATED'],
  REWORK: ['REVIEWING', 'ESCALATED'],
  OFFICIAL_UT: ['PR_READY', 'REWORK', 'ESCALATED'],
  PR_READY: ['WIKI_SYNCED'],
  WIKI_SYNCED: ['DONE'],
  DONE: [],
  ESCALATED: ['RA_DRAFT', 'SD_DRAFT', 'EXECUTING'],
};

const STAGE_ORDER: ChangeStatus[] = [
  'CREATED',
  'LIGHT_DRAFT',
  'LIGHT_APPROVED',
  'RA_DRAFT',
  'RA_APPROVED',
  'SD_DRAFT',
  'SD_APPROVED',
  'EXECUTING',
  'REVIEWING',
  'REWORK',
  'OFFICIAL_UT',
  'PR_READY',
  'WIKI_SYNCED',
  'DONE',
];

export function isStatusAtLeast(current: ChangeStatus, minimum: ChangeStatus): boolean {
  const curIdx = STAGE_ORDER.indexOf(current);
  const minIdx = STAGE_ORDER.indexOf(minimum);
  if (curIdx === -1 || minIdx === -1) return false;
  return curIdx >= minIdx;
}

/**
 * Checks whether a ChangeState has reached or passed `minimum`, including when currently ESCALATED
 * after having already passed that stage in its history.
 */
export function hasPassedStage(state: ChangeState, minimum: ChangeStatus): boolean {
  if (isStatusAtLeast(state.status, minimum)) return true;
  if (state.status === 'ESCALATED') {
    return state.history.some((h) => isStatusAtLeast(h.to, minimum));
  }
  return false;
}

export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'change'
  );
}

export function nextChangeId(projectDir: string): string {
  const runsDir = getRunsDir(projectDir);
  if (!fs.existsSync(runsDir)) return 'CHG-0001';
  const ids = fs
    .readdirSync(runsDir)
    .map((name) => {
      const m = name.match(/^CHG-(\d+)$/);
      return m ? parseInt(m[1], 10) : 0;
    })
    .filter((n) => n > 0);
  const nextNum = (ids.length > 0 ? Math.max(...ids) : 0) + 1;
  return `CHG-${String(nextNum).padStart(4, '0')}`;
}

export function readChangeState(projectDir: string, changeId: string): ChangeState | null {
  const statePath = getStatePath(projectDir, changeId);
  if (!fs.existsSync(statePath)) return null;
  const parsed = YAML.parse(fs.readFileSync(statePath, 'utf8')) as ChangeState;
  const check = validateStateData(parsed);
  if (!check.valid) {
    throw new Error(`Invalid state file for ${changeId}:\n  - ${check.errors.join('\n  - ')}`);
  }
  return parsed;
}

export function writeChangeState(projectDir: string, state: ChangeState): void {
  writeFileAtomic(getStatePath(projectDir, state.change_id), YAML.stringify(state, { lineWidth: 0 }));
}

export function listChangeStates(projectDir: string): ChangeState[] {
  const runsDir = getRunsDir(projectDir);
  if (!fs.existsSync(runsDir)) return [];
  const results: ChangeState[] = [];
  for (const dir of fs.readdirSync(runsDir).sort()) {
    const state = readChangeState(projectDir, dir);
    if (state) results.push(state);
  }
  return results;
}

export interface CreateChangeOptions {
  title: string;
  supersedes?: string[];
  changeType?: string;
  fast?: boolean;
  actor?: string;
  skipWikiCheck?: boolean;
}

function resolveSupersedesKeys(projectDir: string, rawKeys: string[]): string[] {
  if (rawKeys.length === 0) return [];
  const registry = readRegistry(projectDir);
  const resolved: string[] = [];

  for (const raw of rawKeys) {
    if (raw.includes('@v')) {
      const entry = registry.artifacts[raw];
      if (!entry) {
        throw new Error(`Superseded artifact '${raw}' not found in .forge/registry.yaml.`);
      }
      if (entry.status !== 'approved') {
        throw new Error(
          `Superseded artifact '${raw}' has status '${entry.status}' (must be 'approved').`,
        );
      }
      resolved.push(raw);
    } else {
      // Normalize bare ID like REQ-001 -> latest approved REQ-001@vN
      const candidates = Object.entries(registry.artifacts)
        .filter(([, e]) => e.id === raw && e.status === 'approved')
        .sort(([, a], [, b]) => b.version - a.version);
      if (candidates.length === 0) {
        throw new Error(
          `No approved artifact with id '${raw}' found in .forge/registry.yaml.`,
        );
      }
      resolved.push(candidates[0][0]);
    }
  }
  return resolved;
}

export function createChange(projectDir: string, opts: CreateChangeOptions): ChangeState {
  if (!opts.skipWikiCheck) {
    const overviewPath = path.join(getWikiCurrentDir(projectDir), 'overview.md');
    if (!fs.existsSync(overviewPath)) {
      throw new Error(
        `wiki/current/overview.md not found. Run '/forge-wiki-init' first (or pass --skip-wiki-check).`,
      );
    }
  }

  const resolvedSupersedes = resolveSupersedesKeys(projectDir, opts.supersedes ?? []);
  const flow: ChangeFlow = opts.fast ? 'fast' : 'full';
  const changeType = opts.changeType ?? 'feature';

  if (flow === 'fast') {
    if (changeType !== 'bugfix' && changeType !== 'refactor') {
      throw new Error(
        `Fast-track (--fast) is only allowed for 'bugfix' or 'refactor' changes (got '${changeType}').`,
      );
    }
    if (resolvedSupersedes.length > 0) {
      throw new Error(
        `Fast-track (--fast) cannot be used with --supersedes. Changes modifying approved artifacts require the full flow.`,
      );
    }
  }

  const changeId = nextChangeId(projectDir);
  const slug = slugify(opts.title);
  const now = new Date().toISOString();
  const actor = opts.actor ?? detectGitUser(projectDir) ?? 'unknown';
  const config = readConfig(projectDir);

  const state: ChangeState = {
    change_id: changeId,
    slug,
    title: opts.title,
    flow,
    change_type: changeType,
    status: 'CREATED',
    created_at: now,
    updated_at: now,
    supersedes: resolvedSupersedes,
    branch: null,
    rework_count: 0,
    max_rework: config?.policy.max_rework ?? 3,
    artifacts: { ra: [], sd: [] },
    baseline_path: null,
    history: [{ from: null, to: 'CREATED', at: now, by: actor }],
  };

  writeChangeState(projectDir, state);

  const changeDir = path.join(getWikiChangesDir(projectDir), `${changeId}-${slug}`);
  fs.mkdirSync(changeDir, { recursive: true });
  const changeMdLines = [
    '---',
    `change_id: ${changeId}`,
    `title: ${JSON.stringify(opts.title)}`,
    `change_type: ${changeType}`,
    `flow: ${flow}`,
    `status: CREATED`,
    `created_at: ${now}`,
    `created_by: ${JSON.stringify(actor)}`,
    `supersedes: [${resolvedSupersedes.join(', ')}]`,
    '---',
    '',
    `# ${changeId}: ${opts.title}`,
    '',
    '## Motivation',
    '_Describe why this change is needed._',
    '',
    '## Before / After Behavior',
    '- **Before:** _Current behavior_',
    '- **After:** _Expected behavior after this change_',
    '',
  ];
  if (flow === 'fast') {
    changeMdLines.push(
      '## Scope',
      '_List target files or modules (changes outside this scope require escalation to full flow)._',
      '',
      '## Repro / Test Plan',
      '_Describe reproduction steps (for bugfix) or verification/test plan (for refactor)._',
      '',
    );
  } else {
    changeMdLines.push(
      '## Impact & Affected Artifacts',
      resolvedSupersedes.length > 0
        ? resolvedSupersedes.map((s) => `- Supersedes \`${s}\``).join('\n')
        : '- New feature (no superseded artifacts)',
      '',
    );
  }
  fs.writeFileSync(path.join(changeDir, 'change.md'), changeMdLines.join('\n'), 'utf8');

  return state;
}

function extractReviewRound(filename: string): number {
  const m = filename.match(/-r(\d+)\.ya?ml$/i);
  return m ? parseInt(m[1], 10) : 0;
}

function assertReviewPassed(projectDir: string, changeId: string): void {
  const findingsDir = path.join(getRunDir(projectDir, changeId), 'findings');
  if (!fs.existsSync(findingsDir)) {
    throw new Error(
      `BLOCKED: Missing review findings directory (.forge/runs/${changeId}/findings/). Run 2-stage independent review first.`,
    );
  }
  const files = fs
    .readdirSync(findingsDir)
    .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
    .sort((a, b) => extractReviewRound(a) - extractReviewRound(b) || a.localeCompare(b));
  const specFiles = files.filter((f) => f.startsWith('review-spec-'));
  const qualFiles = files.filter((f) => f.startsWith('review-quality-'));

  if (specFiles.length === 0 || qualFiles.length === 0) {
    throw new Error(
      `BLOCKED: Both 'review-spec-*.yaml' and 'review-quality-*.yaml' are required before OFFICIAL_UT.`,
    );
  }

  for (const latestFile of [specFiles[specFiles.length - 1], qualFiles[qualFiles.length - 1]]) {
    const parsed = YAML.parse(fs.readFileSync(path.join(findingsDir, latestFile), 'utf8')) as {
      verdict?: string;
    } | null;
    if (parsed?.verdict !== 'PASS') {
      throw new Error(
        `BLOCKED: Latest review file '${latestFile}' has verdict '${parsed?.verdict ?? 'unknown'}' (must be PASS).`,
      );
    }
  }
}

function assertEvidenceReady(projectDir: string, state: ChangeState): void {
  const changeId = state.change_id;
  const evidenceDir = path.join(getRunDir(projectDir, changeId), 'evidence');
  const flow = state.flow ?? 'full';
  const required =
    flow === 'fast'
      ? state.change_type === 'bugfix'
        ? ['official-ut.log', 'regression-proof.md', 'summary.md']
        : ['official-ut.log', 'summary.md']
      : ['ut-spec.md', 'official-ut.log', 'summary.md'];
  for (const file of required) {
    const full = path.join(evidenceDir, file);
    if (!fs.existsSync(full)) {
      throw new Error(
        `BLOCKED: Missing required evidence file '.forge/runs/${changeId}/evidence/${file}' before PR_READY.`,
      );
    }
    const content = fs.readFileSync(full, 'utf8').trim();
    if (content.length === 0) {
      throw new Error(
        `BLOCKED: Evidence file '.forge/runs/${changeId}/evidence/${file}' is empty.`,
      );
    }
  }
}

export interface TransitionOptions {
  actor?: string;
  note?: string;
  internal?: boolean;
}

export function transitionChangeState(
  projectDir: string,
  changeId: string,
  target: ChangeStatus,
  actorOrOpts?: string | TransitionOptions,
  noteArg?: string,
): ChangeState {
  const opts: TransitionOptions =
    typeof actorOrOpts === 'string'
      ? { actor: actorOrOpts, note: noteArg }
      : (actorOrOpts ?? {});

  const state = readChangeState(projectDir, changeId);
  if (!state) {
    throw new Error(`Change not found: ${changeId}`);
  }
  if (state.status === target) {
    return state;
  }

  if (
    !opts.internal &&
    (target === 'LIGHT_APPROVED' || target === 'RA_APPROVED' || target === 'SD_APPROVED')
  ) {
    const stageFlag =
      target === 'LIGHT_APPROVED' ? 'light' : target === 'RA_APPROVED' ? 'ra' : 'sd';
    throw new Error(
      `BLOCKED: Cannot manually transition to ${target}. Use 'forge approve --stage ${stageFlag} --change ${changeId}' instead.`,
    );
  }

  const flow = state.flow ?? 'full';
  if (!opts.internal) {
    if (flow === 'fast' && (target === 'RA_DRAFT' || target === 'SD_DRAFT')) {
      throw new Error(
        `BLOCKED: Fast-track change ${changeId} cannot transition to ${target}. Run 'forge change upgrade ${changeId}' to switch to full flow.`,
      );
    }
    if (flow === 'full' && target === 'LIGHT_DRAFT') {
      throw new Error(
        `BLOCKED: Full-flow change ${changeId} cannot transition to LIGHT_DRAFT.`,
      );
    }
  }

  const allowed = ALLOWED_TRANSITIONS[state.status] ?? [];
  if (!allowed.includes(target)) {
    throw new Error(
      `Invalid state transition for ${changeId}: ${state.status} -> ${target}. Allowed: ${allowed.join(', ') || 'none'}.`,
    );
  }

  if (target === 'REWORK') {
    if (state.rework_count >= state.max_rework) {
      throw new Error(
        `Max rework limit (${state.max_rework}) reached for ${changeId}. Transition to ESCALATED instead.`,
      );
    }
    state.rework_count += 1;
  }

  if (target === 'OFFICIAL_UT') {
    assertReviewPassed(projectDir, changeId);
    const verify = verifyAllApproved(projectDir);
    if (!verify.ok) {
      throw new Error(`BLOCKED: Approved artifact integrity check failed before OFFICIAL_UT.`);
    }
  }

  if (target === 'PR_READY') {
    assertEvidenceReady(projectDir, state);
    const verify = verifyAllApproved(projectDir);
    if (!verify.ok) {
      throw new Error(`BLOCKED: Approved artifact integrity check failed before PR_READY.`);
    }
  }

  const now = new Date().toISOString();
  const by = opts.actor ?? detectGitUser(projectDir) ?? 'unknown';
  state.history.push({
    from: state.status,
    to: target,
    at: now,
    by,
    ...(opts.note ? { note: opts.note } : {}),
  });
  state.status = target;
  state.updated_at = now;
  writeChangeState(projectDir, state);
  return state;
}

function walkMarkdownFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'index.md') {
      results.push(full);
    }
  }
  return results;
}

export interface ApproveStageResult {
  changeId: string;
  stage: 'ra' | 'sd';
  lockedKeys: string[];
  baselinePath?: string;
}

/**
 * Validates state and ALL matching stage artifacts BEFORE mutating any file or registry.
 */
export function approveStage(
  projectDir: string,
  changeId: string,
  stage: 'ra' | 'sd',
  approver: string,
): ApproveStageResult {
  const state = readChangeState(projectDir, changeId);
  if (!state) {
    throw new Error(`Change not found: ${changeId}`);
  }

  // 1. Validate state FIRST before locking anything
  if (stage === 'ra' && state.status !== 'CREATED' && state.status !== 'RA_DRAFT') {
    throw new Error(
      `Cannot approve Gate 1 (RA) when change ${changeId} is in status '${state.status}'. Expected CREATED or RA_DRAFT.`,
    );
  }
  if (stage === 'sd' && state.status !== 'RA_APPROVED' && state.status !== 'SD_DRAFT') {
    throw new Error(
      `Cannot approve Gate 2 (SD) when change ${changeId} is in status '${state.status}'. Expected RA_APPROVED or SD_DRAFT.`,
    );
  }

  const stageTypes = stage === 'ra' ? ['prd', 'req'] : ['sd', 'adr', 'td'];
  const allFiles = walkMarkdownFiles(getWikiArtifactsDir(projectDir));
  const matchingFiles: string[] = [];
  const foundTypes = new Set<string>();
  const registry = readRegistry(projectDir);

  for (const filePath of allFiles) {
    const parsed = parseFrontmatter<ArtifactFrontmatter>(fs.readFileSync(filePath, 'utf8'));
    if (
      parsed.hasFrontmatter &&
      parsed.frontmatter.change_id === changeId &&
      stageTypes.includes(parsed.frontmatter.type)
    ) {
      const rel = toPosixPath(path.relative(projectDir, filePath));
      const schemaCheck = validateArtifactFrontmatter(parsed.frontmatter);
      if (!schemaCheck.valid) {
        throw new Error(
          `Schema validation failed for ${rel}:\n  - ${schemaCheck.errors.join('\n  - ')}`,
        );
      }
      validateNoPlaceholders(parsed.frontmatter, parsed.body, rel);
      const key = makeArtifactKey(parsed.frontmatter.id, parsed.frontmatter.version);
      const existing = registry.artifacts[key];
      if (existing && existing.status === 'approved') {
        const currentHash = computeArtifactHash(parsed.frontmatter, parsed.body);
        if (currentHash !== existing.content_hash) {
          throw new Error(
            `Artifact ${key} (${rel}) is already approved with a different hash. Create a Change Record instead.`,
          );
        }
      }
      matchingFiles.push(filePath);
      foundTypes.add(parsed.frontmatter.type);
    }
  }

  if (matchingFiles.length === 0) {
    throw new Error(
      `No ${stage.toUpperCase()} artifacts found under wiki/artifacts/ for ${changeId} (expected types: ${stageTypes.join(', ')}).`,
    );
  }
  if (stage === 'ra' && !foundTypes.has('req')) {
    throw new Error(
      `Gate 1 (RA) requires at least one 'req' artifact with acceptance_criteria for ${changeId}.`,
    );
  }
  if (stage === 'sd' && (!foundTypes.has('sd') || !foundTypes.has('td'))) {
    throw new Error(
      `Gate 2 (SD) requires at least one 'sd' (System Design) and one 'td' (Test Design) artifact for ${changeId}.`,
    );
  }

  // 2. All pre-checks passed -> lock artifacts
  const lockedKeys: string[] = [];
  for (const filePath of matchingFiles) {
    const rel = toPosixPath(path.relative(projectDir, filePath));
    const { key } = lockArtifactFile(projectDir, rel, approver);
    lockedKeys.push(key);
  }

  if (stage === 'ra') {
    if (state.status === 'CREATED') {
      transitionChangeState(projectDir, changeId, 'RA_DRAFT', {
        actor: approver,
        note: 'Auto-advanced on RA approve',
        internal: true,
      });
    }
    const latest = readChangeState(projectDir, changeId)!;
    latest.artifacts.ra = Array.from(new Set([...latest.artifacts.ra, ...lockedKeys]));
    writeChangeState(projectDir, latest);
    transitionChangeState(projectDir, changeId, 'RA_APPROVED', {
      actor: approver,
      note: `Locked: ${lockedKeys.join(', ')}`,
      internal: true,
    });
    return { changeId, stage, lockedKeys };
  }

  // Stage SD (Gate 2)
  if (state.status === 'RA_APPROVED') {
    transitionChangeState(projectDir, changeId, 'SD_DRAFT', {
      actor: approver,
      note: 'Auto-advanced on SD approve',
      internal: true,
    });
  }
  const latest = readChangeState(projectDir, changeId)!;
  latest.artifacts.sd = Array.from(new Set([...latest.artifacts.sd, ...lockedKeys]));

  const updatedRegistry = readRegistry(projectDir);
  const allBaselineKeys = Array.from(new Set([...latest.artifacts.ra, ...latest.artifacts.sd]));
  const baselineArtifacts: BaselineArtifactRef[] = allBaselineKeys.map((k) => {
    const entry = updatedRegistry.artifacts[k];
    if (!entry) {
      throw new Error(`Artifact ${k} missing from registry while creating baseline.`);
    }
    return {
      key: makeArtifactKey(entry.id, entry.version),
      id: entry.id,
      version: entry.version,
      type: entry.type,
      path: entry.path,
      content_hash: entry.content_hash,
      approved_by: entry.approved_by,
      approved_at: entry.approved_at,
    };
  });

  const baseline: ExecutionBaseline = {
    change_id: changeId,
    generated_at: new Date().toISOString(),
    approved_by: approver,
    artifacts: baselineArtifacts,
  };

  const changeDir = path.join(getWikiChangesDir(projectDir), `${changeId}-${latest.slug}`);
  fs.mkdirSync(changeDir, { recursive: true });
  const baselineAbs = path.join(changeDir, 'baseline.yaml');
  writeFileAtomic(baselineAbs, YAML.stringify(baseline, { lineWidth: 0 }));

  const baselineRel = toPosixPath(path.relative(projectDir, baselineAbs));
  latest.baseline_path = baselineRel;
  writeChangeState(projectDir, latest);
  transitionChangeState(projectDir, changeId, 'SD_APPROVED', {
    actor: approver,
    note: `Baseline locked: ${baselineRel}`,
    internal: true,
  });

  return { changeId, stage, lockedKeys, baselinePath: baselineRel };
}

export interface ApproveLightResult {
  changeId: string;
  stage: 'light';
  baselinePath: string;
  contentHash: string;
}

/**
 * Validates change.md for a fast-track change, computes its SHA-256 hash,
 * writes a light ExecutionBaseline, and transitions the change to LIGHT_APPROVED.
 */
export function approveLight(
  projectDir: string,
  changeId: string,
  approver: string,
): ApproveLightResult {
  const state = readChangeState(projectDir, changeId);
  if (!state) {
    throw new Error(`Change not found: ${changeId}`);
  }
  if ((state.flow ?? 'full') !== 'fast') {
    throw new Error(
      `Cannot approve Light Gate for full-flow change ${changeId}. Use '--stage ra' or '--stage sd'.`,
    );
  }
  if (state.status !== 'CREATED' && state.status !== 'LIGHT_DRAFT') {
    throw new Error(
      `Cannot approve Light Gate when change ${changeId} is in status '${state.status}'. Expected CREATED or LIGHT_DRAFT.`,
    );
  }

  const changeDir = path.join(getWikiChangesDir(projectDir), `${changeId}-${state.slug}`);
  const changeMdAbs = path.join(changeDir, 'change.md');
  if (!fs.existsSync(changeMdAbs)) {
    throw new Error(`change.md not found at ${toPosixPath(path.relative(projectDir, changeMdAbs))}.`);
  }
  const rawContent = fs.readFileSync(changeMdAbs, 'utf8');
  const parsed = parseFrontmatter<Record<string, unknown>>(rawContent);
  const rel = toPosixPath(path.relative(projectDir, changeMdAbs));

  if (/_[A-Z][^_\n]{2,}_|_\s*(Describe|List|Current|Expected)[^_\n]*_|\b(TODO|TBD|FIXME)\b/.test(parsed.body)) {
    throw new Error(
      `Light Gate blocked: ${rel} still contains template placeholders. Fill in Motivation, Scope, and Repro / Test Plan first.`,
    );
  }
  if (!/^##\s+Scope\b/m.test(parsed.body) || !/^##\s+Repro \/ Test Plan\b/m.test(parsed.body)) {
    throw new Error(
      `Light Gate blocked: ${rel} must contain '## Scope' and '## Repro / Test Plan' sections.`,
    );
  }

  const contentHash = sha256(normalizeMarkdownBody(rawContent));
  const now = new Date().toISOString();

  if (state.status === 'CREATED') {
    transitionChangeState(projectDir, changeId, 'LIGHT_DRAFT', {
      actor: approver,
      note: 'Auto-advanced on Light Gate approve',
      internal: true,
    });
  }

  const latest = readChangeState(projectDir, changeId)!;
  const baseline: ExecutionBaseline = {
    change_id: changeId,
    flow: 'fast',
    generated_at: now,
    approved_by: approver,
    artifacts: [
      {
        key: `${changeId}@v1`,
        id: changeId,
        version: 1,
        type: 'light',
        path: rel,
        content_hash: contentHash,
        approved_by: approver,
        approved_at: now,
      },
    ],
  };

  const baselineAbs = path.join(changeDir, 'baseline.yaml');
  writeFileAtomic(baselineAbs, YAML.stringify(baseline, { lineWidth: 0 }));
  const baselineRel = toPosixPath(path.relative(projectDir, baselineAbs));

  latest.baseline_path = baselineRel;
  writeChangeState(projectDir, latest);
  transitionChangeState(projectDir, changeId, 'LIGHT_APPROVED', {
    actor: approver,
    note: `Light baseline locked: ${baselineRel}`,
    internal: true,
  });

  return { changeId, stage: 'light', baselinePath: baselineRel, contentHash };
}

/**
 * Upgrades a fast-track change to full flow (flow='full', status='RA_DRAFT'),
 * clearing any light baseline while preserving change_id and history.
 */
export function upgradeToFull(
  projectDir: string,
  changeId: string,
  actor?: string,
): ChangeState {
  const state = readChangeState(projectDir, changeId);
  if (!state) {
    throw new Error(`Change not found: ${changeId}`);
  }
  if ((state.flow ?? 'full') !== 'fast') {
    throw new Error(`Change ${changeId} is already using full flow.`);
  }
  const allowedFrom: ChangeStatus[] = ['CREATED', 'LIGHT_DRAFT', 'LIGHT_APPROVED', 'ESCALATED'];
  if (!allowedFrom.includes(state.status)) {
    throw new Error(
      `Cannot upgrade ${changeId} from status '${state.status}'. Transition to ESCALATED first if execution has started.`,
    );
  }

  if (state.baseline_path) {
    const baselineAbs = path.join(projectDir, state.baseline_path);
    if (fs.existsSync(baselineAbs)) {
      fs.unlinkSync(baselineAbs);
    }
  }

  const now = new Date().toISOString();
  const by = actor ?? detectGitUser(projectDir) ?? 'unknown';
  state.history.push({
    from: state.status,
    to: 'RA_DRAFT',
    at: now,
    by,
    note: 'Upgraded from fast-track to full flow',
  });
  state.flow = 'full';
  state.baseline_path = null;
  state.status = 'RA_DRAFT';
  state.updated_at = now;
  writeChangeState(projectDir, state);
  return state;
}

const ARTIFACT_SUBDIR: Record<ArtifactType, string> = {
  prd: 'prd',
  req: 'requirements',
  sd: 'design',
  adr: 'adr',
  td: 'test-design',
};

export interface CreateArtifactResult {
  id: string;
  path: string;
}

/**
 * Creates a new draft artifact from template (.forge/custom/templates -> .forge/templates -> package templates)
 * with an auto-incremented unique ID (PRD-001, REQ-001, SD-001, ADR-001, TD-001).
 */
export function createArtifactFromTemplate(
  projectDir: string,
  type: ArtifactType,
  changeId: string,
  title?: string,
): CreateArtifactResult {
  const state = readChangeState(projectDir, changeId);
  if (!state) {
    throw new Error(`Change not found: ${changeId}`);
  }

  const prefix = type.toUpperCase();
  const registry = readRegistry(projectDir);
  const existingNums: number[] = [];

  for (const entry of Object.values(registry.artifacts)) {
    if (entry.type === type) {
      const m = entry.id.match(new RegExp(`^${prefix}-(\\d+)$`));
      if (m) existingNums.push(parseInt(m[1], 10));
    }
  }
  for (const filePath of walkMarkdownFiles(getWikiArtifactsDir(projectDir))) {
    const parsed = parseFrontmatter<Partial<ArtifactFrontmatter>>(
      fs.readFileSync(filePath, 'utf8'),
      filePath,
    );
    if (parsed.frontmatter.id) {
      const m = parsed.frontmatter.id.match(new RegExp(`^${prefix}-(\\d+)$`));
      if (m) existingNums.push(parseInt(m[1], 10));
    }
  }

  const nextNum = (existingNums.length > 0 ? Math.max(...existingNums) : 0) + 1;
  const id = `${prefix}-${String(nextNum).padStart(3, '0')}`;

  const templateCandidates = [
    path.join(getForgeDir(projectDir), 'custom', 'templates', `${type}.md`),
    path.join(getForgeDir(projectDir), 'templates', `${type}.md`),
    path.join(getPackageRoot(), 'templates', `${type}.md`),
  ];
  const tplPath = templateCandidates.find((p) => fs.existsSync(p));
  if (!tplPath) {
    throw new Error(`Template not found for artifact type '${type}'.`);
  }

  const parsed = parseFrontmatter<ArtifactFrontmatter>(fs.readFileSync(tplPath, 'utf8'), tplPath);
  const resolvedTitle = title?.trim() || `${state.title} (${prefix})`;
  const owner = detectGitUser(projectDir) ?? null;

  const fm: ArtifactFrontmatter = {
    ...parsed.frontmatter,
    id,
    type,
    title: resolvedTitle,
    version: 1,
    status: 'draft',
    change_id: changeId,
    owner,
  };

  const body = parsed.body.replace(new RegExp(`${prefix}-001`, 'g'), id);
  const targetRel = toPosixPath(path.join('wiki', 'artifacts', ARTIFACT_SUBDIR[type], `${id}.md`));
  const targetAbs = path.join(projectDir, targetRel);
  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  fs.writeFileSync(
    targetAbs,
    serializeFrontmatter(fm as unknown as Record<string, unknown>, body),
    'utf8',
  );

  return { id, path: targetRel };
}
