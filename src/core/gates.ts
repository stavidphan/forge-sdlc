import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type { ExecutionBaseline, GateCheckResult } from './types.js';
import { hasPassedStage, readChangeState } from './state.js';
import { readRegistry, verifyAllApproved } from './registry.js';
import { normalizeMarkdownBody, sha256 } from './hash.js';

export function checkGate(
  projectDir: string,
  stage: 'sd' | 'exec' | 'wiki',
  changeId: string,
): GateCheckResult {
  const errors: string[] = [];
  const state = readChangeState(projectDir, changeId);

  if (!state) {
    return {
      ok: false,
      stage,
      change_id: changeId,
      errors: [`Change ${changeId} not found. Run 'forge change new "<title>"' first.`],
    };
  }

  const registry = readRegistry(projectDir);
  const flow = state.flow ?? 'full';

  if (stage === 'sd') {
    if (flow === 'fast') {
      errors.push(
        `BLOCKED: Gate 'sd' is not applicable for fast-track change ${changeId}. Run 'forge approve --stage light --change ${changeId}' and 'forge check gate exec --change ${changeId}'.`,
      );
      return { ok: false, stage, change_id: changeId, errors };
    }
    if (!hasPassedStage(state, 'RA_APPROVED')) {
      errors.push(
        `BLOCKED: Gate 1 (RA_APPROVED) not passed for ${changeId} (current status: ${state.status}). Run 'forge approve --stage ra --change ${changeId}' first.`,
      );
    }
    if (state.artifacts.ra.length === 0) {
      errors.push(`BLOCKED: No approved RA artifacts recorded for ${changeId}.`);
    } else {
      const verify = verifyAllApproved(projectDir, state.artifacts.ra);
      if (!verify.ok) {
        for (const issue of verify.issues) {
          errors.push(`BLOCKED: [${issue.key}] ${issue.reason}`);
        }
      }
    }
    return { ok: errors.length === 0, stage, change_id: changeId, errors };
  }

  if (stage === 'exec') {
    if (flow === 'fast') {
      if (!hasPassedStage(state, 'LIGHT_APPROVED')) {
        errors.push(
          `BLOCKED: Light Gate (LIGHT_APPROVED) not passed for ${changeId} (current status: ${state.status}). Run 'forge approve --stage light --change ${changeId}' first.`,
        );
      }
      if (!state.baseline_path) {
        errors.push(`BLOCKED: Missing Light Execution Baseline (baseline.yaml) for ${changeId}.`);
      } else {
        const baselineAbs = path.join(projectDir, state.baseline_path);
        if (!fs.existsSync(baselineAbs)) {
          errors.push(`BLOCKED: Baseline file not found at ${state.baseline_path}.`);
        } else {
          const baseline = YAML.parse(fs.readFileSync(baselineAbs, 'utf8')) as ExecutionBaseline;
          const lightEntries = baseline.artifacts.filter((a) => a.type === 'light');
          if (lightEntries.length !== 1 || baseline.artifacts.length !== 1) {
            errors.push(`BLOCKED: Fast-track baseline must contain exactly one 'light' entry.`);
          } else {
            const ref = lightEntries[0];
            const lightAbs = path.join(projectDir, ref.path);
            if (!fs.existsSync(lightAbs)) {
              errors.push(`BLOCKED: Light baseline file missing at ${ref.path}.`);
            } else {
              const currentHash = sha256(normalizeMarkdownBody(fs.readFileSync(lightAbs, 'utf8')));
              if (currentHash !== ref.content_hash) {
                errors.push(
                  `BLOCKED: Light baseline ${ref.path} hash mismatch — change.md was modified after Light Gate approval.`,
                );
              }
            }
          }
        }
      }
      return { ok: errors.length === 0, stage, change_id: changeId, errors };
    }

    if (!hasPassedStage(state, 'SD_APPROVED')) {
      errors.push(
        `BLOCKED: Gate 2 (SD_APPROVED) not passed for ${changeId} (current status: ${state.status}). Run 'forge approve --stage sd --change ${changeId}' first.`,
      );
    }

    if (!state.baseline_path) {
      errors.push(`BLOCKED: Missing Approved Execution Baseline (baseline.yaml) for ${changeId}.`);
    } else {
      const baselineAbs = path.join(projectDir, state.baseline_path);
      if (!fs.existsSync(baselineAbs)) {
        errors.push(`BLOCKED: Baseline file not found at ${state.baseline_path}.`);
      } else {
        const baseline = YAML.parse(fs.readFileSync(baselineAbs, 'utf8')) as ExecutionBaseline;
        const keys = baseline.artifacts.map((a) => a.key);
        const verify = verifyAllApproved(projectDir, keys);
        if (!verify.ok) {
          for (const issue of verify.issues) {
            errors.push(`BLOCKED: [${issue.key}] ${issue.reason}`);
          }
        }
        // Check baseline hashes match registry hashes
        for (const ref of baseline.artifacts) {
          const reg = registry.artifacts[ref.key];
          if (!reg || reg.content_hash !== ref.content_hash) {
            errors.push(`BLOCKED: Baseline artifact ${ref.key} hash does not match registry.`);
          }
        }
        // Traceability check: SD and TD must exist and link back to REQ
        const reqIds = new Set(
          baseline.artifacts.filter((a) => a.type === 'req').map((a) => a.id),
        );
        const sdEntries = baseline.artifacts.filter((a) => a.type === 'sd');
        const tdEntries = baseline.artifacts.filter((a) => a.type === 'td');
        if (reqIds.size === 0) {
          errors.push(`BLOCKED: Baseline has no REQ artifact.`);
        }
        if (sdEntries.length === 0) {
          errors.push(`BLOCKED: Baseline has no SD (System Design) artifact.`);
        }
        if (tdEntries.length === 0) {
          errors.push(`BLOCKED: Baseline has no TD (Test Design) artifact.`);
        }
        for (const sd of sdEntries) {
          const links = registry.artifacts[sd.key]?.links;
          const refs = [...(links?.implements ?? []), ...(links?.derived_from ?? [])];
          if (!refs.some((id) => reqIds.has(id))) {
            errors.push(
              `BLOCKED: Traceability gap — ${sd.id} must link to a REQ artifact via links.implements or links.derived_from.`,
            );
          }
        }
        for (const td of tdEntries) {
          const links = registry.artifacts[td.key]?.links;
          const refs = [...(links?.verifies ?? []), ...(links?.derived_from ?? [])];
          if (!refs.some((id) => reqIds.has(id))) {
            errors.push(
              `BLOCKED: Traceability gap — ${td.id} must link to a REQ artifact via links.verifies or links.derived_from.`,
            );
          }
        }
      }
    }

    return { ok: errors.length === 0, stage, change_id: changeId, errors };
  }

  // stage === 'wiki'
  if (!hasPassedStage(state, 'PR_READY')) {
    errors.push(
      `BLOCKED: Wiki sync requires change ${changeId} to reach PR_READY (current status: ${state.status}).`,
    );
  }
  return { ok: errors.length === 0, stage, change_id: changeId, errors };
}
