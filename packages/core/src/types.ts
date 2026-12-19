export type WorkspaceState = "idle" | "working" | "needs_input" | "review" | "kept" | "dropped";

export type SessionStatus = "running" | "exited" | "failed" | "interrupted" | "stopped";

export type KeepMode = "merge" | "branch";

export type BotProvider = "slack" | "linear" | "github" | "generic";

export type AutomationKind = "schedule" | "trigger";

export type AutomationEvent = "pr_opened" | "check_failed" | "webhook";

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

export interface FileEntry {
  path: string;
  type: "file" | "dir";
  size: number;
}

export interface UsageSnapshot {
  agent: string;
  metric: string;
  used: number;
  limit: number | null;
  unit: string;
  resetsAt: string | null;
  source: string;
}

export interface PluginTheme {
  id: string;
  name: string;
  colors: Record<string, string>;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  type: "theme" | "agent" | "integration";
  theme?: PluginTheme;
  agent?: { name: string; command: string };
}

export const WORKSPACE_STATES: WorkspaceState[] = [
  "idle",
  "working",
  "needs_input",
  "review",
  "kept",
  "dropped",
];
