import fs from 'node:fs';
import path from 'node:path';
import type { ForgeManifest } from '../core/types.js';
import { getPackageRoot } from '../core/paths.js';
import { upsertMarkedBlock, writeManagedFile, type ManagedWriteResult } from '../core/manifest.js';
import type { AdapterAgent, AdapterSkill } from './antigravity.js';

export function applyClaudeAdapter(
  projectDir: string,
  skills: AdapterSkill[],
  agents: AdapterAgent[],
  agentsMdBlock: string,
  manifest: ForgeManifest,
  force: boolean,
): ManagedWriteResult[] {
  const results: ManagedWriteResult[] = [];

  // 1. Copy skills to .claude/skills/<name>/
  for (const skill of skills) {
    for (const file of skill.files) {
      const targetRel = path.join('.claude', 'skills', skill.name, file.relToSkill);
      results.push(writeManagedFile(projectDir, targetRel, file.content, manifest, force));
    }
  }

  // 2. Copy agents to .claude/agents/<role>.md
  for (const agent of agents) {
    const targetRel = path.join('.claude', 'agents', `${agent.name}.md`);
    results.push(writeManagedFile(projectDir, targetRel, agent.content, manifest, force));
  }

  // 3. Copy PreToolUse lock-guard script to .forge/hooks/claude-lock-guard.mjs
  const hookSrc = path.join(getPackageRoot(), 'hooks', 'claude-lock-guard.mjs');
  if (fs.existsSync(hookSrc)) {
    const hookContent = fs.readFileSync(hookSrc, 'utf8');
    results.push(
      writeManagedFile(
        projectDir,
        path.join('.forge', 'hooks', 'claude-lock-guard.mjs'),
        hookContent,
        manifest,
        force,
      ),
    );
  }

  // 4. Merge PreToolUse hook into .claude/settings.json safely
  const settingsPath = path.join(projectDir, '.claude', 'settings.json');
  let settings: Record<string, unknown> = {};
  if (fs.existsSync(settingsPath)) {
    const rawSettings = fs.readFileSync(settingsPath, 'utf8');
    try {
      settings = JSON.parse(rawSettings) as Record<string, unknown>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to parse existing .claude/settings.json (${msg}). Fix the JSON syntax before running 'forge sync'.`,
      );
    }
  }
  const hooks = (settings.hooks as Record<string, unknown[]>) ?? {};
  const preToolUse = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const guardCommand = 'node "${CLAUDE_PROJECT_DIR}/.forge/hooks/claude-lock-guard.mjs"';
  const expectedMatcher = 'Write|Edit|MultiEdit|NotebookEdit';
  const existingEntry = preToolUse.find((item) => JSON.stringify(item).includes('claude-lock-guard.mjs')) as
    | { matcher?: string }
    | undefined;
  if (existingEntry) {
    existingEntry.matcher = expectedMatcher;
  } else {
    preToolUse.push({
      matcher: expectedMatcher,
      hooks: [
        {
          type: 'command',
          command: guardCommand,
        },
      ],
    });
  }
  hooks.PreToolUse = preToolUse;
  settings.hooks = hooks;

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');

  // 5. Upsert CLAUDE.md and AGENTS.md
  upsertMarkedBlock(
    path.join(projectDir, 'CLAUDE.md'),
    'forge',
    `See \`AGENTS.md\` for full Forge SDLC rules.\n\n${agentsMdBlock}`,
  );
  upsertMarkedBlock(path.join(projectDir, 'AGENTS.md'), 'forge', agentsMdBlock);

  return results;
}
