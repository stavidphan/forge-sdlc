---
name: forge-ra
description: Use when analyzing requirements for a Change Record before Gate 1 approval
---

# Forge Requirement Analysis (Phase RA — Human + AI)

<HARD-GATE>
1. Verify state first with `.forge/bin/forge change show <CHG-ID>` (must be `CREATED` or `RA_DRAFT`).
2. Never edit any existing `status: approved` artifact. If the change supersedes an existing artifact (e.g. `REQ-001@v1`), create a NEW file (`REQ-001-v2.md`) with `version: 2` and `supersedes: REQ-001@v1`.
3. Never call `forge approve` yourself; stop at `RA_DRAFT` for human review.
</HARD-GATE>

## Procedure

1. Run `.forge/bin/forge change show <CHG-ID>` to confirm the change exists and is at `CREATED` or `RA_DRAFT`.
2. Read `.forge/runs/<CHG-ID>/state.yaml`, `wiki/changes/<CHG-ID>-*/change.md`, and `wiki/current/index.md` (+ relevant module pages).
3. Check `.forge/config.yaml` for `artifact_language` (write artifact prose in that language; keep frontmatter keys in English).
4. Interview the human with focused clarifying questions (one or two at a time) until scope, actors, non-goals, error cases, and testable Acceptance Criteria (`AC-001`, `AC-002`, ...) are crystal clear.
5. Scaffold draft artifacts with unique auto-incremented IDs using templates (`.forge/custom/templates/` → `.forge/templates/`):
   ```bash
   .forge/bin/forge artifact new prd --change <CHG-ID> --title "<PRD Title>"
   .forge/bin/forge artifact new req --change <CHG-ID> --title "<REQ Title>"
   ```
   Fill in all sections and replace all template placeholders (never leave `<...>` or `_..._`). Ensure `REQ-xxx` has `links.derived_from: [PRD-xxx]` and non-empty `acceptance_criteria[]`.
6. Transition state to `RA_DRAFT`:
   ```bash
   .forge/bin/forge change transition <CHG-ID> RA_DRAFT --note "RA artifacts drafted"
   ```
7. Present a concise summary and tell the user: *"Review the drafts, then run `/forge-approve ra` to lock Gate 1."*
