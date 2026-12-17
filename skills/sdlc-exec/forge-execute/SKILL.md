---
name: forge-execute
description: Use when starting autonomous post-Gate-2 implementation, review, rework, and official API-level unit testing for an approved Change Record
---

# Forge Autonomous Execution Pipeline (Post-Gate 2)

<HARD-GATE>
FIRST STEP MUST BE:
```bash
.forge/bin/forge check gate exec --change <CHG-ID>
```
If this command exits non-zero, STOP IMMEDIATELY. Never write code without a valid, hash-verified Approved Execution Baseline (`baseline.yaml`).

NEVER modify any file under `wiki/artifacts/` during execution.
NEVER auto-merge the branch; stop at `PR_READY`.
</HARD-GATE>

## Pipeline Sequence (Execute Autonomously Within This Session)

### Stage 1: Gate Verification & Workspace Isolation
1. Run `.forge/bin/forge check gate exec --change <CHG-ID>`. Halt if non-zero.
2. Transition state:
   ```bash
   .forge/bin/forge change transition <CHG-ID> EXECUTING --note "Autonomous execution started"
   ```
3. Create an isolated git branch (or git worktree) named `feat/<CHG-ID>-<slug>`.
4. Read `wiki/changes/<CHG-ID>-<slug>/baseline.yaml` and active stack profiles from `.forge/profiles/*/profile.yaml` (using each profile's `root` directory as `cwd` for `lint`, `typecheck`, `build`, `test_unit`, and `test_api`):
   - **Full flow (`flow: full`):** load all locked baseline artifacts (`PRD`, `REQ`, `SD`, `ADR`, `TD`).
   - **Fast-track (`flow: fast`):** load `wiki/changes/<CHG-ID>-<slug>/change.md` (`Motivation`, `Scope`, `Repro / Test Plan`). If at any point the change requires altering approved behavior/API or touching files outside `## Scope`, transition to `ESCALATED` and instruct the human to run `.forge/bin/forge change upgrade <CHG-ID>`.

### Stage 2: Task DAG Planning
1. Dispatch `forge-planner` (or execute inline if the current tool has no subagent files, e.g., Antigravity) to decompose `SD-xxx` into atomic, dependency-ordered tasks and write `.forge/runs/<CHG-ID>/tasks.yaml`:
   ```yaml
   change_id: <CHG-ID>
   tasks:
     - id: TASK-001
       profile: python
       title: "..."
       depends_on: []
       files: [...]
       requirements: [AC-001]
       status: pending
   ```
2. Group independent tasks into parallel waves where subagents are supported.

### Stage 3: Isolated Task Implementation (Internal TDD)
For each task (respecting `depends_on`):
- Dispatch a fresh `forge-developer` subagent (for tools without `.agents/` role files such as Antigravity, pass the `forge-developer` role instructions inline in the subagent prompt; if subagents are unavailable, execute inline in degraded mode) with ONLY: the task spec, relevant baseline excerpts, and target source files.
- Developer writes internal unit tests first (TDD), implements code, runs profile lint/typecheck/unit tests, and reports fresh command output.
- If a developer reports `ESCALATION_REQUIRED` (contradiction with locked `REQ`/`SD`), immediately transition to `ESCALATED` and stop for human input.

### Stage 4: Two-Stage Independent Review & Bounded Rework Loop
Transition state:
```bash
.forge/bin/forge change transition <CHG-ID> REVIEWING --note "Implementation complete"
```
Run TWO independent, read-only reviewers in order (never let the implementer self-review):
1. **Review 1 (`forge-spec-reviewer`):** Verify git diff against every `AC-xxx` in `REQ-xxx` and every contract in `SD-xxx`. Save YAML output to `.forge/runs/<CHG-ID>/findings/review-spec-r<N>.yaml`.
2. **Review 2 (`forge-quality-reviewer`):** Verify logic, security, performance, and active profile checklists. Save YAML output to `.forge/runs/<CHG-ID>/findings/review-quality-r<N>.yaml`.

- **If any `critical` or `major` findings exist:**
  - Run `.forge/bin/forge change transition <CHG-ID> REWORK --note "Rework round <N>"`.
  - If CLI exits non-zero (max rework limit reached), run `.forge/bin/forge change transition <CHG-ID> ESCALATED --note "Max rework exceeded"` and STOP.
  - Dispatch a fresh rework developer with the findings YAML, fix issues, re-run tests, transition back to `REVIEWING`, and repeat both reviews.
- **If BOTH reviews return `PASS` (0 critical/major):** proceed to Stage 5.

### Stage 5: Official API-Level UT (or Fast-Track Verification)
Transition state:
```bash
.forge/bin/forge change transition <CHG-ID> OFFICIAL_UT --note "2-stage review passed"
```
- **Full flow (`flow: full`):** Dispatch `forge-ut-engineer` with locked `SD-xxx`, `TD-xxx`, active profiles (`.forge/profiles/*/profile.yaml`), and implemented code:
  1. Generate Official UT Specification at `.forge/runs/<CHG-ID>/evidence/ut-spec.md` (using `.forge/custom/templates/ut-spec.md`, `.forge/profiles/<profile>/ut-spec-template.md`, or `.forge/templates/ut-spec.md`).
  2. Implement Official API-Level UT Code per active profile (`pytest TestClient/httpx` for Python, Vitest/Playwright for Vite, `MockMvc` for Java) covering happy paths, 400/422 validation, 401/403 auth, and state assertions.
  3. Run the full API-level test suite + profile lint/typecheck/build commands (in each profile's `root`). Save raw logs to `.forge/runs/<CHG-ID>/evidence/official-ut.log`.
  4. Confirm 100% PASS (if failures occur, transition to `REWORK` and fix).
- **Fast-track (`flow: fast`):**
  - **`bugfix`:** Write/run a regression test reproducing the bug (confirm fail before fix, pass after fix), run profile lint/typecheck/tests, save raw logs to `.forge/runs/<CHG-ID>/evidence/official-ut.log`, and document fail-before/pass-after proof in `.forge/runs/<CHG-ID>/evidence/regression-proof.md`.
  - **`refactor`:** Run existing test suite + profile lint/typecheck/build commands, and save raw logs to `.forge/runs/<CHG-ID>/evidence/official-ut.log` (no new `ut-spec.md` required).

### Stage 6: Verification, Evidence & PR Ready
1. Run `.forge/bin/forge verify` to prove no approved artifact was touched.
2. Write `.forge/runs/<CHG-ID>/evidence/summary.md` containing: branch name, task list, review verdicts, Official API UT pass output, and traceability matrix (`REQ → SD → Task → Official UT`).
3. Transition state:
   ```bash
   .forge/bin/forge change transition <CHG-ID> PR_READY --note "All checks and official API UT passed"
   ```
4. Report PR-ready summary to the human and remind them to run `/forge-wiki-update <CHG-ID>` after PR review/merge.

## Rationalizations to Reject

| Excuse | Reality |
|---|---|
| "The change is small, I'll skip the read-only reviewers" | Two-stage independent review is mandatory. |
| "Internal unit tests pass, so Official API-Level UT is redundant" | Stage 5 Official API-Level UT Spec & Code is a required contract deliverable before `PR_READY`. |
| "I found a bug in the approved SD, I'll tweak SD-001.md quickly" | Editing locked artifacts breaks `forge verify`. Transition to `ESCALATED` and inform the human. |
