# Forge Artifact Schema, Hashing & State Machine Specification

**Date:** 2026-12-16
**Version:** 1.0

## 1. Three Document Zones under `wiki/`

| Zone | Path | Mutability | Writer |
|---|---|---|---|
| **Living Wiki** | `wiki/current/` | Continuously updated as code evolves | `forge-wiki-init`, `forge-wiki-update`, `forge wiki index` |
| **Controlled Artifacts** | `wiki/artifacts/` | **Immutable once `approved`** | `forge-ra`, `forge-sd` (drafts only); `forge approve` locks |
| **Change Records** | `wiki/changes/` | Append-only history; `baseline.yaml` locked at Gate 2 | `forge change new`, `forge approve --stage sd` |

## 2. Controlled Artifact Frontmatter Contract

Every controlled artifact (`PRD`, `REQ`, `SD`, `ADR`, `TD`) is a Markdown file with YAML frontmatter:

```yaml
---
id: REQ-001
type: req                  # prd | req | sd | adr | td
title: Export CSV Report Requirements
version: 1
status: draft              # draft | in_review | approved | superseded | deprecated
change_id: CHG-0001
owner: duypt
approved_by: null
approved_at: null
content_hash: null         # sha256 hex of normalized markdown body + semantic frontmatter
supersedes: null           # e.g. REQ-001@v1
amended_by: []
links:
  derived_from: [PRD-001]
  implements: []
  verifies: []
acceptance_criteria:       # Required & non-empty for type: req
  - id: AC-001
    statement: "Given an authenticated user, GET /api/reports/export.csv returns HTTP 200 with valid CSV."
---
```

### Canonical Content Hashing (`sha256`)
To avoid false positives from CRLF/LF differences or lock metadata updates:
1. Extract the Markdown body (everything after the closing `---` of frontmatter).
2. Normalize line endings (`\r\n` → `\n`), strip trailing whitespace per line, trim leading/trailing blank lines.
3. Combine with canonical JSON of immutable semantic frontmatter fields: `{ id, type, title, version, change_id, supersedes, links, acceptance_criteria }`.
4. Compute `sha256` hex digest.

> Changing `status`, `approved_by`, `approved_at`, `content_hash`, or `amended_by` does **not** alter the body hash, allowing `forge approve` to write approval metadata into frontmatter without invalidating its own hash, while **any** edit to the title, links, acceptance criteria, or markdown body immediately breaks verification.

## 3. Registry (`.forge/registry.yaml`)

```yaml
version: 1
artifacts:
  REQ-001@v1:
    id: REQ-001
    version: 1
    type: req
    path: wiki/artifacts/requirements/REQ-001.md
    status: approved
    change_id: CHG-0001
    content_hash: "<sha256>"
    approved_by: "Duy Pham"
    approved_at: "2026-12-16T15:30:00.000Z"
    supersedes: null
    links:
      derived_from: [PRD-001]
```

### Verification Rules (`forge verify`)
For every entry in `registry.yaml` with `status: approved`:
1. File at `path` must exist.
2. Recomputed canonical `sha256` must equal `content_hash` in `registry.yaml` AND in the file's frontmatter.
3. Frontmatter `status` must still be `approved`.
If any check fails → output detailed diff/mismatch list and **exit 1**.

## 4. Change State Machine (`.forge/runs/<CHG-ID>/state.yaml`)

```yaml
change_id: CHG-0001
slug: export-csv-report
title: Export CSV report
status: CREATED
created_at: "2026-12-16T15:00:00.000Z"
updated_at: "2026-12-16T15:00:00.000Z"
supersedes: []
branch: null
rework_count: 0
max_rework: 3
artifacts:
  ra: []        # e.g. ["PRD-001@v1", "REQ-001@v1"]
  sd: []        # e.g. ["SD-001@v1", "ADR-001@v1", "TD-001@v1"]
baseline_path: null
history:
  - from: null
    to: CREATED
    at: "2026-12-16T15:00:00.000Z"
    by: "Duy Pham"
```

### Valid State Transitions
- `CREATED` → `RA_DRAFT`
- `RA_DRAFT` → `RA_APPROVED` (Gate 1: `forge approve --stage ra`)
- `RA_APPROVED` → `SD_DRAFT`
- `SD_DRAFT` → `SD_APPROVED` (Gate 2: `forge approve --stage sd`)
- `SD_APPROVED` → `EXECUTING`
- `EXECUTING` → `REVIEWING`
- `REVIEWING` → `REWORK` (only if `rework_count < max_rework`)
- `REWORK` → `REVIEWING`
- `REWORK` → `ESCALATED`
- `REVIEWING` → `OFFICIAL_UT`
- `OFFICIAL_UT` → `PR_READY`
- `PR_READY` → `WIKI_SYNCED`
- `WIKI_SYNCED` → `DONE`

## 5. Gate Preconditions (`forge check gate <stage> --change <CHG-ID>`)

| Gate | Stage arg | Required Preconditions (any failure → EXIT 1) |
|---|---|---|
| **Gate 1 → SD** | `sd` | Change state ≥ `RA_APPROVED`; at least one `req` artifact in `artifacts.ra` with `status: approved`; `forge verify` passes for all RA artifacts. |
| **Gate 2 → Exec** | `exec` | Change state ≥ `SD_APPROVED`; `wiki/changes/<CHG-ID>/baseline.yaml` exists; all RA & SD artifacts (`sd` + `td`) are `approved`; traceability `TD → SD → REQ` valid; `forge verify` passes for all baseline artifacts. |
| **Wiki Sync** | `wiki` | Change state ≥ `PR_READY`. |

## 6. Wiki Page Frontmatter & Sidecars (`wiki/current/`)

- Frontmatter required fields: `id`, `type` (`overview|architecture|module|workflow|runbook|glossary`), `title`, `description`, `sources` (string array), `generated: { by, at, commit }`.
- `wiki/current/module_tree.json`: `{ generated_at, commit, profiles, modules: [{ id, name, scope, path, wiki_page, files[], children[] }] }`.
- `wiki/current/.claims/<page-id>.claims.json`: `{ page, commit, claims: [{ statement, source: "path/to/file#L1-L20" }] }`.
- Every directory under `wiki/` gets a deterministic `index.md` generated by `forge wiki index` from frontmatter `title` and `description`.
