export type WorkspaceState = "idle" | "working" | "needs_input" | "review" | "kept" | "dropped";

export interface Project {
  id: string;
  name: string;
  repo_path: string;
  default_branch: string;
  created_at: string;
}

export interface AgentConfig {
  id: string;
  name: string;
  command: string;
  description: string;
  builtin: number;
  created_at: string;
}

export interface WorkspaceSummary {
  changed: boolean;
  files: number;
  additions: number;
  deletions: number;
}

export interface Workspace {
  id: string;
  project_id: string;
  project_name: string;
  title: string;
  task: string;
  agent_config_id: string;
  branch: string;
  base_branch: string;
  base_commit: string;
  path: string;
  state: WorkspaceState;
  needs_reason: string | null;
  parent_id: string | null;
  machine: string;
  source: string | null;
  source_ref: string | null;
  pr_url: string | null;
  pr_number: number | null;
  head_sha: string | null;
  created_at: string;
  updated_at: string;
  summary: WorkspaceSummary | null;
  latest_session_id: string | null;
  latest_session_status: string | null;
  child_count: number;
}

export interface Session {
  id: string;
  workspace_id: string;
  title: string;
  kind: string;
  agent_config_id: string | null;
  status: "running" | "exited" | "failed" | "interrupted" | "stopped";
  needs_reason: string | null;
  exit_code: number | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
}

export interface Message {
  id: number;
  session_id: string;
  workspace_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  meta: string | null;
  created_at: string;
}

export interface SessionDetail {
  session: Session;
  messages: Message[];
  output: string;
  running: boolean;
}

export interface WorkspaceDetail {
  workspace: Workspace;
  project: Project;
  sessions: Session[];
}

export interface DiffLine {
  type: "context" | "add" | "del";
  content: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed";
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface DiffResult {
  patch: string;
  files: DiffFile[];
  stats: { files: number; additions: number; deletions: number };
  untracked: string[];
}

export interface ReviewNote {
  id: string;
  workspace_id: string;
  file_path: string;
  side: "old" | "new";
  line: number;
  body: string;
  status: "open" | "sent";
  created_at: string;
  sent_at: string | null;
}

export interface FileEntry {
  path: string;
  type: "file" | "dir";
  size: number;
}

export interface ReviewsDrafts {
  commitMessage: string;
  prTitle: string;
  prBody: string;
  stats: { files: number; additions: number; deletions: number };
}

export interface Bot {
  id: string;
  name: string;
  project_id: string;
  agent_config_id: string;
  provider: "slack" | "linear" | "github" | "generic";
  auto_pr: number;
  enabled: number;
  has_webhook_secret: boolean;
  webhook_url: string;
  created_at: string;
}

export interface BotRun {
  id: string;
  bot_id: string;
  workspace_id: string | null;
  trigger: string;
  status: "running" | "completed" | "failed" | "needs_input";
  pr_url: string | null;
  note: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface BotFile {
  name: string;
  content: string;
}

export interface Automation {
  id: string;
  name: string;
  bot_id: string;
  kind: "schedule" | "trigger";
  cron: string | null;
  event: "pr_opened" | "check_failed" | "webhook" | null;
  prompt: string;
  enabled: number;
  has_webhook_secret: boolean;
  last_run_at: string | null;
  created_at: string;
}

export interface OrchestrationWorker {
  id: string;
  orchestration_id: string;
  workspace_id: string | null;
  title: string;
  prompt: string;
  position: number;
  status: "pending" | "running" | "done" | "blocked" | "failed";
  summary: string | null;
  workspace: Workspace | null;
}

export interface Orchestration {
  id: string;
  title: string;
  task: string;
  project_id: string;
  agent_config_id: string;
  coordinator_workspace_id: string | null;
  status: "planning" | "running" | "needs_review" | "failed";
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface OrchestrationDetail {
  orchestration: Orchestration;
  workers: OrchestrationWorker[];
}

export interface UsageRow {
  id: number;
  workspace_id: string;
  session_id: string | null;
  agent: string;
  metric: string;
  used: number;
  limit_value: number | null;
  unit: string;
  resets_at: string | null;
  source: string;
  created_at: string;
}

export interface GitHubIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  author: string;
  updatedAt: string;
  repository?: string;
  projectId?: string;
}

export interface GitHubPull {
  number: number;
  title: string;
  url: string;
  author: string;
  head: string;
  base: string;
  draft: boolean;
  repository?: string;
  projectId?: string;
}

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  url: string;
  state: string;
  updatedAt: string;
}

export interface MachineInfo {
  name: string;
  kind: string;
  hostname?: string;
  target?: string;
  port?: number;
  remotePort?: number;
  configured?: boolean;
}

export interface PluginTheme {
  id: string;
  name: string;
  colors: Record<string, string>;
}

export interface NewWorkspacePrefill {
  title?: string;
  task?: string;
  source?: string;
  sourceRef?: string;
  projectId?: string;
}
