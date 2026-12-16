---
name: forge-sd
description: Use when designing system architecture, API/data contracts, ADRs, and test designs for a Change Record after Gate 1
---

# Forge System Design (Phase SD — Human + AI)

<HARD-GATE>
FIRST STEP MUST BE:
```bash
.forge/bin/forge check gate sd --change <CHG-ID>
```
If this command exits non-zero, STOP IMMEDIATELY and report the exact CLI error to the user. Never design against unapproved RA drafts.
</HARD-GATE>

## Procedure

1. Run `.forge/bin/forge check gate sd --change <CHG-ID>`. Halt on failure.
2. Read the locked `PRD`/`REQ` artifacts listed in `.forge/runs/<CHG-ID>/state.yaml`, `wiki/current/architecture/`, and active profiles in `.forge/profiles/*/profile.yaml` (noting each profile's `root` directory and commands).
3. Resolve key technical tradeoffs with the human (architecture, API schemas, data migrations, security/performance constraints).
4. Scaffold controlled artifacts using templates (`.forge/custom/templates/` → `.forge/templates/`) with unique auto-incremented IDs:
   ```bash
   .forge/bin/forge artifact new sd --change <CHG-ID> --title "<SD Title>"
   .forge/bin/forge artifact new adr --change <CHG-ID> --title "<ADR Title>"
   .forge/bin/forge artifact new td --change <CHG-ID> --title "<TD Title>"
   ```
   Fill in all sections and remove all template placeholders:
   - `SD-xxx.md`: **MUST** set `links.implements: [REQ-xxx]`. Include Mermaid sequence diagram, API/data contracts, module boundaries per active profile, and security/ops design.
   - `ADR-xxx.md`: Document major architectural decisions (`links.derived_from: [SD-xxx]`).
   - `TD-xxx.md`: **MUST** set `links.verifies: [REQ-xxx]` and `links.derived_from: [SD-xxx]`. Map EVERY `AC-xxx` from `REQ-xxx` to concrete test scenarios (both internal unit tests and Official API-Level UT cases).
5. Transition state to `SD_DRAFT`:
   ```bash
   .forge/bin/forge change transition <CHG-ID> SD_DRAFT --note "SD/ADR/TD drafted"
   ```
6. Present a concise summary and tell the user: *"Review the design artifacts, then run `/forge-approve sd` to lock Gate 2 and generate the Execution Baseline."*

## Rationalizations to Reject

| Excuse | Reality |
|---|---|
| "RA is basically done, I'll start SD before running approve" | `forge check gate sd` blocks this. Lock Gate 1 first. |
| "Test Design can wait until coding" | `forge check gate exec` blocks execution without a locked `TD-xxx` linked to `REQ-xxx`. |
