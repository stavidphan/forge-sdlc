import fs from 'node:fs';
import path from 'node:path';
import type { ForgeManifest, SkillPack } from '../core/types.js';
import { getPackageRoot, toPosixPath } from '../core/paths.js';
import { upsertMarkedBlock, writeManagedFile, type ManagedWriteResult } from '../core/manifest.js';

export interface AdapterSkill {
  pack: SkillPack;
  name: string;
  skillDir: string;
  files: Array<{ relToSkill: string; content: string }>;
}

export interface AdapterAgent {
  name: string;
  filename: string;
  content: string;
}

export function loadCanonicalSkills(packs: SkillPack[]): AdapterSkill[] {
  const pkgRoot = getPackageRoot();
  const skillsRoot = path.join(pkgRoot, 'skills');
  const results: AdapterSkill[] = [];

  for (const pack of packs) {
    const packDir = path.join(skillsRoot, pack);
    if (!fs.existsSync(packDir)) continue;
    for (const entry of fs.readdirSync(packDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillDir = path.join(packDir, entry.name);
      const skillMd = path.join(skillDir, 'SKILL.md');
      if (!fs.existsSync(skillMd)) continue;

      const files: Array<{ relToSkill: string; content: string }> = [];
      const walk = (d: string): void => {
        for (const f of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, f.name);
          if (f.isDirectory()) walk(full);
          else if (f.isFile()) {
            files.push({
              relToSkill: toPosixPath(path.relative(skillDir, full)),
              content: fs.readFileSync(full, 'utf8'),
            });
          }
        }
      };
      walk(skillDir);
      results.push({ pack, name: entry.name, skillDir, files });
    }
  }
  return results;
}

export function loadCanonicalAgents(): AdapterAgent[] {
  const pkgRoot = getPackageRoot();
  const agentsDir = path.join(pkgRoot, 'agents');
  if (!fs.existsSync(agentsDir)) return [];
  const agents: AdapterAgent[] = [];
  for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.md')) {
      agents.push({
        name: entry.name.replace(/\.md$/, ''),
        filename: entry.name,
        content: fs.readFileSync(path.join(agentsDir, entry.name), 'utf8'),
      });
    }
  }
  return agents;
}

export function applyAntigravityAdapter(
  projectDir: string,
  skills: AdapterSkill[],
  agentsMdBlock: string,
  manifest: ForgeManifest,
  force: boolean,
): ManagedWriteResult[] {
  const results: ManagedWriteResult[] = [];

  // 1. Copy skills to .agents/skills/<name>/
  for (const skill of skills) {
    for (const file of skill.files) {
      const targetRel = path.join('.agents', 'skills', skill.name, file.relToSkill);
      results.push(writeManagedFile(projectDir, targetRel, file.content, manifest, force));
    }
  }

  // 2. Write always-on rule in .agents/rules/forge.md
  const ruleContent = [
    '---',
    'trigger: always_on',
    'description: Forge SDLC workflow governance, wiki pointer, and artifact immutability rules',
    '---',
    '',
    agentsMdBlock,
    '',
  ].join('\n');
  results.push(
    writeManagedFile(projectDir, path.join('.agents', 'rules', 'forge.md'), ruleContent, manifest, force),
  );

  // 3. Upsert marked block in AGENTS.md
  upsertMarkedBlock(path.join(projectDir, 'AGENTS.md'), 'forge', agentsMdBlock);

  return results;
}
