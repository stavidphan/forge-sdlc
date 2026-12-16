# Forge SDLC Framework — Design Specification

**Date:** 2026-12-16
**Status:** Approved (v2 Plan)
**Package:** `forge-sdlc` (CLI: `forge` / `npx forge-sdlc`)

## 1. Purpose & Architecture

Forge turns any software repository into an AI-operable SDLC workspace with two core capabilities:
1. **Project Engineering Knowledge (Wiki Engine):** Structured, agent-readable documentation (`wiki/current/`) built bottom-up and updated incrementally from code diffs.
2. **Human-Gated, Agent-Driven SDLC Core:** Plain-file state machine (`.forge/`), immutable approved artifacts (`wiki/artifacts/`), Change Records (`wiki/changes/`), and deterministic CLI gate enforcement.

### Key Architectural Decisions
- **Skills-first + thin CLI (Node/TypeScript):** Skills orchestrate agent workflows; CLI deterministically manages installation, state transitions, schema validation, SHA-256 locking, verification, wiki indexing/linting, and gate checks.
- **Plain-file state:** All state lives in YAML/JSON/Markdown under `.forge/` and `wiki/`. Both directories may be gitignored (`git_track: false`) or committed (`git_track: true`). All CLI checks work locally regardless of git tracking.
- **Chat-first UX:** Users run `npx forge-sdlc init` once in the terminal; all subsequent workflows are triggered via slash-skills (`/forge-wiki-init`, `/forge-change`, `/forge-ra`, `/forge-approve`, `/forge-sd`, `/forge-execute`, `/forge-wiki-update`, `/forge-status`, `/forge-verify`).
- **Multi-profile:** A project can activate multiple stack profiles simultaneously (e.g., `["python", "vite"]`, `["java"]`).

## 2. Verified 3-Tool Adapter Matrix

Single canonical source lives in `forge-sdlc` (`skills/`, `agents/`, `templates/`). The CLI generates tool-specific files during `init` / `sync` / `update` and records SHA-256 hashes in `.forge/manifest.json` so updates never overwrite user modifications.

| Target Tool | Skills Output | Agents Output | Always-On Instructions | Enforcement Hooks |
|---|---|---|---|---|
| **Antigravity** | `.agents/skills/<name>/SKILL.md` | Embedded in skills / subagent prompts | `AGENTS.md` (marked block) + `.agents/rules/forge.md` | CLI gate checks + `forge verify` + optional git pre-commit |
| **GitHub Copilot** | `.github/skills/<name>/SKILL.md` | `.github/agents/<role>.agent.md` | `.github/copilot-instructions.md` (marked block) + `AGENTS.md` | CLI gate checks + `forge verify` + optional git pre-commit |
| **Claude Code** | `.claude/skills/<name>/SKILL.md` | `.claude/agents/<role>.md` | `CLAUDE.md` (marked block referencing `AGENTS.md`) | `.claude/settings.json` `PreToolUse` lock-guard (`Write\|Edit`) + CLI + optional git pre-commit |

### Override Resolution Order
1. `.forge/custom/` (project-local overrides, never touched by `forge update`)
2. Active `profiles/` (`python`, `vite`, `java`)
3. Core defaults bundled in `forge-sdlc`

## 3. Repository Layout (`forge-sdlc`)

```text
forge-sdlc/
  src/
    cli/              # Commander CLI entry & subcommands
    core/             # Config, manifest, frontmatter, hashing, registry, state, gates, wiki
    adapters/         # antigravity.ts, copilot.ts, claude.ts
  skills/             # Canonical SKILL.md packs (core, wiki, change, sdlc-ra-sd, sdlc-exec)
  agents/             # Canonical role definitions (analyst, architect, planner, developer, reviewers, ut-engineer)
  templates/          # Markdown + frontmatter templates for artifacts & AGENTS.md
  schemas/            # JSON Schemas for config, registry, state, artifacts, wiki pages
  profiles/           # python/, vite/, java/ (commands, UT templates, review checklists)
  hooks/              # claude-lock-guard.mjs, git-pre-commit.sh, ci-verify.yml
  evals/              # Pressure scenarios & golden fixtures
  tests/              # Vitest unit & integration tests
  docs/specs/         # Design & schema specifications
```

## 4. Skill Packs

To prevent context bloat, skills are organized into packs (all enabled by default or selectable via `--packs`):
- **core:** `forge-using`, `forge-verify`, `forge-status`
- **wiki:** `forge-wiki-init`, `forge-wiki-update`
- **change:** `forge-change`, `forge-approve`
- **sdlc-ra-sd:** `forge-ra`, `forge-sd`
- **sdlc-exec:** `forge-execute` (orchestrates Task DAG, internal TDD dev, 2-stage independent review, bounded rework, Official API-Level UT Spec & Code, evidence package)
