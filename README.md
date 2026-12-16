# Forge SDLC (`forge-sdlc`)

A skills-first, plain-file **Project Engineering Knowledge & Human-Gated Autonomous SDLC Framework** supporting **Antigravity**, **GitHub Copilot**, and **Claude Code**.

Forge turns any new or existing repository into an AI-operable SDLC workspace:
1. **Living Project Wiki (`wiki/current/`)** — bottom-up codebase documentation built and incrementally updated from git diffs so agents understand your repo without rescanning everything.
2. **Immutable Controlled Artifacts (`wiki/artifacts/`)** — PRDs, Requirements (`REQ`), System Designs (`SD`), ADRs, and Test Designs (`TD`) locked with SHA-256 hashes once approved. Behavior changes go through **Change Records (`wiki/changes/`)**.
3. **Human-Gated Autonomous Execution** — Humans approve **Gate 1 (RA)** and **Gate 2 (SD)**; afterward, `/forge-execute` autonomously runs Task DAG planning, isolated TDD coding, 2-stage independent read-only review, bounded rework, Official API-Level UT Spec & Code, and evidence packaging (`PR_READY`).

---

## 1. Installation

### Prerequisites
- **Node.js ≥ 20**
- **Git** (recommended for diff-driven wiki updates and pre-commit verification)

### Option A: Install via `npx` (when published / from registry)
Run inside your target project root:
```bash
npx forge-sdlc init --tools antigravity,copilot,claude --profile python,vite --git-track false
```

### Option B: Install from this repository (local / internal team)
Clone and build `forge-sdlc` once:
```bash
git clone https://github.com/stavidphan/forge-sdlc.git
cd forge-sdlc
npm install && npm run build
npm link   # optional: exposes `forge` and `forge-sdlc` globally
```
Then inside any target project directory:
```bash
forge init --tools antigravity,copilot,claude --profile python,vite --git-track false
# or without npm link:
node /path/to/forge-sdlc/dist/cli/index.js init --tools antigravity,copilot,claude --profile python,vite --git-track false
```

### Init Flags
| Flag | Values | Description |
|---|---|---|
| `--tools` | `antigravity,copilot,claude` | Target AI coding tools to generate adapters for |
| `--profile` | `python,vite,java` | Active stack profiles (auto-detected if omitted) |
| `--packs` | `core,wiki,change,sdlc-ra-sd,sdlc-exec` | Skill packs to install (all enabled by default) |
| `--git-track` | `true` \| `false` | `false` adds `.forge/` and `wiki/` to `.gitignore` for local-only use |
| `--lang` | `en`, `vi`, ... | Language for generated artifact prose (frontmatter stays English) |
| `--hooks` | flag | Also install `.git/hooks/pre-commit` and `.github/workflows/forge-verify.yml` |
| `--force` | flag | Overwrite user-modified managed files |

### What `init` Creates in Your Project
- `.forge/bin/forge` & `.forge/bin/forge.cmd` — local CLI shim used by skills & hooks (works in Python/Java repos with no `node_modules`).
- `.forge/config.yaml`, `.forge/registry.yaml`, `.forge/manifest.json` — plain-file state, artifact lock registry, and safe-update manifest.
- `.forge/profiles/<name>/` — active stack profiles with auto-detected `root` directories (overrideable in `.forge/custom/profiles/`).
- `.forge/templates/` — controlled artifact templates (overrideable in `.forge/custom/templates/`).
- `wiki/` — `current/` (Living Wiki), `artifacts/` (Controlled Artifacts), `changes/` (Change Records).
- Tool adapters: `.agents/skills/` + `.agents/rules/forge.md` (Antigravity), `.github/skills/` + `.github/agents/` + `.github/copilot-instructions.md` (Copilot), `.claude/skills/` + `.claude/agents/` + `.claude/settings.json` `PreToolUse` lock-guard (Claude Code), and `AGENTS.md`.

---

## 2. Chat-First SDLC Workflow

After `init`, run the entire SDLC directly inside your IDE agent chat:

1. **Build Wiki:** `/forge-wiki-init`
   Scans modules (`forge wiki scan`), generates leaf module pages + `.claims/` sidecars, synthesizes architecture/workflows/overview bottom-up, builds `index.md`, and lints.
2. **Start a Change:** `/forge-change "<Feature Title>"`
   Creates `CHG-0001` and `wiki/changes/CHG-0001-.../change.md`.
   *(To change behavior covered by an approved artifact: `/forge-change "<Title>" --supersedes REQ-001@v1,SD-001@v1`)*
