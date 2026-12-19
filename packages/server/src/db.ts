import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { UsageSnapshot } from "@berth/core";
import type {
  AgentConfigRow,
  AutomationRow,
  AutomationRunRow,
  BotRow,
  BotRunRow,
  MessageRow,
  OrchestrationRow,
  OrchestrationWorkerRow,
  ProjectRow,
  ReviewNoteRow,
  SessionRow,
  UsageRow,
  WorkspaceRow,
} from "./types.js";

type Param = string | number | null | Uint8Array | boolean | undefined;

function clean(params: Param[]): (string | number | null | Uint8Array)[] {
  return params.map((value) => {
    if (value === undefined) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    return value;
  });
}

function row<T>(value: unknown): T | undefined {
  return value === undefined || value === null ? undefined : ({ ...(value as object) } as T);
}

const WORKSPACE_FIELDS = new Set([
  "title",
  "task",
  "agent_config_id",
  "branch",
  "base_branch",
  "base_commit",
  "path",
  "state",
  "needs_reason",
  "parent_id",
  "machine",
  "source",
  "source_ref",
  "pr_url",
  "pr_number",
  "head_sha",
  "updated_at",
]);

const SESSION_FIELDS = new Set(["title", "status", "needs_reason", "exit_code", "started_at", "ended_at", "agent_config_id"]);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL UNIQUE,
  default_branch TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_configs (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, command TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', builtin INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, task TEXT NOT NULL DEFAULT '',
  agent_config_id TEXT NOT NULL, branch TEXT NOT NULL, base_branch TEXT NOT NULL, base_commit TEXT NOT NULL,
  path TEXT NOT NULL, state TEXT NOT NULL, needs_reason TEXT, parent_id TEXT, machine TEXT NOT NULL DEFAULT 'local',
  source TEXT, source_ref TEXT, pr_url TEXT, pr_number INTEGER, head_sha TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspaces_project ON workspaces(project_id);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'agent',
  agent_config_id TEXT, status TEXT NOT NULL, needs_reason TEXT, exit_code INTEGER,
  created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  role TEXT NOT NULL, content TEXT NOT NULL, meta TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
CREATE TABLE IF NOT EXISTS session_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  chunk TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_session ON session_chunks(session_id);
CREATE TABLE IF NOT EXISTS review_notes (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, file_path TEXT NOT NULL, side TEXT NOT NULL, line INTEGER NOT NULL,
  body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL, sent_at TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, project_id TEXT NOT NULL, agent_config_id TEXT NOT NULL,
  provider TEXT NOT NULL, webhook_secret TEXT, auto_pr INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_runs (
  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, workspace_id TEXT, trigger TEXT NOT NULL, status TEXT NOT NULL,
  pr_url TEXT, note TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT
);
CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, bot_id TEXT NOT NULL, kind TEXT NOT NULL, cron TEXT, event TEXT,
  prompt TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, webhook_secret TEXT, last_run_at TEXT, last_minute_key TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS automation_runs (
  id TEXT PRIMARY KEY, automation_id TEXT NOT NULL, workspace_id TEXT, status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orchestrations (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, task TEXT NOT NULL, project_id TEXT NOT NULL, agent_config_id TEXT NOT NULL,
  coordinator_workspace_id TEXT, status TEXT NOT NULL, result TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orchestration_workers (
  id TEXT PRIMARY KEY, orchestration_id TEXT NOT NULL, workspace_id TEXT, title TEXT NOT NULL, prompt TEXT NOT NULL,
  position INTEGER NOT NULL, status TEXT NOT NULL, summary TEXT
);
CREATE TABLE IF NOT EXISTS usage_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, session_id TEXT, agent TEXT NOT NULL,
  metric TEXT NOT NULL, used REAL NOT NULL, limit_value REAL, unit TEXT NOT NULL, resets_at TEXT, source TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_workspace ON usage_snapshots(workspace_id);
`;

export class Store {
  readonly db: DatabaseSync;

  constructor(filePath: string) {
    if (filePath !== ":memory:") fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (filePath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // Best effort on filesystems without POSIX permissions.
      }
    }
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  private run(sql: string, ...params: Param[]): { changes: number; lastInsertRowid: number } {
    const result = this.db.prepare(sql).run(...clean(params));
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  private get<T>(sql: string, ...params: Param[]): T | undefined {
    return row<T>(this.db.prepare(sql).get(...clean(params)));
  }

  private all<T>(sql: string, ...params: Param[]): T[] {
    return this.db.prepare(sql).all(...clean(params)).map((entry) => ({ ...(entry as object) }) as T);
  }

  // Projects -----------------------------------------------------------------
  listProjects(): ProjectRow[] {
    return this.all<ProjectRow>("SELECT * FROM projects ORDER BY created_at ASC");
  }

  getProject(id: string): ProjectRow | undefined {
    return this.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", id);
  }

  getProjectByPath(repoPath: string): ProjectRow | undefined {
    return this.get<ProjectRow>("SELECT * FROM projects WHERE repo_path = ?", repoPath);
  }

  createProject(project: ProjectRow): ProjectRow {
    this.run(
      "INSERT INTO projects (id, name, repo_path, default_branch, created_at) VALUES (?, ?, ?, ?, ?)",
      project.id,
      project.name,
      project.repo_path,
      project.default_branch,
      project.created_at,
    );
    return project;
  }

  deleteProject(id: string): void {
    this.run("DELETE FROM projects WHERE id = ?", id);
  }

  // Agent configs ------------------------------------------------------------
  listAgents(): AgentConfigRow[] {
    return this.all<AgentConfigRow>("SELECT * FROM agent_configs ORDER BY builtin DESC, created_at ASC");
  }

  getAgent(id: string): AgentConfigRow | undefined {
    return this.get<AgentConfigRow>("SELECT * FROM agent_configs WHERE id = ?", id);
  }

  createAgent(agent: AgentConfigRow): AgentConfigRow {
    this.run(
      "INSERT INTO agent_configs (id, name, command, description, builtin, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      agent.id,
      agent.name,
      agent.command,
      agent.description,
      agent.builtin,
      agent.created_at,
    );
    return agent;
  }

  updateAgent(id: string, patch: Partial<Pick<AgentConfigRow, "name" | "command" | "description">>): AgentConfigRow | undefined {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    if (entries.length > 0) {
      this.run(
        `UPDATE agent_configs SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
        ...entries.map(([, value]) => value as Param),
        id,
      );
    }
    return this.getAgent(id);
  }

  agentUsage(id: string): { workspaces: number; sessions: number; bots: number; orchestrations: number } {
    const count = (table: string): number => {
      const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE agent_config_id = ?`).get(id) as { n: number } | undefined;
      return Number(row?.n ?? 0);
    };
    return { workspaces: count("workspaces"), sessions: count("sessions"), bots: count("bots"), orchestrations: count("orchestrations") };
  }

  deleteAgent(id: string): void {
    this.run("DELETE FROM agent_configs WHERE id = ? AND builtin = 0", id);
  }

  // Workspaces ---------------------------------------------------------------
  listWorkspaces(): WorkspaceRow[] {
    return this.all<WorkspaceRow>("SELECT * FROM workspaces ORDER BY created_at DESC");
  }

  listChildWorkspaces(parentId: string): WorkspaceRow[] {
    return this.all<WorkspaceRow>("SELECT * FROM workspaces WHERE parent_id = ? ORDER BY created_at ASC", parentId);
  }

  getWorkspace(id: string): WorkspaceRow | undefined {
    return this.get<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id);
  }

  createWorkspace(workspace: WorkspaceRow): WorkspaceRow {
    this.run(
      `INSERT INTO workspaces (id, project_id, title, task, agent_config_id, branch, base_branch, base_commit, path, state,
        needs_reason, parent_id, machine, source, source_ref, pr_url, pr_number, head_sha, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      workspace.id,
      workspace.project_id,
      workspace.title,
      workspace.task,
      workspace.agent_config_id,
      workspace.branch,
      workspace.base_branch,
      workspace.base_commit,
      workspace.path,
      workspace.state,
      workspace.needs_reason,
      workspace.parent_id,
      workspace.machine,
      workspace.source,
      workspace.source_ref,
      workspace.pr_url,
      workspace.pr_number,
      workspace.head_sha,
      workspace.created_at,
      workspace.updated_at,
    );
    return workspace;
  }

  updateWorkspace(id: string, patch: Partial<WorkspaceRow>): WorkspaceRow | undefined {
    const entries = Object.entries(patch).filter(([key, value]) => WORKSPACE_FIELDS.has(key) && value !== undefined);
    if (entries.length > 0) {
      this.run(
        `UPDATE workspaces SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
        ...entries.map(([, value]) => value as Param),
        id,
      );
    }
    return this.getWorkspace(id);
  }

  // Sessions -----------------------------------------------------------------
  listSessions(workspaceId: string): SessionRow[] {
    return this.all<SessionRow>("SELECT * FROM sessions WHERE workspace_id = ? ORDER BY created_at ASC", workspaceId);
  }

  getSession(id: string): SessionRow | undefined {
    return this.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", id);
  }

  createSession(session: SessionRow): SessionRow {
    this.run(
      `INSERT INTO sessions (id, workspace_id, title, kind, agent_config_id, status, needs_reason, exit_code, created_at, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      session.id,
      session.workspace_id,
      session.title,
      session.kind,
      session.agent_config_id,
      session.status,
      session.needs_reason,
      session.exit_code,
      session.created_at,
      session.started_at,
      session.ended_at,
    );
    return session;
  }

  updateSession(id: string, patch: Partial<SessionRow>): SessionRow | undefined {
    const entries = Object.entries(patch).filter(([key, value]) => SESSION_FIELDS.has(key) && value !== undefined);
    if (entries.length > 0) {
      this.run(
        `UPDATE sessions SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
        ...entries.map(([, value]) => value as Param),
        id,
      );
    }
    return this.getSession(id);
  }

  listRunningSessions(): SessionRow[] {
    return this.all<SessionRow>("SELECT * FROM sessions WHERE status = 'running'");
  }

  // Messages -----------------------------------------------------------------
  listMessages(sessionId: string): MessageRow[] {
    return this.all<MessageRow>("SELECT * FROM messages WHERE session_id = ? ORDER BY id ASC", sessionId);
  }

  getMessage(id: number): MessageRow | undefined {
    return this.get<MessageRow>("SELECT * FROM messages WHERE id = ?", id);
  }

  addMessage(sessionId: string, workspaceId: string, role: MessageRow["role"], content: string, meta: string | null = null): MessageRow {
    const createdAt = new Date().toISOString();
    const result = this.run(
      "INSERT INTO messages (session_id, workspace_id, role, content, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      sessionId,
      workspaceId,
      role,
      content,
      meta,
      createdAt,
    );
    return { id: result.lastInsertRowid, session_id: sessionId, workspace_id: workspaceId, role, content, meta, created_at: createdAt };
  }

  updateMessage(id: number, content: string): void {
    this.run("UPDATE messages SET content = ? WHERE id = ?", content, id);
  }

  latestAssistantMessage(workspaceId: string, sessionId?: string): MessageRow | undefined {
    if (sessionId) {
      return this.get<MessageRow>(
        "SELECT * FROM messages WHERE workspace_id = ? AND session_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1",
        workspaceId,
        sessionId,
      );
    }
    return this.get<MessageRow>("SELECT * FROM messages WHERE workspace_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1", workspaceId);
  }

  // Output chunks ------------------------------------------------------------
  addChunk(sessionId: string, workspaceId: string, chunk: string): void {
    this.run(
      "INSERT INTO session_chunks (session_id, workspace_id, chunk, created_at) VALUES (?, ?, ?, ?)",
      sessionId,
      workspaceId,
      chunk,
      new Date().toISOString(),
    );
  }

  listChunks(sessionId: string, maxBytes = 512 * 1024): string[] {
    const rows = this.all<{ chunk: string }>("SELECT chunk FROM session_chunks WHERE session_id = ? ORDER BY id DESC LIMIT 2000", sessionId);
    const selected: string[] = [];
    let size = 0;
    for (const entry of rows) {
      if (selected.length > 0 && size + entry.chunk.length > maxBytes) break;
      selected.push(entry.chunk);
      size += entry.chunk.length;
    }
    return selected.reverse();
  }

  // Review notes -------------------------------------------------------------
  listNotes(workspaceId: string): ReviewNoteRow[] {
    return this.all<ReviewNoteRow>("SELECT * FROM review_notes WHERE workspace_id = ? ORDER BY created_at ASC, line ASC", workspaceId);
  }

  getNote(id: string): ReviewNoteRow | undefined {
    return this.get<ReviewNoteRow>("SELECT * FROM review_notes WHERE id = ?", id);
  }

  createNote(note: ReviewNoteRow): ReviewNoteRow {
    this.run(
      "INSERT INTO review_notes (id, workspace_id, file_path, side, line, body, status, created_at, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      note.id,
      note.workspace_id,
      note.file_path,
      note.side,
      note.line,
      note.body,
      note.status,
      note.created_at,
      note.sent_at,
    );
    return note;
  }

  updateNote(id: string, patch: Partial<Pick<ReviewNoteRow, "body" | "status" | "sent_at">>): ReviewNoteRow | undefined {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    if (entries.length > 0) {
      this.run(
        `UPDATE review_notes SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
        ...entries.map(([, value]) => value as Param),
        id,
      );
    }
    return this.getNote(id);
  }

  deleteNote(id: string): void {
    this.run("DELETE FROM review_notes WHERE id = ?", id);
  }

  // Settings -----------------------------------------------------------------
  getSetting(key: string): string | undefined {
    const result = this.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
    return result?.value;
  }

  setSetting(key: string, value: string): void {
    this.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  deleteSetting(key: string): void {
    this.run("DELETE FROM settings WHERE key = ?", key);
  }

  // Bots ---------------------------------------------------------------------
  listBots(): BotRow[] {
    return this.all<BotRow>("SELECT * FROM bots ORDER BY created_at ASC");
  }

  getBot(id: string): BotRow | undefined {
    return this.get<BotRow>("SELECT * FROM bots WHERE id = ?", id);
  }

  createBot(bot: BotRow): BotRow {
    this.run(
      `INSERT INTO bots (id, name, project_id, agent_config_id, provider, webhook_secret, auto_pr, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      bot.id,
      bot.name,
      bot.project_id,
      bot.agent_config_id,
      bot.provider,
      bot.webhook_secret,
      bot.auto_pr,
      bot.enabled,
      bot.created_at,
    );
    return bot;
  }

  updateBot(id: string, patch: Partial<BotRow>): BotRow | undefined {
    const allowed = new Set(["name", "project_id", "agent_config_id", "provider", "webhook_secret", "auto_pr", "enabled"]);
    const entries = Object.entries(patch).filter(([key, value]) => allowed.has(key) && value !== undefined);
    if (entries.length > 0) {
      this.run(
        `UPDATE bots SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
        ...entries.map(([, value]) => value as Param),
        id,
      );
    }
    return this.getBot(id);
  }

  deleteBot(id: string): void {
    const automationIds = this.all<{ id: string }>("SELECT id FROM automations WHERE bot_id = ?", id);
    this.db.exec("BEGIN");
    try {
      for (const automation of automationIds) {
        this.run("DELETE FROM automation_runs WHERE automation_id = ?", automation.id);
      }
      this.run("DELETE FROM automations WHERE bot_id = ?", id);
      this.run("DELETE FROM bot_runs WHERE bot_id = ?", id);
      this.run("DELETE FROM bots WHERE id = ?", id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createBotRun(run: BotRunRow): BotRunRow {
    this.run(
      `INSERT INTO bot_runs (id, bot_id, workspace_id, trigger, status, pr_url, note, error, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      run.id,
      run.bot_id,
      run.workspace_id,
      run.trigger,
      run.status,
      run.pr_url,
      run.note,
      run.error,
      run.created_at,
      run.finished_at,
    );
    return run;
  }

  updateBotRun(id: string, patch: Partial<BotRunRow>): BotRunRow | undefined {
    const allowed = new Set(["workspace_id", "status", "pr_url", "note", "error", "finished_at"]);
    const entries = Object.entries(patch).filter(([key, value]) => allowed.has(key) && value !== undefined);
    if (entries.length > 0) {
      this.run(
        `UPDATE bot_runs SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
        ...entries.map(([, value]) => value as Param),
        id,
      );
    }
    return this.getBotRun(id);
  }

  getBotRun(id: string): BotRunRow | undefined {
    return this.get<BotRunRow>("SELECT * FROM bot_runs WHERE id = ?", id);
  }

  listBotRuns(botId?: string, limit = 50): BotRunRow[] {
    if (botId) return this.all<BotRunRow>("SELECT * FROM bot_runs WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?", botId, limit);
    return this.all<BotRunRow>("SELECT * FROM bot_runs ORDER BY created_at DESC LIMIT ?", limit);
  }

  // Automations --------------------------------------------------------------
  listAutomations(): AutomationRow[] {
    return this.all<AutomationRow>("SELECT * FROM automations ORDER BY created_at ASC");
  }

  getAutomation(id: string): AutomationRow | undefined {
    return this.get<AutomationRow>("SELECT * FROM automations WHERE id = ?", id);
  }

  createAutomation(automation: AutomationRow): AutomationRow {
    this.run(
      `INSERT INTO automations (id, name, bot_id, kind, cron, event, prompt, enabled, webhook_secret, last_run_at, last_minute_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      automation.id,
      automation.name,
      automation.bot_id,
      automation.kind,
      automation.cron,
      automation.event,
      automation.prompt,
      automation.enabled,
      automation.webhook_secret,
      automation.last_run_at,
      automation.last_minute_key,
      automation.created_at,
    );
    return automation;
  }

  updateAutomation(id: string, patch: Partial<AutomationRow>): AutomationRow | undefined {
    const allowed = new Set(["name", "bot_id", "kind", "cron", "event", "prompt", "enabled", "webhook_secret", "last_run_at", "last_minute_key"]);
    const entries = Object.entries(patch).filter(([key, value]) => allowed.has(key) && value !== undefined);
    if (entries.length > 0) {
      this.run(
        `UPDATE automations SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
        ...entries.map(([, value]) => value as Param),
        id,
      );
    }
    return this.getAutomation(id);
  }

  deleteAutomation(id: string): void {
    this.run("DELETE FROM automation_runs WHERE automation_id = ?", id);
    this.run("DELETE FROM automations WHERE id = ?", id);
  }

  createAutomationRun(run: AutomationRunRow): AutomationRunRow {
    this.run(
      "INSERT INTO automation_runs (id, automation_id, workspace_id, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      run.id,
      run.automation_id,
      run.workspace_id,
      run.status,
      run.error,
      run.created_at,
    );
    return run;
  }

  getAutomationRun(id: string): AutomationRunRow | undefined {
    return this.get<AutomationRunRow>("SELECT * FROM automation_runs WHERE id = ?", id);
  }

  updateAutomationRun(id: string, patch: { status?: string; error?: string | null }): AutomationRunRow | undefined {
    const entries = Object.entries(patch).filter(([key, value]) => (key === "status" || key === "error") && value !== undefined);
    if (entries.length > 0) {
      this.run(
        `UPDATE automation_runs SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
        ...entries.map(([, value]) => value as Param),
        id,
      );
    }
    return this.getAutomationRun(id);
  }

  listRunningAutomationRuns(): AutomationRunRow[] {
    return this.all<AutomationRunRow>("SELECT * FROM automation_runs WHERE status = 'running'");
  }

  listRunningBotRuns(): BotRunRow[] {
    return this.all<BotRunRow>("SELECT * FROM bot_runs WHERE status = 'running'");
  }

  listAutomationRuns(automationId?: string, limit = 50): AutomationRunRow[] {
    if (automationId) {
      return this.all<AutomationRunRow>("SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY created_at DESC LIMIT ?", automationId, limit);
    }
    return this.all<AutomationRunRow>("SELECT * FROM automation_runs ORDER BY created_at DESC LIMIT ?", limit);
  }

  // Orchestrations -----------------------------------------------------------
  listOrchestrations(): OrchestrationRow[] {
    return this.all<OrchestrationRow>("SELECT * FROM orchestrations ORDER BY created_at DESC");
  }

  getOrchestration(id: string): OrchestrationRow | undefined {
    return this.get<OrchestrationRow>("SELECT * FROM orchestrations WHERE id = ?", id);
  }

  createOrchestration(item: OrchestrationRow): OrchestrationRow {
    this.run(
      `INSERT INTO orchestrations (id, title, task, project_id, agent_config_id, coordinator_workspace_id, status, result, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      item.id,
      item.title,
      item.task,
      item.project_id,
      item.agent_config_id,
      item.coordinator_workspace_id,
      item.status,
      item.result,
      item.error,
      item.created_at,
      item.updated_at,
    );
    return item;
  }

  updateOrchestration(id: string, patch: Partial<OrchestrationRow>): OrchestrationRow | undefined {
    const allowed = new Set(["coordinator_workspace_id", "status", "result", "error", "updated_at"]);
    const entries = Object.entries(patch).filter(([key, value]) => allowed.has(key) && value !== undefined);
    if (entries.length > 0) {
      this.run(
        `UPDATE orchestrations SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
        ...entries.map(([, value]) => value as Param),
        id,
      );
    }
    return this.getOrchestration(id);
  }

  listOrchestrationWorkers(orchestrationId: string): OrchestrationWorkerRow[] {
    return this.all<OrchestrationWorkerRow>(
      "SELECT * FROM orchestration_workers WHERE orchestration_id = ? ORDER BY position ASC",
      orchestrationId,
    );
  }

  createOrchestrationWorker(worker: OrchestrationWorkerRow): OrchestrationWorkerRow {
    this.run(
      `INSERT INTO orchestration_workers (id, orchestration_id, workspace_id, title, prompt, position, status, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      worker.id,
      worker.orchestration_id,
      worker.workspace_id,
      worker.title,
      worker.prompt,
      worker.position,
      worker.status,
      worker.summary,
    );
    return worker;
  }

  updateOrchestrationWorker(id: string, patch: Partial<OrchestrationWorkerRow>): OrchestrationWorkerRow | undefined {
    const allowed = new Set(["workspace_id", "status", "summary"]);
    const entries = Object.entries(patch).filter(([key, value]) => allowed.has(key) && value !== undefined);
    if (entries.length > 0) {
      this.run(
        `UPDATE orchestration_workers SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
        ...entries.map(([, value]) => value as Param),
        id,
      );
    }
    return this.get<OrchestrationWorkerRow>("SELECT * FROM orchestration_workers WHERE id = ?", id);
  }

  // Usage --------------------------------------------------------------------
  addUsage(workspaceId: string, sessionId: string | null, snapshot: UsageSnapshot): UsageRow {
    const createdAt = new Date().toISOString();
    const result = this.run(
      `INSERT INTO usage_snapshots (workspace_id, session_id, agent, metric, used, limit_value, unit, resets_at, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      workspaceId,
      sessionId,
      snapshot.agent,
      snapshot.metric,
      snapshot.used,
      snapshot.limit,
      snapshot.unit,
      snapshot.resetsAt,
      snapshot.source,
      createdAt,
    );
    return {
      id: result.lastInsertRowid,
      workspace_id: workspaceId,
      session_id: sessionId,
      agent: snapshot.agent,
      metric: snapshot.metric,
      used: snapshot.used,
      limit_value: snapshot.limit,
      unit: snapshot.unit,
      resets_at: snapshot.resetsAt,
      source: snapshot.source,
      created_at: createdAt,
    };
  }

  /** Latest snapshot for each workspace + agent + metric. */
  listLatestUsage(): UsageRow[] {
    return this.all<UsageRow>(
      `SELECT * FROM usage_snapshots WHERE id IN (
         SELECT MAX(id) FROM usage_snapshots GROUP BY workspace_id, agent, metric
       ) ORDER BY id DESC LIMIT 200`,
    );
  }
}
