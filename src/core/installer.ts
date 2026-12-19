import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type {
  ForgeConfig,
  ForgeManifest,
  ProfileName,
  SkillPack,
  ToolTarget,
} from './types.js';
import {
  getForgeDir,
  getPackageRoot,
  getPackageVersion,
  getWikiArtifactsDir,
  getWikiChangesDir,
  getWikiCurrentDir,
} from './paths.js';
import { DEFAULT_CONFIG, readConfig, syncGitignore, writeConfig } from './config.js';
import { readManifest, writeManifest, writeManagedFile, type ManagedWriteResult } from './manifest.js';
import { readRegistry, writeRegistry } from './registry.js';
import { detectProfileRoots, generateWikiIndexes } from './wiki.js';
import {
  applyAntigravityAdapter,
  loadCanonicalAgents,
  loadCanonicalSkills,
} from '../adapters/antigravity.js';
import { applyCopilotAdapter } from '../adapters/copilot.js';
import { applyClaudeAdapter } from '../adapters/claude.js';

export interface InitOptions {
  tools?: ToolTarget[];
  profiles?: ProfileName[];
  packs?: SkillPack[];
  gitTrack?: boolean;
  artifactLanguage?: string;
  hooks?: boolean;
  force?: boolean;
}

export interface SyncSummary {
  config: ForgeConfig;
  written: string[];
  unchanged: string[];
  skippedModified: string[];
}

/**
 * Resolves a Forge resource using override precedence:
 * 1. .forge/custom/<relPath>
 * 2. .forge/<relPath>
 * 3. Bundled package <relPath>
 */
