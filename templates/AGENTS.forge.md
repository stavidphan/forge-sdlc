# Forge SDLC Rules

1. **Project Knowledge First:** Always inspect `wiki/current/index.md` before scanning the codebase.
2. **Immutable Approved Artifacts (`wiki/artifacts/`):** NEVER edit, overwrite, or delete any file whose status is `approved` in `.forge/registry.yaml`. To change approved behavior, create a new Change Record (`/forge-change "<title>" --supersedes <ID@vN>`).
3. **Deterministic Gate Enforcement:** Never skip Gate 1 (RA Approved) or Gate 2 (SD Approved). Always execute `forge check gate <stage> --change <CHG-ID>` before advancing; if it exits non-zero, STOP immediately and report the block.
4. **Wiki Write Boundary:** `/forge-wiki-init` and `/forge-wiki-update` may ONLY write inside `wiki/current/`. Never touch `wiki/artifacts/` or `wiki/changes/` during wiki sync.
5. **Evidence Before Claims:** Never declare a task, review, or Official API-Level UT complete without running the verification command and citing its fresh output.
6. **Project Settings:** Active profiles: `{{PROFILES}}` | Artifact language: `{{LANGUAGE}}` | Max rework loops: `{{MAX_REWORK}}`.
