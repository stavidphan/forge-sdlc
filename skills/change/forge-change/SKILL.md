---
name: forge-change
description: Use when starting a new feature, bugfix, refactoring, or modifying behavior covered by an already-approved artifact
---

# Forge Change Record

## Procedure

1. Confirm `wiki/current/overview.md` exists (if not, recommend running `/forge-wiki-init` first).
2. Create the Change Record via CLI:
   - New feature / bugfix:
     ```bash
     .forge/bin/forge change new "<Clear Change Title>" --type feature
     ```
   - Modifying behavior covered by an approved artifact:
     ```bash
     .forge/bin/forge change new "<Clear Change Title>" --type behavior --supersedes REQ-001@v1,SD-001@v1
     ```
3. Fill in `wiki/changes/<CHG-ID>-<slug>/change.md` (Motivation, Before/After Behavior, Impact).
4. Tell the user the created `CHG-ID` and instruct them to proceed with `/forge-ra <CHG-ID>`.
