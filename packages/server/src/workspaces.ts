import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ConflictError as GitConflictError,
  GitError,
  KeepError as GitKeepError,
  PathSafetyError,
  createWorktree,
  defaultBranch,
  diffStats,
  diffWorktree,
  draftCommitMessage,
  draftPullRequest,
  dropWorktree,
  keepWorktree,
  listWorkspaceFiles,
  readPlugins,
  readWorkspaceFile,
  refExists,
  resolveRepo,
  validateWorktreeLocation,
  type DiffResult,
  type FileEntry,
  type KeepMode,
  type KeepResult,
} from "@berth/core";
import type { ServerConfig } from "./config.js";
import type { Store } from "./db.js";
import type { EventBus } from "./events.js";
import {
  buildAgentEnv,
  SessionManager,
  type SendMessageOptions,
  type SendMessageResult,
} from "./runner.js";
import type {
  AgentConfigRow,
  MessageRow,
  ProjectRow,
  ReviewNoteRow,
  SessionRow,
  WorkspaceRow,
} from "./types.js";
import { AppError, ConflictError, NotFoundError, asString, firstLine, newId, nowIso, slugify } from "./util.js";

export interface WorkspaceSummary {
  changed: boolean;
  files: number;
  additions: number;
  deletions: number;
}

export interface WorkspaceView extends WorkspaceRow {
  project_name: string;
  summary: WorkspaceSummary | null;
  latest_session_id: string | null;
  latest_session_status: string | null;
  child_count: number;
}

export interface GitHubIntegration {
  pushBranch(repoPath: string, branch: string, token: string): Promise<void>;
  openPullRequest(input: {
    owner: string;
    repo: string;
    head: string;
    base: string;
    title: string;
    body: string;
    token: string;
  }): Promise<{ url: string; number: number }>;
  failingChecks(workspace: WorkspaceRow): Promise<string>;
  pullRequestComments(workspace: WorkspaceRow): Promise<string>;
  getSetting(key: string): string | undefined;
}

export interface CreateWorkspaceInput {
  projectId: string;
  title?: string;
  task?: string;
  agentConfigId?: string;
  baseBranch?: string;
  initialMessage?: string;
  parentId?: string;
  source?: string;
  sourceRef?: string;
  start?: boolean;
}

export interface WorkspaceDetail {
  workspace: WorkspaceView;
  project: ProjectRow;
  sessions: SessionRow[];
}

export function formatReviewFeedback(notes: ReviewNoteRow[], files: DiffResult["files"]): string {
  const lines: string[] = ["Review notes on your changes. Address each note and keep the rest of the work intact.", ""];
  notes.forEach((note, index) => {
    const file = files.find((entry) => entry.path === note.file_path);
    let snippet = "";
    if (file) {
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (note.side === "new" && line.newLine === note.line) snippet = line.content;
          if (note.side === "old" && line.oldLine === note.line) snippet = line.content;
        }
      }
    }
    lines.push(`${index + 1}. ${note.file_path}:${note.line} (${note.side} line)`);
    if (snippet.trim()) lines.push(`   > ${snippet.trim().slice(0, 240)}`);
    lines.push(`   Note: ${note.body.trim()}`);
    lines.push("");
  });
  return lines.join("\n").trim();
}

