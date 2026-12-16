import path from 'node:path';
import type { ForgeManifest } from '../core/types.js';
import { upsertMarkedBlock, writeManagedFile, type ManagedWriteResult } from '../core/manifest.js';
import type { AdapterAgent, AdapterSkill } from './antigravity.js';

export function applyCopilotAdapter(
  projectDir: string,
  skills: AdapterSkill[],
  agents: AdapterAgent[],
  agentsMdBlock: string,
  manifest: ForgeManifest,
  force: boolean,
): ManagedWriteResult[] {
  const results: ManagedWriteResult[] = [];

  // 1. Copy skills to .github/skills/<name>/
  for (const skill of skills) {
    for (const file of skill.files) {
      const targetRel = path.join('.github', 'skills', skill.name, file.relToSkill);
      results.push(writeManagedFile(projectDir, targetRel, file.content, manifest, force));
    }
  }

  // 2. Write custom agents to .github/agents/<role>.agent.md
  for (const agent of agents) {
    const targetRel = path.join('.github', 'agents', `${agent.name}.agent.md`);
    results.push(writeManagedFile(projectDir, targetRel, agent.content, manifest, force));
  }

  // 3. Upsert marked block in .github/copilot-instructions.md and AGENTS.md
  upsertMarkedBlock(
    path.join(projectDir, '.github', 'copilot-instructions.md'),
    'forge',
    agentsMdBlock,
  );
  upsertMarkedBlock(path.join(projectDir, 'AGENTS.md'), 'forge', agentsMdBlock);

  return results;
}
