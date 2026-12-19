export type ToolTarget = 'antigravity' | 'copilot' | 'claude';
export type SkillPack = 'core' | 'wiki' | 'change' | 'sdlc-ra-sd' | 'sdlc-exec';
export type ProfileName = 'python' | 'vite' | 'java';

export type ArtifactType = 'prd' | 'req' | 'sd' | 'adr' | 'td';
export type ArtifactStatus = 'draft' | 'in_review' | 'approved' | 'superseded' | 'deprecated';

export type WikiPageType =
  | 'overview'
  | 'architecture'
  | 'module'
  | 'workflow'
  | 'runbook'
  | 'glossary';

export type ChangeFlow = 'full' | 'fast';

export type ChangeStatus =
  | 'CREATED'
  | 'LIGHT_DRAFT'
  | 'LIGHT_APPROVED'
  | 'RA_DRAFT'
  | 'RA_APPROVED'
  | 'SD_DRAFT'
  | 'SD_APPROVED'
  | 'EXECUTING'
  | 'REVIEWING'
  | 'REWORK'
  | 'OFFICIAL_UT'
  | 'PR_READY'
  | 'WIKI_SYNCED'
  | 'DONE'
  | 'ESCALATED';

export interface ForgeConfig {
  version: string;
  tools: ToolTarget[];
  profiles: ProfileName[];
  profile_roots?: Partial<Record<ProfileName, string>>;
  packs: SkillPack[];
  git_track: boolean;
  artifact_language: string;
  artifact_layout: 'by-type' | 'by-domain' | 'by-sprint';
  policy: {
    max_rework: number;
    require_official_ut: boolean;
    wiki_split_threshold_files: number;
  };
}

export interface AcceptanceCriterion {
  id: string;
  statement: string;
}

export interface ArtifactLinks {
  derived_from?: string[];
  implements?: string[];
  verifies?: string[];
}

export interface ArtifactFrontmatter {
  id: string;
  type: ArtifactType;
  title: string;
  version: number;
  status: ArtifactStatus;
  change_id: string;
  owner?: string | null;
  approved_by?: string | null;
  approved_at?: string | null;
  content_hash?: string | null;
  supersedes?: string | null;
  amended_by?: string[];
  links?: ArtifactLinks;
  acceptance_criteria?: AcceptanceCriterion[];
}

export interface RegistryEntry {
  id: string;
  version: number;
  type: ArtifactType;
  path: string;
  status: ArtifactStatus;
  change_id: string;
  content_hash: string;
  approved_by: string;
  approved_at: string;
  supersedes?: string | null;
  links?: ArtifactLinks;
}

export interface Registry {
  version: number;
  artifacts: Record<string, RegistryEntry>;
}

export interface StateHistoryEntry {
  from: ChangeStatus | null;
  to: ChangeStatus;
  at: string;
  by: string;
  note?: string;
}

export interface ChangeState {
  change_id: string;
  slug: string;
  title: string;
  flow?: ChangeFlow;
  change_type?: string;
  status: ChangeStatus;
  created_at: string;
  updated_at: string;
  supersedes: string[];
  branch: string | null;
  rework_count: number;
  max_rework: number;
  artifacts: {
    ra: string[];
    sd: string[];
  };
  baseline_path: string | null;
  history: StateHistoryEntry[];
}

export interface BaselineArtifactRef {
  key: string;
  id: string;
  version: number;
  type: ArtifactType | 'light';
  path: string;
  content_hash: string;
  approved_by: string;
  approved_at: string;
}

export interface ExecutionBaseline {
  change_id: string;
  flow?: ChangeFlow;
  generated_at: string;
  approved_by: string;
  artifacts: BaselineArtifactRef[];
}

export interface WikiPageFrontmatter {
  id: string;
  type: WikiPageType;
  title: string;
  description: string;
  scope?: string | null;
  sources: string[];
  generated: {
    by: string;
    at: string;
    commit?: string | null;
  };
}