/** Quote a path for the shell used by buildShellInvocation. */
function quotePath(value: string): string {
  if (process.platform === "win32") return `'${value.replace(/'/g, "''")}'`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class WorkspaceService {
  private readonly busyWorkspaces = new Set<string>();
  readonly sessions: SessionManager;

  /** True while any keep or drop operation is in progress. */
  hasActiveOperation(): boolean {
    return this.busyWorkspaces.size > 0;
  }
  integrations: GitHubIntegration | null = null;

  constructor(
    private readonly store: Store,
    private readonly bus: EventBus,
    private readonly config: ServerConfig,
  ) {
    this.sessions = new SessionManager({ store, bus, config, resolveAgent: (id) => this.findAgent(id) });
    this.seedAgents();
  }

  // Agents -------------------------------------------------------------------
  private seedAgents(): void {
    const fakeCommand = `${quotePath(process.execPath)} ${quotePath(this.config.fakeAgentPath)} {prompt}`;
    const seeds: AgentConfigRow[] = [
      {
        id: "fake-agent",
        name: "Fake agent (demo)",
        command: fakeCommand,
        description: "Local script for demos and tests. No model, no network.",
        builtin: 1,
        created_at: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "claude-code",
        name: "Claude Code",
        command: "claude -p {prompt} --permission-mode acceptEdits",
        description: "Uses your installed Claude Code CLI and its login.",
        builtin: 1,
        created_at: "2026-01-01T00:00:01.000Z",
      },
      {
        id: "codex",
        name: "Codex",
        command: "codex exec {prompt}",
        description: "Uses your installed Codex CLI and its login.",
        builtin: 1,
        created_at: "2026-01-01T00:00:02.000Z",
      },
    ];
    for (const seed of seeds) {
      if (!this.store.getAgent(seed.id)) this.store.createAgent(seed);
    }
  }

  /** Agent commands contributed by installed agent plugins. */
  private pluginAgents(): AgentConfigRow[] {
    const loaded = readPlugins(this.config.pluginsDir);
    return loaded.plugins
      .filter((plugin) => plugin.type === "agent" && plugin.agent)
      .map((plugin, index) => ({
        id: `plugin:${plugin.id}`,
        name: plugin.agent!.name,
        command: plugin.agent!.command,
        description: plugin.description || `From the ${plugin.name} plugin`,
        builtin: 1,
        created_at: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
      }));
  }

  listAgents(): AgentConfigRow[] {
    return [...this.store.listAgents(), ...this.pluginAgents()];
  }

  private findAgent(id: string): AgentConfigRow | undefined {
    if (id.startsWith("plugin:")) return this.pluginAgents().find((agent) => agent.id === id);
    return this.store.getAgent(id);
  }

  getAgent(id: string): AgentConfigRow {
    const agent = this.findAgent(id);
    if (!agent) throw new NotFoundError("Agent not found");
    return agent;
  }

  private validateAgentCommand(command: string): void {
    if (!command.includes("{prompt}")) throw new AppError(400, "Command must contain the {prompt} placeholder");
    if (command.length > 2000) throw new AppError(400, "Command is too long");
  }

  createAgent(input: { name: string; command: string; description?: string }): AgentConfigRow {
    const name = asString(input.name, "name", { required: true, max: 60 })!.trim();
    const command = asString(input.command, "command", { required: true, max: 2000 })!.trim();
    const description = (asString(input.description, "description", { max: 240 }) ?? "").trim();
    this.validateAgentCommand(command);
    const agent: AgentConfigRow = {
      id: `agent_${crypto.randomBytes(5).toString("hex")}`,
      name,
      command,
      description,
      builtin: 0,
      created_at: nowIso(),
    };
    return this.store.createAgent(agent);
  }

  updateAgent(id: string, input: { name?: string; command?: string; description?: string }): AgentConfigRow {
    if (id.startsWith("plugin:")) throw new AppError(400, "Plugin agents are managed by their plugin folder");
    const existing = this.getAgent(id);
    const patch: Partial<Pick<AgentConfigRow, "name" | "command" | "description">> = {};
    if (input.name !== undefined) patch.name = asString(input.name, "name", { required: true, max: 60 })!.trim();
    if (input.command !== undefined) {
      patch.command = asString(input.command, "command", { required: true, max: 2000 })!.trim();
      this.validateAgentCommand(patch.command);
    }
    if (input.description !== undefined) patch.description = (asString(input.description, "description", { max: 240 }) ?? "").trim();
    const updated = this.store.updateAgent(existing.id, patch);
    if (!updated) throw new NotFoundError("Agent not found");
    return updated;
  }

  deleteAgent(id: string): void {
    if (id.startsWith("plugin:")) throw new AppError(400, "Plugin agents are managed by their plugin folder");
    const existing = this.getAgent(id);
    if (existing.builtin === 1) throw new AppError(400, "Built-in agents cannot be deleted");
    const usage = this.store.agentUsage(id);
    const used = [
      usage.workspaces ? `${usage.workspaces} workspace(s)` : "",
      usage.sessions ? `${usage.sessions} session(s)` : "",
      usage.bots ? `${usage.bots} bot(s)` : "",
      usage.orchestrations ? `${usage.orchestrations} orchestration(s)` : "",
    ].filter(Boolean);
    if (used.length > 0) {
      throw new AppError(409, `Agent is still referenced by ${used.join(", ")}. Switch those to another agent before deleting it.`);
    }
    this.store.deleteAgent(id);
  }

  // Projects -----------------------------------------------------------------
  listProjects(): ProjectRow[] {
    return this.store.listProjects();
  }

  getProject(id: string): ProjectRow {
    const project = this.store.getProject(id);
    if (!project) throw new NotFoundError("Project not found");
    return project;
  }

  async createProject(input: { path: string; name?: string }): Promise<ProjectRow> {
    const rawPath = asString(input.path, "path", { required: true, max: 2000 })!.trim();
    let repoPath: string;
    try {
      repoPath = await resolveRepo(rawPath);
    } catch (error) {
      throw new AppError(400, `Not a git repository: ${errorMessage(error)}`);
    }
    const existing = this.store.getProjectByPath(repoPath);
    if (existing) return existing;
    let branch: string;
    try {
      branch = await defaultBranch(repoPath);
    } catch (error) {
      throw new AppError(400, `Repository has no usable commit on a branch: ${errorMessage(error)}`);
    }
    if (!(await refExists(repoPath, `refs/heads/${branch}`))) {
      throw new AppError(400, "Repository has no usable commit on a branch: make an initial commit first.");
    }
    const project: ProjectRow = {
      id: newId("proj", 6),
      name: (asString(input.name, "name", { max: 80 }) ?? path.basename(repoPath)).trim() || path.basename(repoPath),
      repo_path: repoPath,
      default_branch: branch,
      created_at: nowIso(),
    };
    return this.store.createProject(project);
  }

  deleteProject(id: string): void {
    this.getProject(id);
    const projectWorkspaces = this.store.listWorkspaces().filter((workspace) => workspace.project_id === id);
    if (projectWorkspaces.some((workspace) => workspace.state !== "kept" && workspace.state !== "dropped")) {
      throw new ConflictError("Project still has active workspaces. Keep or drop them before removing the project.");
    }
    // Closed workspaces, their history, bots, automations and orchestrations
    // belong to the project. Removing the project removes all of them so no
    // row points at a missing project or an orphaned bot.
    const db = this.store.db;
    const botIds = (db.prepare("SELECT id FROM bots WHERE project_id = ?").all(id) as { id: string }[]).map((bot) => bot.id);
    db.exec("BEGIN");
    try {
      for (const botId of botIds) {
        const automations = db.prepare("SELECT id FROM automations WHERE bot_id = ?").all(botId) as { id: string }[];
        for (const automation of automations) {
          db.prepare("DELETE FROM automation_runs WHERE automation_id = ?").run(automation.id);
        }
        db.prepare("DELETE FROM automations WHERE bot_id = ?").run(botId);
        db.prepare("DELETE FROM bot_runs WHERE bot_id = ?").run(botId);
        db.prepare("DELETE FROM bots WHERE id = ?").run(botId);
      }
      const orchestrations = db.prepare("SELECT id FROM orchestrations WHERE project_id = ?").all(id) as { id: string }[];
      for (const orchestration of orchestrations) {
        db.prepare("DELETE FROM orchestration_workers WHERE orchestration_id = ?").run(orchestration.id);
        db.prepare("DELETE FROM orchestrations WHERE id = ?").run(orchestration.id);
      }
      for (const workspace of projectWorkspaces) {
        for (const table of ["session_chunks", "messages", "sessions", "review_notes", "usage_snapshots"]) {
          db.prepare(`DELETE FROM ${table} WHERE workspace_id = ?`).run(workspace.id);
        }
        db.prepare("DELETE FROM workspaces WHERE id = ?").run(workspace.id);
        fs.rmSync(path.join(this.config.attachmentsDir, workspace.id), { recursive: true, force: true });
      }
      db.prepare("DELETE FROM projects WHERE id = ?").run(id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    for (const botId of botIds) {
      fs.rmSync(path.join(this.config.botsDir, botId), { recursive: true, force: true });
    }
  }

  // Workspaces ---------------------------------------------------------------
  private async summaryFor(workspace: WorkspaceRow): Promise<WorkspaceSummary | null> {
    if (workspace.state === "kept" || workspace.state === "dropped") return null;
    try {
      const expected = validateWorktreeLocation({
        worktreesRoot: this.config.worktreesRoot,
        id: workspace.id,
        recordedPath: workspace.path,
      });
      if (!fs.existsSync(expected)) return null;
      const diff = await diffWorktree(expected, workspace.base_commit);
      const stats = diffStats(diff.files);
      return { changed: diff.files.length > 0 || diff.untracked.length > 0, files: stats.files, additions: stats.additions, deletions: stats.deletions };
    } catch {
      return null;
    }
  }

  async view(workspace: WorkspaceRow): Promise<WorkspaceView> {
    const project = this.store.getProject(workspace.project_id);
    const sessions = this.store.listSessions(workspace.id);
    const latest = sessions[sessions.length - 1];
    const summary = await this.summaryFor(workspace);
    const children = this.store.listChildWorkspaces(workspace.id);
    return {
      ...workspace,
      project_name: project?.name ?? "unknown project",
      summary,
      latest_session_id: latest?.id ?? null,
      latest_session_status: latest?.status ?? null,
      child_count: children.length,
    };
  }

  async listWorkspaces(): Promise<WorkspaceView[]> {
    const rows = this.store.listWorkspaces();
    return Promise.all(rows.map((workspace) => this.view(workspace)));
  }

  getWorkspaceRow(id: string): WorkspaceRow {
    const workspace = this.store.getWorkspace(id);
    if (!workspace) throw new NotFoundError("Workspace not found");
    return workspace;
  }

  async detail(id: string): Promise<WorkspaceDetail> {
    const workspace = this.getWorkspaceRow(id);
    const project = this.getProject(workspace.project_id);
    return { workspace: await this.view(workspace), project, sessions: this.store.listSessions(id) };
  }

  private async generateWorkspaceId(title: string): Promise<string> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = `${slugify(title)}-${crypto.randomBytes(3).toString("hex")}`;
      if (!this.store.getWorkspace(id)) return id;
    }
    throw new AppError(500, "Could not allocate a workspace id");
  }

  async createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceView> {
    if (input.projectId === undefined || input.projectId === null || input.projectId === "") throw new NotFoundError("Project not found");
    if (typeof input.projectId !== "string" || !input.projectId.trim()) throw new AppError(400, "projectId must be a string");
    const project = this.getProject(input.projectId);
    const task = (asString(input.task, "task", { max: 8000 }) ?? "").trim();
    const title = (asString(input.title, "title", { max: 120 }) ?? firstLine(task, 80) ?? "").trim() || "Untitled workspace";
    if (input.agentConfigId !== undefined && typeof input.agentConfigId !== "string") throw new AppError(400, "agentConfigId must be a string");
    const agentConfigId = (input.agentConfigId ?? "fake-agent").trim() || "fake-agent";
    this.getAgent(agentConfigId);
    if (input.parentId !== undefined && typeof input.parentId !== "string") throw new AppError(400, "parentId must be a string");
    if (input.parentId) this.getWorkspaceRow(input.parentId);
    if (input.baseBranch !== undefined && typeof input.baseBranch !== "string") throw new AppError(400, "baseBranch must be a string");
    const baseBranch = (input.baseBranch ?? project.default_branch).trim();
    if (!baseBranch) throw new AppError(400, "baseBranch is required");
    if (input.source !== undefined && input.source !== null && typeof input.source !== "string") throw new AppError(400, "source must be a string");
    if (input.sourceRef !== undefined && input.sourceRef !== null && typeof input.sourceRef !== "string") throw new AppError(400, "sourceRef must be a string");
    if (input.initialMessage !== undefined && typeof input.initialMessage !== "string") throw new AppError(400, "initialMessage must be a string");
    const initial = (input.initialMessage ?? (input.start ? task : "")).trim();
    if (initial.length > 100_000) throw new AppError(400, "content is longer than 100000 characters");
    if (!(await refExists(project.repo_path, `refs/heads/${baseBranch}`))) {
      throw new AppError(400, `Base branch not found: ${baseBranch}`);
    }
    const id = await this.generateWorkspaceId(title);
    let created;
    try {
      created = await createWorktree({ repo: project.repo_path, worktreesRoot: this.config.worktreesRoot, id, baseBranch });
    } catch (error) {
      if (error instanceof GitError || error instanceof GitKeepError || error instanceof PathSafetyError) {
        throw new AppError(409, errorMessage(error));
      }
      throw error;
    }
    const now = nowIso();
    const workspace: WorkspaceRow = {
      id,
      project_id: project.id,
      title,
      task: task || title,
      agent_config_id: agentConfigId,
      branch: created.branch,
      base_branch: created.baseBranch,
      base_commit: created.baseCommit,
      path: created.path,
      state: "idle",
      needs_reason: null,
      parent_id: input.parentId ?? null,
      machine: "local",
      source: input.source ?? null,
      source_ref: input.sourceRef ?? null,
      pr_url: null,
      pr_number: null,
      head_sha: created.baseCommit,
      created_at: now,
      updated_at: now,
    };
    try {
      this.store.createWorkspace(workspace);
      this.bus.emit({ type: "workspace", workspace });
      if (initial) {
        this.sendMessage(id, { content: initial, newSession: true, agentConfigId });
      }
    } catch (error) {
      // Do not leave a worktree or row behind when the first message or row insert fails.
      try {
        this.store.db.prepare("DELETE FROM workspaces WHERE id = ?").run(id);
      } catch {
        // Ignore cleanup failures.
      }
      try {
        await dropWorktree({ repo: project.repo_path, worktreesRoot: this.config.worktreesRoot, id, recordedPath: created.path, branch: created.branch, deleteBranch: true });
      } catch {
        // Doctor cleanup can remove a leftover worktree later.
      }
      throw error;
    }
    return this.view(this.getWorkspaceRow(id));
  }

  sendMessage(workspaceId: string, input: SendMessageOptions & { attachments?: string[] }): SendMessageResult {
    const workspace = this.getWorkspaceRow(workspaceId);
    const content = (asString(input.content, "content", { required: false, max: 100_000 }) ?? "").trim();
    const attachments = Array.isArray(input.attachments)
      ? input.attachments
          .filter((value): value is string => typeof value === "string" && value.trim() !== "")
          .map((value) => value.replace(/[\r\n]/g, "").trim().slice(0, 500))
          .slice(0, 20)
      : [];
    if (content === "") throw new AppError(400, "Message is empty");
    const withAttachments = attachments.length > 0 ? `${content}\n\nAttached files:\n${attachments.map((value) => `- ${value}`).join("\n")}` : content;
    return this.sessions.sendMessage(workspace, {
      sessionId: input.sessionId,
      agentConfigId: input.agentConfigId,
      newSession: input.newSession,
      sessionTitle: input.sessionTitle,
      kind: input.kind,
      content: withAttachments,
    });
  }

  async stopWorkspace(id: string): Promise<WorkspaceView> {
    const workspace = this.getWorkspaceRow(id);
    const count = await this.sessions.stopWorkspaceSessions(id, "stop");
    if (count > 0 && workspace.state !== "kept" && workspace.state !== "dropped") {
      const updated = this.store.updateWorkspace(id, { state: "needs_input", needs_reason: "Stopped by you.", updated_at: nowIso() });
      if (updated) this.bus.emit({ type: "workspace", workspace: updated });
    }
    return this.view(this.getWorkspaceRow(id));
  }

  private markInterruptedAfterFailedAction(workspaceId: string, reason: string): void {
    const current = this.store.getWorkspace(workspaceId);
    if (!current || current.state === "kept" || current.state === "dropped") return;
    const updated = this.store.updateWorkspace(workspaceId, { state: "needs_input", needs_reason: reason, updated_at: nowIso() });
    if (updated) this.bus.emit({ type: "workspace", workspace: updated });
  }

  async keepWorkspace(id: string, mode: KeepMode = "merge", commitMessage?: string): Promise<{ workspace: WorkspaceView; result: KeepResult }> {
    const workspace = this.getWorkspaceRow(id);
    if (commitMessage !== undefined && typeof commitMessage !== "string") throw new AppError(400, "commitMessage must be a string");
    if (workspace.state === "kept") throw new ConflictError("Workspace is already kept");
    if (workspace.state === "dropped") throw new ConflictError("Workspace was dropped");
    if (this.busyWorkspaces.has(id)) throw new ConflictError("Another operation is already in progress for this workspace");
    this.busyWorkspaces.add(id);
    const project = this.getProject(workspace.project_id);
    try {
      await this.sessions.stopWorkspaceSessions(id, "keep");
      const result = await keepWorktree({
        repo: project.repo_path,
        worktreesRoot: this.config.worktreesRoot,
        id: workspace.id,
        recordedPath: workspace.path,
        baseBranch: workspace.base_branch,
        branch: workspace.branch,
        mode,
        commitMessage: commitMessage?.trim() || undefined,
        title: workspace.title,
      });
      fs.rmSync(path.join(this.config.attachmentsDir, workspace.id), { recursive: true, force: true });
      const updated = this.store.updateWorkspace(id, {
        state: "kept",
        needs_reason: null,
        head_sha: result.sha,
        updated_at: nowIso(),
      });
      if (!updated) throw new NotFoundError("Workspace not found");
      this.bus.emit({ type: "workspace", workspace: updated });
      return { workspace: await this.view(updated), result };
    } catch (error) {
      const message = error instanceof GitConflictError || error instanceof GitKeepError || error instanceof PathSafetyError || error instanceof GitError
        ? error.message
        : errorMessage(error);
      this.markInterruptedAfterFailedAction(id, message);
      if (error instanceof GitConflictError) throw new AppError(409, message, { files: error.files, kind: "merge_conflict" });
      if (error instanceof GitKeepError || error instanceof PathSafetyError || error instanceof GitError) throw new AppError(409, message);
      throw error;
    } finally {
      this.busyWorkspaces.delete(id);
    }
  }

  async dropWorkspace(id: string): Promise<WorkspaceView> {
    const workspace = this.getWorkspaceRow(id);
    if (workspace.state === "dropped") return this.view(workspace);
    if (workspace.state === "kept") throw new ConflictError("Workspace was kept; its worktree is already removed.");
    if (this.busyWorkspaces.has(id)) throw new ConflictError("Another operation is already in progress for this workspace");
    this.busyWorkspaces.add(id);
    const project = this.getProject(workspace.project_id);
    try {
      await this.sessions.stopWorkspaceSessions(id, "drop");
      await dropWorktree({
        repo: project.repo_path,
        worktreesRoot: this.config.worktreesRoot,
        id: workspace.id,
        recordedPath: workspace.path,
        branch: workspace.branch,
        deleteBranch: true,
      });
    } catch (error) {
      const message = error instanceof GitKeepError || error instanceof PathSafetyError || error instanceof GitError ? error.message : errorMessage(error);
      this.markInterruptedAfterFailedAction(id, message);
      if (error instanceof GitKeepError || error instanceof PathSafetyError || error instanceof GitError) throw new AppError(409, message);
      throw error;
    } finally {
      this.busyWorkspaces.delete(id);
    }
    fs.rmSync(path.join(this.config.attachmentsDir, workspace.id), { recursive: true, force: true });
    const updated = this.store.updateWorkspace(id, { state: "dropped", needs_reason: null, updated_at: nowIso() });
    if (!updated) throw new NotFoundError("Workspace not found");
    this.bus.emit({ type: "workspace", workspace: updated });
    return this.view(updated);
  }

  private worktreeFor(workspace: WorkspaceRow): string {
    if (workspace.state === "kept" || workspace.state === "dropped") {
      throw new AppError(409, `Workspace is ${workspace.state}; its worktree is no longer available.`);
    }
    let expected: string;
    try {
      expected = validateWorktreeLocation({
        worktreesRoot: this.config.worktreesRoot,
        id: workspace.id,
        recordedPath: workspace.path,
      });
    } catch (error) {
      throw new AppError(409, errorMessage(error));
    }
    if (!fs.existsSync(expected)) throw new AppError(409, "Worktree folder is missing. Run `berth doctor` or drop the workspace.");
    return expected;
  }

  async diff(id: string): Promise<DiffResult> {
    const workspace = this.getWorkspaceRow(id);
    const worktree = this.worktreeFor(workspace);
    try {
      return await diffWorktree(worktree, workspace.base_commit);
    } catch (error) {
      throw new AppError(409, errorMessage(error));
    }
  }

  files(id: string): FileEntry[] {
    const workspace = this.getWorkspaceRow(id);
    return listWorkspaceFiles(this.worktreeFor(workspace));
  }

  readFile(id: string, relativePath: string): { path: string; data: Buffer; mime: string; size: number } {
    const workspace = this.getWorkspaceRow(id);
    const worktree = this.worktreeFor(workspace);
    try {
      return readWorkspaceFile(worktree, relativePath);
    } catch (error) {
      if (error instanceof PathSafetyError) throw new AppError(400, errorMessage(error));
      throw error;
    }
  }

  saveAttachment(id: string, input: { name: string; dataBase64: string }): { path: string; name: string; size: number } {
    const workspace = this.getWorkspaceRow(id);
    if (workspace.state === "kept" || workspace.state === "dropped") throw new AppError(409, "Workspace is closed");
    const rawName = typeof input.name === "string" ? input.name : "file";
    const safeName = path.basename(rawName).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 80) || "file";
    if (typeof input.dataBase64 !== "string") throw new AppError(400, "dataBase64 is required");
    const data = Buffer.from(input.dataBase64, "base64");
    if (data.length === 0) throw new AppError(400, "Attachment is empty");
    if (data.length > 10 * 1024 * 1024) throw new AppError(413, "Attachment is larger than 10 MB");
    const directory = path.join(this.config.attachmentsDir, workspace.id);
    fs.mkdirSync(directory, { recursive: true });
    const target = path.join(directory, `${Date.now()}-${crypto.randomBytes(3).toString("hex")}-${safeName}`);
    fs.writeFileSync(target, data, { mode: 0o600 });
    return { path: target, name: safeName, size: data.length };
  }

  // Messages and sessions ----------------------------------------------------
  sessionDetail(sessionId: string): { session: SessionRow; messages: MessageRow[]; output: string; running: boolean } {
    const session = this.store.getSession(sessionId);
    if (!session) throw new NotFoundError("Session not found");
    return {
      session,
      messages: this.store.listMessages(sessionId),
      output: this.store.listChunks(sessionId, 512 * 1024).join(""),
      running: this.sessions.isRunning(sessionId),
    };
  }

  sessionOutput(sessionId: string): string {
    return this.store.listChunks(sessionId, 512 * 1024).join("");
  }

  // Review notes -------------------------------------------------------------
  listNotes(workspaceId: string): ReviewNoteRow[] {
    this.getWorkspaceRow(workspaceId);
    return this.store.listNotes(workspaceId);
  }

  async addNote(
    workspaceId: string,
    input: { filePath: string; side?: string; line: number; body: string },
  ): Promise<ReviewNoteRow> {
    this.getWorkspaceRow(workspaceId);
    const filePath = asString(input.filePath, "filePath", { required: true, max: 1000 })!.trim();
    const side = input.side === "old" ? "old" : input.side === "new" || input.side === undefined ? "new" : null;
    if (!side) throw new AppError(400, "side must be old or new");
    const line = Number(input.line);
    if (!Number.isInteger(line) || line < 1) throw new AppError(400, "line must be a positive integer");
    const body = asString(input.body, "body", { required: true, max: 4000 })!.trim();
    if (body === "") throw new AppError(400, "Note body is empty");
    const diff = await this.diff(workspaceId);
    const file = diff.files.find((entry) => entry.path === filePath);
    if (!file) throw new AppError(400, "File is not part of the current diff");
    const inDiff = file.hunks.some((hunk) =>
      hunk.lines.some((entry) => (side === "new" ? entry.newLine === line : entry.oldLine === line)),
    );
    if (!inDiff) throw new AppError(400, `Line ${line} (${side}) is not part of the current diff`);
    const note: ReviewNoteRow = {
      id: newId("note", 6),
      workspace_id: workspaceId,
      file_path: filePath,
      side,
      line,
      body,
      status: "open",
      created_at: nowIso(),
      sent_at: null,
    };
    return this.store.createNote(note);
  }

  private noteForWorkspace(noteId: string, workspaceId?: string): ReviewNoteRow {
    const note = this.store.getNote(noteId);
    if (!note || (workspaceId && note.workspace_id !== workspaceId)) throw new NotFoundError("Note not found");
    return note;
  }

  updateNote(noteId: string, input: { body?: string }, workspaceId?: string): ReviewNoteRow {
    const note = this.noteForWorkspace(noteId, workspaceId);
    if (input.body === undefined) return note;
    const body = asString(input.body, "body", { required: true, max: 4000 })!.trim();
    if (body === "") throw new AppError(400, "Note body is empty");
    const updated = this.store.updateNote(note.id, { body });
    if (!updated) throw new NotFoundError("Note not found");
    return updated;
  }

  deleteNote(noteId: string, workspaceId?: string): void {
    const note = this.noteForWorkspace(noteId, workspaceId);
    this.store.deleteNote(note.id);
  }

  async sendNotes(workspaceId: string): Promise<{ sent: number; sessionId: string; message: MessageRow }> {
    this.getWorkspaceRow(workspaceId);
    const notes = this.store.listNotes(workspaceId).filter((note) => note.status === "open");
    if (notes.length === 0) throw new AppError(400, "There are no open review notes to send");
    const diff = await this.diff(workspaceId);
    const feedback = formatReviewFeedback(notes, diff.files);
    const result = this.sendMessage(workspaceId, { content: feedback });
    const sentAt = nowIso();
    for (const note of notes) this.store.updateNote(note.id, { status: "sent", sent_at: sentAt });
    return { sent: notes.length, sessionId: result.session.id, message: result.message };
  }

  async drafts(workspaceId: string): Promise<{ commitMessage: string; prTitle: string; prBody: string; stats: DiffResult["stats"] }> {
    const workspace = this.getWorkspaceRow(workspaceId);
    const diff = await this.diff(workspaceId);
    const pr = draftPullRequest({
      title: workspace.title,
      task: workspace.task,
      branch: workspace.branch,
      baseBranch: workspace.base_branch,
      files: diff.files,
    });
    return { commitMessage: draftCommitMessage(diff.files, workspace.title), prTitle: pr.title, prBody: pr.body, stats: diff.stats };
  }

  // GitHub feedback and pull requests ---------------------------------------
  private requireIntegrations(): GitHubIntegration {
    if (!this.integrations) throw new AppError(503, "GitHub integration is not available");
    return this.integrations;
  }

  async sendFeedback(workspaceId: string, kind: "checks" | "comments"): Promise<{ sent: true; kind: string; sessionId: string }> {
    const workspace = this.getWorkspaceRow(workspaceId);
    if (!workspace.pr_url) throw new AppError(400, "This workspace is not linked to a pull request yet. Open a PR first.");
    if (workspace.state === "working") throw new AppError(409, "The agent is still running. Wait for it to finish or stop it first.");
    const integrations = this.requireIntegrations();
    const text = kind === "checks" ? await integrations.failingChecks(workspace) : await integrations.pullRequestComments(workspace);
    if (!text.trim()) throw new AppError(400, kind === "checks" ? "No failing checks were found on the pull request." : "No PR comments were found on the pull request.");
    const header = kind === "checks" ? "Failing checks were reported on your pull request. Fix them and keep the rest of the work." : "Review comments were left on your pull request. Address each one and keep the rest of the work.";
    const result = this.sendMessage(workspaceId, { content: `${header}\n\n${text.trim()}` });
    return { sent: true, kind, sessionId: result.session.id };
  }

  async openPullRequest(workspaceId: string, input: { title?: string; body?: string; commitMessage?: string }): Promise<{ url: string; number: number; workspace: WorkspaceView }> {
    const workspace = this.getWorkspaceRow(workspaceId);
    if (workspace.state === "working") throw new AppError(409, "The agent is still running. Stop it or wait until it finishes before opening a PR.");
    if (workspace.state === "kept" || workspace.state === "dropped") throw new AppError(409, "Workspace is closed.");
    const project = this.getProject(workspace.project_id);
    const integrations = this.requireIntegrations();
    const token = integrations.getSetting("github_token");
    if (!token) throw new AppError(400, "Add a GitHub token in Settings before opening a pull request.");
    const worktree = this.worktreeFor(workspace);
    const drafts = await this.drafts(workspaceId);
    const title = (input.title ?? drafts.prTitle).trim().slice(0, 200) || drafts.prTitle;
    const body = (input.body ?? drafts.prBody).trim();
    const commitMessage = (input.commitMessage ?? drafts.commitMessage).trim();
    let result;
    try {
      // Commit local changes before pushing so the PR includes uncommitted agent work.
      const { commitWorktree, remoteUrl, parseGitHubRemote } = await import("@berth/core");
      await commitWorktree(worktree, commitMessage);
      const remote = await remoteUrl(project.repo_path);
      const parsed = remote ? parseGitHubRemote(remote) : null;
      if (!parsed) throw new AppError(400, "The project has no GitHub origin remote.");
      await integrations.pushBranch(project.repo_path, workspace.branch, token);
      result = await integrations.openPullRequest({
        owner: parsed.owner,
        repo: parsed.repo,
        head: workspace.branch,
        base: workspace.base_branch,
        title,
        body,
        token,
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(409, errorMessage(error));
    }
    const updated = this.store.updateWorkspace(workspaceId, {
      pr_url: result.url,
      pr_number: result.number,
      updated_at: nowIso(),
    });
    if (updated) this.bus.emit({ type: "workspace", workspace: updated });
    return { url: result.url, number: result.number, workspace: await this.view(this.getWorkspaceRow(workspaceId)) };
  }
}

export function createWorkspaceService(store: Store, bus: EventBus, config: ServerConfig): WorkspaceService {
  return new WorkspaceService(store, bus, config);
}

export { buildAgentEnv };