export function resolveForgeResource(projectDir: string, relPath: string): string | null {
  const candidates = [
    path.join(getForgeDir(projectDir), 'custom', relPath),
    path.join(getForgeDir(projectDir), relPath),
    path.join(getPackageRoot(), relPath),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function buildAgentsMdBlock(config: ForgeConfig): string {
  const templatePath = path.join(getPackageRoot(), 'templates', 'AGENTS.forge.md');
  if (fs.existsSync(templatePath)) {
    return fs
      .readFileSync(templatePath, 'utf8')
      .replace('{{PROFILES}}', config.profiles.join(', '))
      .replace('{{LANGUAGE}}', config.artifact_language)
      .replace('{{MAX_REWORK}}', String(config.policy.max_rework));
  }
  return [
    '# Forge SDLC Rules',
    '',
    'This repository is governed by **Forge SDLC**. When the user runs `/forge-*` or asks for a change in chat, load the matching skill and run `.forge/bin/forge ...` yourself (ask explicit confirmation before `forge approve --yes`).',
    '- Full flow: `/forge-change` -> `/forge-ra` -> `/forge-approve ra` -> `/forge-sd` -> `/forge-approve sd` -> `/forge-execute` -> `/forge-wiki-update`.',
    '- Fast-track (`bugfix`/`refactor`, no `--supersedes`): `/forge-change` (`--fast`) -> `/forge-approve light` -> `/forge-execute` -> `/forge-wiki-update`.',
    '',
    '1. **Project Knowledge:** Check `wiki/current/index.md` before scanning the codebase.',
    '2. **Controlled Artifacts (`wiki/artifacts/`):** NEVER edit an artifact whose status is `approved`. Changes require a new Change Record (`/forge-change --supersedes <ID@vN>`).',
    '3. **Hard Gates:** Never skip the required gates for your flow (full: Gate 1 RA & Gate 2 SD; fast-track: Light Gate). Always run `.forge/bin/forge check gate <stage> --change <CHG-ID>` before advancing.',
    '4. **Wiki Maintenance:** `/forge-wiki-update` may only write inside `wiki/current/`.',
    `5. **Active Profiles:** ${config.profiles.join(', ')} | Artifact language: ${config.artifact_language} | Max rework: ${config.policy.max_rework}.`,
  ].join('\n');
}

function generateCliShims(
  projectDir: string,
  manifest: ForgeManifest,
  force: boolean,
): ManagedWriteResult[] {
  const pkgCliAbs = path.join(getPackageRoot(), 'dist', 'cli', 'index.js');
  const posixShim = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `FORGE_BIN=${JSON.stringify(pkgCliAbs)}`,
    'if [ -f "$FORGE_BIN" ]; then',
    '  exec node "$FORGE_BIN" "$@"',
    'elif [ -f "node_modules/forge-sdlc/dist/cli/index.js" ]; then',
    '  exec node "node_modules/forge-sdlc/dist/cli/index.js" "$@"',
    'else',
    '  exec npx --yes forge-sdlc "$@"',
    'fi',
    '',
  ].join('\n');

  const winShim = [
    '@echo off',
    `set FORGE_BIN=${pkgCliAbs}`,
    'if exist "%FORGE_BIN%" (',
    '  node "%FORGE_BIN%" %*',
    ') else if exist "node_modules\\forge-sdlc\\dist\\cli\\index.js" (',
    '  node "node_modules\\forge-sdlc\\dist\\cli\\index.js" %*',
    ') else (',
    '  npx --yes forge-sdlc %*',
    ')',
    '',
  ].join('\r\n');

  const r1 = writeManagedFile(projectDir, path.join('.forge', 'bin', 'forge'), posixShim, manifest, force);
  const r2 = writeManagedFile(projectDir, path.join('.forge', 'bin', 'forge.cmd'), winShim, manifest, force);

  const absPosix = path.join(projectDir, '.forge', 'bin', 'forge');
  if (fs.existsSync(absPosix)) {
    fs.chmodSync(absPosix, 0o755);
  }
  return [r1, r2];
}

function installTemplatesAndProfiles(
  projectDir: string,
  config: ForgeConfig,
  manifest: ForgeManifest,
  force: boolean,
): ManagedWriteResult[] {
  const results: ManagedWriteResult[] = [];
  const pkgRoot = getPackageRoot();

  // 1. Install templates/*.md into .forge/templates/
  const templatesDir = path.join(pkgRoot, 'templates');
  if (fs.existsSync(templatesDir)) {
    for (const file of fs.readdirSync(templatesDir)) {
      if (!file.endsWith('.md') || file === 'AGENTS.forge.md') continue;
      const customPath = path.join(getForgeDir(projectDir), 'custom', 'templates', file);
      const srcPath = fs.existsSync(customPath) ? customPath : path.join(templatesDir, file);
      results.push(
        writeManagedFile(
          projectDir,
          path.join('.forge', 'templates', file),
          fs.readFileSync(srcPath, 'utf8'),
          manifest,
          force,
        ),
      );
    }
  }

  // 2. Install active profiles into .forge/profiles/<name>/ with detected root cwd
  for (const profile of config.profiles) {
    const profileDir = path.join(pkgRoot, 'profiles', profile);
    if (!fs.existsSync(profileDir)) continue;
    for (const file of fs.readdirSync(profileDir)) {
      const customFile = path.join(getForgeDir(projectDir), 'custom', 'profiles', profile, file);
      const srcPath = fs.existsSync(customFile) ? customFile : path.join(profileDir, file);
      let content = fs.readFileSync(srcPath, 'utf8');
      if (file === 'profile.yaml') {
        const parsed = YAML.parse(content) as Record<string, unknown>;
        parsed.root = config.profile_roots?.[profile] ?? '.';
        content = YAML.stringify(parsed, { lineWidth: 0 });
      }
      results.push(
        writeManagedFile(
          projectDir,
          path.join('.forge', 'profiles', profile, file),
          content,
          manifest,
          force,
        ),
      );
    }
  }

  return results;
}

export interface InstallHooksResult {
  gitInstalled: boolean;
  ciInstalled: boolean;
}

export function installHooks(
  projectDir: string,
  opts: { git?: boolean; ci?: boolean },
): InstallHooksResult {
  const pkgRoot = getPackageRoot();
  let gitInstalled = false;
  let ciInstalled = false;

  if (opts.git) {
    const gitDir = path.join(projectDir, '.git');
    if (!fs.existsSync(gitDir)) {
      throw new Error(`Cannot install git pre-commit hook: .git directory not found in ${projectDir}.`);
    }
    const hooksDir = path.join(gitDir, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const target = path.join(hooksDir, 'pre-commit');
    const src = path.join(pkgRoot, 'hooks', 'git-pre-commit.sh');
    fs.writeFileSync(target, fs.readFileSync(src, 'utf8'), 'utf8');
    fs.chmodSync(target, 0o755);
    gitInstalled = true;
  }

  if (opts.ci) {
    const wfDir = path.join(projectDir, '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    const target = path.join(wfDir, 'forge-verify.yml');
    const src = path.join(pkgRoot, 'hooks', 'ci-verify.yml');
    fs.writeFileSync(target, fs.readFileSync(src, 'utf8'), 'utf8');
    ciInstalled = true;
  }

  return { gitInstalled, ciInstalled };
}

export function initProject(projectDir: string, opts: InitOptions = {}): SyncSummary {
  const existingConfig = readConfig(projectDir);
  const detectedRoots = detectProfileRoots(projectDir);
  const detectedProfiles = Object.keys(detectedRoots) as ProfileName[];

  const config: ForgeConfig = {
    ...DEFAULT_CONFIG,
    ...(existingConfig ?? {}),
    tools: opts.tools ?? existingConfig?.tools ?? DEFAULT_CONFIG.tools,
    profiles:
      opts.profiles ??
      existingConfig?.profiles ??
      (detectedProfiles.length > 0 ? detectedProfiles : DEFAULT_CONFIG.profiles),
    profile_roots: {
      ...detectedRoots,
      ...(existingConfig?.profile_roots ?? {}),
    },
    packs: opts.packs ?? existingConfig?.packs ?? DEFAULT_CONFIG.packs,
    git_track: opts.gitTrack ?? existingConfig?.git_track ?? DEFAULT_CONFIG.git_track,
    artifact_language:
      opts.artifactLanguage ??
      existingConfig?.artifact_language ??
      DEFAULT_CONFIG.artifact_language,
  };

  // Scaffold directories
  fs.mkdirSync(path.join(getForgeDir(projectDir), 'custom', 'templates'), { recursive: true });
  fs.mkdirSync(path.join(getForgeDir(projectDir), 'custom', 'profiles'), { recursive: true });
  fs.mkdirSync(path.join(getForgeDir(projectDir), 'runs'), { recursive: true });
  fs.mkdirSync(path.join(getWikiCurrentDir(projectDir), 'architecture'), { recursive: true });
  fs.mkdirSync(path.join(getWikiCurrentDir(projectDir), 'modules'), { recursive: true });
  fs.mkdirSync(path.join(getWikiCurrentDir(projectDir), 'workflows'), { recursive: true });
  fs.mkdirSync(path.join(getWikiCurrentDir(projectDir), 'runbooks'), { recursive: true });
  fs.mkdirSync(path.join(getWikiCurrentDir(projectDir), '.claims'), { recursive: true });
  for (const sub of ['prd', 'requirements', 'design', 'adr', 'test-design']) {
    fs.mkdirSync(path.join(getWikiArtifactsDir(projectDir), sub), { recursive: true });
  }
  fs.mkdirSync(getWikiChangesDir(projectDir), { recursive: true });

  writeConfig(projectDir, config);
  syncGitignore(projectDir, config.git_track);

  const registry = readRegistry(projectDir);
  writeRegistry(projectDir, registry);
  generateWikiIndexes(projectDir);

  const summary = syncProject(projectDir, opts.force ?? false);

  if (opts.hooks) {
    const hasGit = fs.existsSync(path.join(projectDir, '.git'));
    installHooks(projectDir, { git: hasGit, ci: true });
  }

  return summary;
}

export function syncProject(projectDir: string, force = false): SyncSummary {
  const config = readConfig(projectDir);
  if (!config) {
    throw new Error(`Project is not initialized with Forge. Run 'forge init' first.`);
  }

  const pkgVersion = getPackageVersion();
  if (config.version !== pkgVersion) {
    config.version = pkgVersion;
    writeConfig(projectDir, config);
  }

  const now = new Date().toISOString();
  const manifest: ForgeManifest = readManifest(projectDir) ?? {
    version: pkgVersion,
    installed_at: now,
    updated_at: now,
    files: {},
  };
  manifest.version = pkgVersion;
  manifest.updated_at = now;

  const skills = loadCanonicalSkills(config.packs);
  const agents = loadCanonicalAgents();
  const agentsMdBlock = buildAgentsMdBlock(config);

  const allResults: ManagedWriteResult[] = [
    ...generateCliShims(projectDir, manifest, force),
    ...installTemplatesAndProfiles(projectDir, config, manifest, force),
  ];

  if (config.tools.includes('antigravity')) {
    allResults.push(
      ...applyAntigravityAdapter(projectDir, skills, agentsMdBlock, manifest, force),
    );
  }
  if (config.tools.includes('copilot')) {
    allResults.push(
      ...applyCopilotAdapter(projectDir, skills, agents, agentsMdBlock, manifest, force),
    );
  }
  if (config.tools.includes('claude')) {
    allResults.push(
      ...applyClaudeAdapter(projectDir, skills, agents, agentsMdBlock, manifest, force),
    );
  }

  writeManifest(projectDir, manifest);

  const written: string[] = [];
  const unchanged: string[] = [];
  const skippedModified: string[] = [];

  for (const r of allResults) {
    if (r.status === 'written') written.push(r.relativePath);
    else if (r.status === 'unchanged') unchanged.push(r.relativePath);
    else skippedModified.push(r.relativePath);
  }

  return { config, written, unchanged, skippedModified };
}
