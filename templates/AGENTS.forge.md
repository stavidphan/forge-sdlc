# Forge SDLC Rules

This repository is governed by the **Forge SDLC** framework (Living Project Wiki + Human-Gated Autonomous SDLC). All non-trivial code changes must run through a tracked Change Record (`CHG-xxxx`) and its required gates rather than ad-hoc editing.

## How to Comply (Workflow & Slash Commands)
- **No manual terminal commands needed from the user:** When the user invokes a `/forge-*` slash command or describes a task in natural language (e.g., "add feature X", "fix bug Y"), **you (the agent) load the matching `forge-*` skill and run `.forge/bin/forge ...` yourself**.
- **Human-in-the-loop approvals:** Never run `.forge/bin/forge approve ... --yes` on your own. Summarize the artifacts/`change.md`, ask the user for explicit confirmation in chat, and only run `--yes` after they approve.
- **Read-only / Q&A:** Read `wiki/current/index.md` first (if missing, suggest `/forge-wiki-init`).
- **Full flow** (`feature`, `behavior`, `migration`, or any `--supersedes`): `/forge-change` → `/forge-ra` → `/forge-approve ra` → `/forge-sd` → `/forge-approve sd` → `/forge-execute` → `/forge-wiki-update`.
- **Fast-track** (small `bugfix` or `refactor` without `--supersedes`): `/forge-change` (`--fast`) → fill `change.md` (`## Scope`, `## Repro / Test Plan`) → `/forge-approve light` → `/forge-execute` → `/forge-wiki-update`.

## Hard Rules
1. **Project Knowledge First:** Always inspect `wiki/current/index.md` before scanning the codebase. For targeted lookups, use `.forge/bin/forge wiki search "<query>"` and `.forge/bin/forge wiki read <id> --section <h> --with-claims`.
2. **Immutable Approved Artifacts (`wiki/artifacts/`):** NEVER edit, overwrite, or delete any file whose status is `approved` in `.forge/registry.yaml`. To change approved behavior, create a new Change Record (`/forge-change "<title>" --supersedes <ID@vN>`).
3. **Deterministic Gate Enforcement:** Never skip the required gates for the change's flow (full: Gate 1 RA & Gate 2 SD; fast-track `bugfix`/`refactor`: Light Gate). Always execute `.forge/bin/forge check gate <stage> --change <CHG-ID>` before advancing; if it exits non-zero, STOP immediately and report the block.
4. **Wiki Write Boundary:** `/forge-wiki-init` and `/forge-wiki-update` may ONLY write inside `wiki/current/`. Never touch `wiki/artifacts/` or `wiki/changes/` during wiki sync.
5. **Evidence Before Claims:** Never declare a task, review, or Official API-Level UT complete without running the verification command and citing its fresh output.
6. **Project Settings:** Active profiles: `{{PROFILES}}` | Artifact language: `{{LANGUAGE}}` | Max rework loops: `{{MAX_REWORK}}`.