3. **Requirement Analysis (Human + AI):** `/forge-ra CHG-0001`
   Clarifies requirements and drafts `PRD-001.md` and `REQ-001.md` with testable Acceptance Criteria (`AC-xxx`).
4. **Gate 1 — Approve RA:** `/forge-approve ra`
   Summarizes drafts, asks explicit human confirmation, and SHA-256 locks RA artifacts in `.forge/registry.yaml`.
5. **System Design (Human + AI):** `/forge-sd CHG-0001`
   *(Blocked by CLI if Gate 1 is not passed.)* Designs `SD-001.md`, `ADR-001.md`, and `TD-001.md` linked to `REQ-001`.
6. **Gate 2 — Approve SD:** `/forge-approve sd`
   Locks SD artifacts and generates `wiki/changes/CHG-0001-.../baseline.yaml`.
7. **Autonomous Execution (Post-Gate 2):** `/forge-execute CHG-0001`
   *(Blocked by CLI if Gate 2 / baseline / hashes fail.)* Runs: Task DAG → Isolated Dev (TDD) → 2-stage read-only Review (`forge-spec-reviewer` + `forge-quality-reviewer`) → Bounded Rework (≤ `max_rework`) → **Official API-Level UT Spec & Code** → Evidence (`PR_READY`).
8. **Sync Living Wiki:** `/forge-wiki-update CHG-0001`
   Incrementally regenerates only `wiki/current/` pages affected by the diff and verifies `forge wiki check-boundary`.

---

## 3. CLI Reference

```bash
.forge/bin/forge init [--tools ...] [--profile ...] [--packs ...] [--git-track true|false] [--lang en|vi] [--hooks]
.forge/bin/forge sync [--force]            # Regenerate tool adapters without clobbering user edits
.forge/bin/forge update [--force]          # Update framework files & version in config/manifest
.forge/bin/forge status                    # Show config, active changes, and locked artifacts
.forge/bin/forge verify                    # Verify SHA-256 integrity of all approved artifacts (EXIT 1 on tamper)
.forge/bin/forge artifact new <prd|req|sd|adr|td> --change CHG-xxxx [--title "..."]
.forge/bin/forge lock <file> [--by <name>] # Validate & lock a single controlled artifact
.forge/bin/forge approve --stage ra|sd --change CHG-xxxx [--by <name>] [--yes]
.forge/bin/forge check gate sd|exec|wiki --change CHG-xxxx
.forge/bin/forge change new "<title>" [--supersedes REQ-001@v1] [--type feature|behavior|bugfix] [--skip-wiki-check]
.forge/bin/forge change list | show <CHG-ID> | transition <CHG-ID> <STATUS> | close <CHG-ID>
.forge/bin/forge wiki scan | index | lint | diff [--since <ref>] | check-boundary
.forge/bin/forge hooks install [--git] [--ci]
```

---

## 4. Enforcement & Local-Only Mode

- **Claude Code Hook vs. Bash/Other Tools:** Claude Code installs `.forge/hooks/claude-lock-guard.mjs` (`PreToolUse` on `Write|Edit|MultiEdit|NotebookEdit`). Shell commands (e.g., `sed -i`, `>`) and tools without `PreToolUse` hooks (Antigravity, Copilot) rely on `AGENTS.md` rules plus deterministic `forge verify` checks at every gate and optional git pre-commit / CI checks (`forge hooks install --git --ci`).
- **Human Approval (D6):** `/forge-approve` always requires explicit confirmation in chat before invoking `forge approve --stage ra|sd --yes`. In TTY mode without `--yes`, CLI prompts `[y/N]`; in non-TTY mode without `--yes`, CLI exits 1. Approver identity is auto-detected from `git config user.name` (or prompted if unavailable).
- **Evidence & Review Guards:** Transitioning to `OFFICIAL_UT` requires `review-spec-r*.yaml` and `review-quality-r*.yaml` with `verdict: PASS`; transitioning to `PR_READY` requires non-empty `ut-spec.md`, `official-ut.log`, and `summary.md`. Note that CLI validates presence and non-emptiness; actual test truthfulness relies on Stage 5 execution logs.
- **Local Mode (`--git-track false`):** `.forge/` and `wiki/` (including `.forge/hooks/` and `.forge/bin/`) are gitignored. On a new machine, run `npx forge-sdlc sync` (or `forge sync`) to regenerate tool adapters, shims, and hooks.

---

## 5. Development

```bash
npm install
npm run lint      # Type-check src/ and tests/
npm run build     # Compile TypeScript to dist/
npm test          # Run Vitest suite
```