export interface ModuleNode {
  id: string;
  name: string;
  scope: string;
  path: string;
  wiki_page: string;
  files: string[];
  children: ModuleNode[];
  depends_on?: string[];
  depended_by?: string[];
  symbols_count?: number;
}

export interface CodeSymbol {
  name: string;
  kind: 'function' | 'class' | 'interface' | 'type' | 'const' | 'enum' | 'record' | 'struct' | 'trait' | 'route';
  line: number;
  exported: boolean;
}

export interface CodeFileNode {
  path: string;
  language: 'ts' | 'js' | 'vue' | 'py' | 'java' | 'kt' | 'go' | 'rs' | 'other';
  imports: string[];
  resolved_imports: string[];
  symbols: CodeSymbol[];
  lines: number;
}

export interface ConfigArtifactNode {
  path: string;
  kind: 'package' | 'python' | 'java' | 'docker' | 'ci' | 'vite' | 'config';
}

export interface ModuleDependencyEdge {
  from: string;
  to: string;
  count: number;
}

export interface CodeGraph {
  generated_at: string;
  commit: string | null;
  files: CodeFileNode[];
  artifacts: ConfigArtifactNode[];
  module_edges: ModuleDependencyEdge[];
  cycles: string[][];
}

export interface ModuleTree {
  generated_at: string;
  commit: string | null;
  profiles: ProfileName[];
  modules: ModuleNode[];
  cycles?: string[][];
  generation_waves?: string[][];
  artifacts?: ConfigArtifactNode[];
}

export type ClaimStatus = 'verified' | 'relocated' | 'stale' | 'unstamped';

export interface ClaimEntry {
  statement: string;
  source: string;
  symbol?: string;
  snippet_hash?: string;
}

export interface ClaimDriftEntry {
  page: string;
  sidecar: string;
  statement: string;
  source: string;
  symbol?: string;
  status: ClaimStatus;
  new_source?: string;
  reason?: string;
}

export interface ClaimsSidecar {
  page: string;
  commit: string | null;
  claims: ClaimEntry[];
}

export interface WikiGraphNode {
  id: string;
  path: string;
  type: WikiPageType;
  title: string;
  description: string;
  scope: string | null;
  sources: string[];
  prose_links: string[];
  backlinks: string[];
  code_depends_on: string[];
  code_depended_by: string[];
  governed_by_artifacts: string[];
}

export type WikiGraphEdgeKind = 'prose_link' | 'code_dependency' | 'artifact_governance';

export interface WikiGraphEdge {
  from: string;
  to: string;
  kind: WikiGraphEdgeKind;
  weight?: number;
}

export interface WikiGraph {
  generated_at: string;
  commit: string | null;
  nodes: WikiGraphNode[];
  edges: WikiGraphEdge[];
}

export interface WikiPageJob {
  id: string;
  page: string;
  kind: 'leaf' | 'parent_overview' | 'architecture' | 'synthesis';
  wave: number;
  depends_on: string[];
  files: string[];
  stale_claims: ClaimDriftEntry[];
  status: 'pending' | 'done';
}

export interface WikiRunState {
  version: number;
  mode: 'init' | 'update';
  status: 'in_progress' | 'completed';
  base_commit: string | null;
  since_ref: string | null;
  started_at: string;
  updated_at: string;
  completed_at?: string | null;
  waves: string[][];
  jobs: WikiPageJob[];
}

export interface ManifestEntry {
  path: string;
  sha256: string;
  managed: boolean;
}

export interface ForgeManifest {
  version: string;
  installed_at: string;
  updated_at: string;
  files: Record<string, ManifestEntry>;
}

export interface VerifyIssue {
  key: string;
  path: string;
  reason: string;
}

export interface VerifyResult {
  ok: boolean;
  checked: number;
  issues: VerifyIssue[];
}

export interface GateCheckResult {
  ok: boolean;
  stage: 'sd' | 'exec' | 'wiki';
  change_id: string;
  errors: string[];
}
