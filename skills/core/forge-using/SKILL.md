---
name: forge-using
description: Use when starting any session or task in a repository that has a .forge/ directory or wiki/ knowledge base
---

# Using Forge SDLC

## Hard Rules (No Exceptions)

1. **Read `wiki/current/index.md` first** before scanning source files. Use `.forge/bin/forge wiki search "<query>"`, `.forge/bin/forge wiki read <id> --section <h> --with-claims`, and `.forge/bin/forge wiki graph --page <id>` for fast, claim-verified retrieval.
2. **Never edit approved artifacts.** Any file under `wiki/artifacts/` listed as `status: approved` in `.forge/registry.yaml` is immutable. To change approved behavior, use `/forge-change` with `--supersedes`.
3. **Never bypass CLI gates.** Before starting SD, execution, or wiki sync, run `forge check gate <stage> --change <CHG-ID>`. If exit code is non-zero, STOP immediately. Fast-track `bugfix`/`refactor` changes use the Light Gate (`forge approve --stage light`) instead of Gate 1/2.
4. **Never claim completion without fresh command output.**

## Available Forge Skills
- `/forge-wiki-init` — Build initial `wiki/current/` from codebase
- `/forge-wiki-update` — Incrementally sync `wiki/current/` after code changes
- `/forge-change` — Create a new Change Record (`CHG-xxxx`)
- `/forge-ra` — Requirements Analysis (Human + AI, before Gate 1)
- `/forge-sd` — System Design & Test Design (Human + AI, before Gate 2)
- `/forge-approve` — Human approval & SHA-256 locking for Gate 1 (`ra`) or Gate 2 (`sd`)
- `/forge-execute` — Post-Gate-2 autonomous execution (Task DAG → Dev → 2-stage Review → Rework → Official API UT → Evidence)
- `/forge-status` / `/forge-verify` — Inspect state or verify artifact integrity

## Rationalizations to Reject

| Excuse | Reality |
|---|---|
| "It's just a tiny typo in the approved REQ, I'll fix it inline" | Editing breaks SHA-256 and fails `forge verify`. Create a Change Record instead. |
| "The user is in a hurry, let's skip SD and code directly" | `forge check gate exec` blocks execution without Gate 2. No shortcuts. |
| "I remember how this repo works, no need to read wiki/" | `wiki/current/` is the source of truth for modules and conventions. Read `wiki/current/index.md` first. |
