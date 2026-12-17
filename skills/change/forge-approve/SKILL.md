---
name: forge-approve
description: Use when a human is ready to approve and lock RA (Gate 1) or SD (Gate 2) artifacts for a Change Record
---

# Forge Approve (Human Gate Lock)

<HARD-GATE>
An agent MUST NEVER execute `forge approve` without explicit human confirmation in this conversation turn.
</HARD-GATE>

## Procedure

1. Identify the target `<CHG-ID>` and `<stage>` (`ra` for Gate 1, `sd` for Gate 2, or `light` for fast-track Light Gate).
2. Summarize what will be locked:
   - For `ra` / `sd`: list every draft artifact in `wiki/artifacts/` matching `change_id: <CHG-ID>` (ID, title, version, file path, `AC-xxx` for `ra`, API contracts / ADRs / `TD-xxx` for `sd`).
   - For `light`: summarize `wiki/changes/<CHG-ID>-<slug>/change.md` (Motivation, `## Scope`, and `## Repro / Test Plan`).
3. Ask the human explicitly: *"Do you approve locking this [Gate 1 / Gate 2 / Light Gate]? Once approved, it becomes immutable."*
4. **Wait for explicit human confirmation.**
5. After confirmation, run:
   ```bash
   .forge/bin/forge approve --stage <ra|sd|light> --change <CHG-ID> --yes
   ```
   - If the CLI reports `git config user.name` is missing in non-interactive mode, ask the human for their approver name and re-run with `--by "<Name>" --yes`.
6. Report the locked artifact keys, SHA-256 confirmation, and (for Gate 2) the generated `baseline.yaml` path.
