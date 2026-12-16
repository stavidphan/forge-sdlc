import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import type { ForgeConfig } from './types.js';
import { getConfigPath, getPackageVersion, writeFileAtomic } from './paths.js';
import { validateConfigData } from './schema.js';

export const DEFAULT_CONFIG: ForgeConfig = {
  version: getPackageVersion(),
  tools: ['antigravity', 'copilot', 'claude'],
  profiles: ['python'],
  packs: ['core', 'wiki', 'change', 'sdlc-ra-sd', 'sdlc-exec'],
  git_track: true,
  artifact_language: 'en',
  artifact_layout: 'by-type',
  policy: {
    max_rework: 3,
    require_official_ut: true,
    wiki_split_threshold_files: 12,
  },
};

export function readConfig(projectDir: string): ForgeConfig | null {
  const configPath = getConfigPath(projectDir);
  if (!fs.existsSync(configPath)) return null;
  const parsed = YAML.parse(fs.readFileSync(configPath, 'utf8')) as Partial<ForgeConfig> | null;
  const merged: ForgeConfig = {
    ...DEFAULT_CONFIG,
    ...(parsed ?? {}),
    policy: {
      ...DEFAULT_CONFIG.policy,
      ...(parsed?.policy ?? {}),
    },
  };
  const check = validateConfigData(merged);
  if (!check.valid) {
    throw new Error(`Invalid .forge/config.yaml:\n  - ${check.errors.join('\n  - ')}`);
  }
  return merged;
}

export function writeConfig(projectDir: string, config: ForgeConfig): void {
  writeFileAtomic(getConfigPath(projectDir), YAML.stringify(config));
}

export function detectGitUser(projectDir: string): string | null {
  try {
    const out = execFileSync('git', ['config', 'user.name'], {
      cwd: projectDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export function getGitHeadShort(projectDir: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: projectDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

const GITIGNORE_START = '# forge:start';
const GITIGNORE_END = '# forge:end';

export function syncGitignore(projectDir: string, gitTrack: boolean): void {
  const gitignorePath = path.join(projectDir, '.gitignore');
  const existing = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : '';

  const blockRegex = new RegExp(
    `${GITIGNORE_START}[\\s\\S]*?${GITIGNORE_END}\\r?\\n?`,
    'g',
  );
  const cleaned = existing.replace(blockRegex, '').trimEnd();

  if (gitTrack) {
    if (cleaned !== existing.trimEnd() && fs.existsSync(gitignorePath)) {
      fs.writeFileSync(gitignorePath, cleaned.length > 0 ? `${cleaned}\n` : '', 'utf8');
    }
    return;
  }

  const block = [
    GITIGNORE_START,
    '.forge/',
    'wiki/',
    GITIGNORE_END,
  ].join('\n');

  const next = cleaned.length > 0 ? `${cleaned}\n\n${block}\n` : `${block}\n`;
  fs.writeFileSync(gitignorePath, next, 'utf8');
}
