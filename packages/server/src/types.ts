import type {
  AutomationEvent,
  AutomationKind,
  BotProvider,
  KeepMode,
  SessionStatus,
  WorkspaceState,
} from "@berth/core";

export interface ProjectRow {
  id: string;
  name: string;
  repo_path: string;
  default_branch: string;
  created_at: string;
}

export interface AgentConfigRow {
  id: string;
  name: string;
  command: string;
  description: string;
  builtin: number;
  created_at: string;
}

export interface WorkspaceRow {
  id: string;
  project_id: string;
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
}

export interface SessionRow {
  id: string;
  workspace_id: string;
  title: string;
  kind: string;
  agent_config_id: string | null;
  status: SessionStatus;
  needs_reason: string | null;
  exit_code: number | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
}

export interface MessageRow {
  id: number;
  session_id: string;
  workspace_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  meta: string | null;
  created_at: string;
}

export interface ReviewNoteRow {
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

export interface BotRow {
  id: string;
  name: string;
  project_id: string;
  agent_config_id: string;
  provider: BotProvider;
  webhook_secret: string | null;
  auto_pr: number;
  enabled: number;
  created_at: string;
}

export interface BotRunRow {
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

export interface AutomationRow {
  id: string;
  name: string;
  bot_id: string;
  kind: AutomationKind;
  cron: string | null;
  event: AutomationEvent | null;
  prompt: string;
  enabled: number;
  webhook_secret: string | null;
  last_run_at: string | null;
  last_minute_key: string | null;
  created_at: string;
}

export interface AutomationRunRow {
  id: string;
  automation_id: string;
  workspace_id: string | null;
  status: string;
  error: string | null;
  created_at: string;
}

export interface OrchestrationRow {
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

export interface OrchestrationWorkerRow {
  id: string;
  orchestration_id: string;
  workspace_id: string | null;
  title: string;
  prompt: string;
  position: number;
  status: "pending" | "running" | "done" | "blocked" | "failed";
  summary: string | null;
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

export type { KeepMode };
