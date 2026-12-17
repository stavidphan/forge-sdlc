---
name: forge-change
description: Use when starting a new feature, bugfix, refactoring, or modifying behavior covered by an already-approved artifact
---

# Forge Change Record

## Procedure

1. Confirm `wiki/current/overview.md` exists (if not, recommend running `/forge-wiki-init` first).
2. Create the Change Record via CLI:
   - New feature / full-flow change:
     ```bash
     .forge/bin/forge change new "<Clear Change Title>" --type feature
     ```
   - Small bugfix or refactor (fast-track Light Gate, no superseded artifacts):
     ```bash
     .forge/bin/forge change new "<Clear Change Title>" --type bugfix --fast
     # or --type refactor --fast
     ```
   - Modifying behavior covered by an approved artifact (full flow required):
     ```bash
     .forge/bin/forge change new "<Clear Change Title>" --type behavior --supersedes REQ-001@v1,SD-001@v1
     ```
3. Fill in `wiki/changes/<CHG-ID>-<slug>/change.md` (Motivation, Before/After Behavior, Impact — and for `--fast`: `## Scope` and `## Repro / Test Plan`).
4. Tell the user the created `CHG-ID`:
   - Full flow: instruct them to proceed with `/forge-ra <CHG-ID>`.
   - Fast-track (`--fast`): instruct them to review `change.md` and proceed directly with `/forge-approve light <CHG-ID>`.
