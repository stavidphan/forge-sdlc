---
name: forge-approve
description: Use when a human is ready to approve and lock RA (Gate 1) or SD (Gate 2) artifacts for a Change Record
---

# Forge Approve (Human Gate Lock)

<HARD-GATE>
An agent MUST NEVER execute `forge approve` without explicit human confirmation in this conversation turn.
</HARD-GATE>

## Procedure

1. Identify the target `<CHG-ID>` and `<stage>` (`ra` for Gate 1, `sd` for Gate 2).
2. List every draft artifact in `wiki/artifacts/` matching `change_id: <CHG-ID>` for that stage, summarizing:
   - Artifact ID, title, version, file path
   - For `ra`: list every `AC-xxx` acceptance criterion
   - For `sd`: list API contracts, ADRs, and `TD-xxx` test coverage mapping
3. Ask the human explicitly: *"Do you approve locking these Gate [1/2] artifacts? Once approved, they become immutable."*
4. **Wait for explicit human confirmation.**
5. After confirmation, run:
   ```bash
   .forge/bin/forge approve --stage <ra|sd> --change <CHG-ID> --yes
   ```
   - If the CLI reports `git config user.name` is missing in non-interactive mode, ask the human for their approver name and re-run with `--by "<Name>" --yes`.
6. Report the locked artifact keys, SHA-256 confirmation, and (for Gate 2) the generated `baseline.yaml` path.
