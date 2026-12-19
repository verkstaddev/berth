import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  analyzeOutputChunk,
  buildShellInvocation,
  parseUsageLine,
  stripAnsi,
  stripNeedsMarkers,
  worktreeHasChanges,
} from "@berth/core";
import type { ServerConfig } from "./config.js";
import type { Store } from "./db.js";
import type { EventBus } from "./events.js";
import type { AgentConfigRow, MessageRow, SessionRow, WorkspaceRow } from "./types.js";
import { AppError, firstLine, newId, nowIso } from "./util.js";

interface RunningSession {
  session: SessionRow;
  workspaceId: string;
  child: ChildProcessWithoutNullStreams;
  agentName: string;
  assistantMessageId: number | null;
  assistantRaw: string;
  usagePending: string;
  needsKind: "marker" | "question" | "idle" | null;
  idleTimer: NodeJS.Timeout | null;
  killTimer: NodeJS.Timeout | null;
  stopReason: "keep" | "drop" | "stop" | "shutdown" | null;
  finalized: boolean;
  waiters: (() => void)[];
}

export interface SendMessageOptions {
  content: string;
  sessionId?: string;
  agentConfigId?: string;
  newSession?: boolean;
  sessionTitle?: string;
  kind?: string;
}

export interface SendMessageResult {
  session: SessionRow;
  message: MessageRow;
  running: boolean;
}

export interface SessionManagerDeps {
  store: Store;
  bus: EventBus;
  config: ServerConfig;
  /** Resolves built-in, user and plugin agent commands. Defaults to the store only. */
  resolveAgent?: (id: string) => ReturnType<Store["getAgent"]>;
}

const STRIPPED_ENV = ["BERTH_TOKEN", "GITHUB_TOKEN", "LINEAR_TOKEN", "BERTH_INTERNAL_TOKEN", "BERTH_WEBHOOK_SECRET"];

export function buildAgentEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of STRIPPED_ENV) delete env[name];
  return { ...env, ...extra };
}

export class SessionManager {
  private readonly running = new Map<string, RunningSession>();
  private readonly finalizing = new Set<Promise<void>>();
  private readonly deps: SessionManagerDeps;

  constructor(deps: SessionManagerDeps) {
    this.deps = deps;
  }

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  runningCount(): number {
    return this.running.size;
  }

  /** Write terminal/chat input to a live process. Returns false when no process is running. */
  writeInput(sessionId: string, data: string): boolean {
    const run = this.running.get(sessionId);
    if (!run || run.finalized || !run.child.stdin.writable) return false;
    run.child.stdin.write(data);
    return true;
  }

  private hasRunningForWorkspace(workspaceId: string): boolean {
    for (const run of this.running.values()) {
      if (run.workspaceId === workspaceId) return true;
    }
    return false;
  }

  /**
   * On server start, sessions that were running lost their pipes and process
   * handles. Mark them interrupted and ask the human to look.
   */
  reconcileOnStartup(): void {
    const reason = "Server restarted while the agent was running.";
    for (const session of this.deps.store.listRunningSessions()) {
      this.deps.store.updateSession(session.id, {
        status: "interrupted",
        needs_reason: reason,
        ended_at: nowIso(),
      });
      const workspace = this.deps.store.getWorkspace(session.workspace_id);
      if (workspace && (workspace.state === "working" || workspace.state === "needs_input")) {
        if (workspace.state !== "needs_input") {
          this.deps.store.updateWorkspace(workspace.id, { state: "needs_input", needs_reason: reason, updated_at: nowIso() });
        }
      }
    }
  }

  private setWorkspaceState(workspaceId: string, state: WorkspaceRow["state"], reason: string | null): WorkspaceRow | undefined {
    const updated = this.deps.store.updateWorkspace(workspaceId, { state, needs_reason: reason, updated_at: nowIso() });
    if (updated) this.deps.bus.emit({ type: "workspace", workspace: updated });
    return updated;
  }

  private emitSession(session: SessionRow | undefined): void {
    if (session) this.deps.bus.emit({ type: "session", session });
  }

  /**
   * Send a chat message. If the workspace's current session has a live
   * process, the text goes to stdin. Otherwise a new process starts.
   */
  sendMessage(workspace: WorkspaceRow, options: SendMessageOptions): SendMessageResult {
    const { store, bus } = this.deps;
    const content = options.content.trim();
    if (content === "") throw new AppError(400, "Message is empty");
    if (workspace.state === "kept" || workspace.state === "dropped") {
      throw new AppError(409, `Workspace is ${workspace.state}; create a new workspace to run more work.`);
    }

    const sessions = store.listSessions(workspace.id);
    let session: SessionRow | undefined;
    if (options.sessionId) {
      session = sessions.find((entry) => entry.id === options.sessionId);
      if (!session) throw new AppError(404, "Session not found in this workspace");
      if (!options.newSession) {
        // Use the requested session.
      }
    }
    if (options.newSession || !session) {
      const running = sessions.find((entry) => this.running.has(entry.id));
      if (running && !options.newSession) session = running;
      else if (!options.newSession && sessions.length > 0) session = sessions[sessions.length - 1];
    }
    if (!session) {
      const agentConfigId = options.agentConfigId ?? workspace.agent_config_id;
      const createdAt = nowIso();
      session = store.createSession({
        id: newId("sess"),
        workspace_id: workspace.id,
        title: options.sessionTitle ?? firstLine(content, 48),
        kind: options.kind ?? "agent",
        agent_config_id: agentConfigId,
        status: "exited",
        needs_reason: null,
        exit_code: null,
        created_at: createdAt,
        started_at: null,
        ended_at: null,
      });
      this.emitSession(session);
    }

    const agentConfigId = options.agentConfigId ?? session.agent_config_id ?? workspace.agent_config_id;
    const agent = this.deps.resolveAgent ? this.deps.resolveAgent(agentConfigId) : store.getAgent(agentConfigId);
    if (!agent) throw new AppError(400, "No agent command is configured for this session.");

    const message = store.addMessage(session.id, workspace.id, "user", content);
    bus.emit({ type: "message", workspaceId: workspace.id, sessionId: session.id, message });

    const active = this.running.get(session.id);
    if (active) {
      active.needsKind = null;
      active.session.needs_reason = null;
      store.updateSession(session.id, { needs_reason: null });
      if (active.child.stdin.writable) active.child.stdin.write(`${content}\n`);
      // A follow-up is activity too; do not let the previous idle timer mark the workspace as needing input.
      this.armIdleTimer(active);
      const updatedSession = store.getSession(session.id);
      this.emitSession(updatedSession);
      this.setWorkspaceState(workspace.id, "working", null);
      return { session: updatedSession ?? session, message, running: true };
    }

    const started = this.launch(workspace, session, agent, content, options.kind);
    return { session: started.session, message, running: started.running };
  }

  /** Start an agent process for a session. Exposed for orchestrator reuse. */
  launch(workspace: WorkspaceRow, session: SessionRow, agent: AgentConfigRow, prompt: string, _kind?: string): { session: SessionRow; running: boolean } {
    const { store, config } = this.deps;
    let invocation;
    try {
      invocation = buildShellInvocation(agent.command);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const failed = store.updateSession(session.id, { status: "failed", needs_reason: reason, ended_at: nowIso() }) ?? session;
      this.emitSession(failed);
      this.setWorkspaceState(workspace.id, "needs_input", reason);
      return { session: failed, running: false };
    }

    if (!workspace.path || !store.getWorkspace(workspace.id)) throw new AppError(409, "Workspace is missing");

    const assistant = store.addMessage(session.id, workspace.id, "assistant", "", JSON.stringify({ pending: true }));
    const startedAt = nowIso();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(invocation.file, invocation.args, {
        cwd: workspace.path,
        env: buildAgentEnv(process.env, {
          BERTH_PROMPT: prompt,
          BERTH_TASK: prompt,
          BERTH_WORKSPACE_ID: workspace.id,
          BERTH_WORKSPACE: workspace.path,
          BERTH_SESSION_ID: session.id,
          BERTH_HOME: config.home,
          BERTH_AGENT: agent.name,
        }),
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      store.updateMessage(assistant.id, reason);
      const failed = store.updateSession(session.id, { status: "failed", needs_reason: reason, ended_at: nowIso() }) ?? session;
      this.emitSession(failed);
      this.setWorkspaceState(workspace.id, "needs_input", reason);
      return { session: failed, running: false };
    }

    const run: RunningSession = {
      session: { ...session, status: "running", started_at: startedAt, ended_at: null, exit_code: null, agent_config_id: agent.id },
      workspaceId: workspace.id,
      child,
      agentName: agent.name,
      assistantMessageId: assistant.id,
      assistantRaw: "",
      usagePending: "",
      needsKind: null,
      idleTimer: null,
      killTimer: null,
      stopReason: null,
      finalized: false,
      waiters: [],
    };
    this.running.set(session.id, run);

    const runningSession = store.updateSession(session.id, { status: "running", started_at: startedAt, ended_at: null, exit_code: null, agent_config_id: agent.id, needs_reason: null }) ?? run.session;
    run.session = runningSession;
    // Set the state synchronously so callers of sendMessage/createWorkspace
    // never observe a stale idle state while the process is already starting.
    this.emitSession(store.getSession(session.id));
    this.setWorkspaceState(workspace.id, "working", null);

    const onData = (chunk: Buffer | string): void => {
      this.handleOutput(run, typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.stdin.on("error", () => {
      // Writes after the process exits are not fatal.
    });
    child.on("error", (error) => {
      void this.finalize(run, null, null, error);
    });
    child.on("close", (code, signal) => {
      void this.finalize(run, code, signal, null);
    });
    this.armIdleTimer(run);
    return { session: runningSession, running: true };
  }

  private armIdleTimer(run: RunningSession): void {
    if (run.idleTimer) clearTimeout(run.idleTimer);
    run.idleTimer = null;
    const timeout = this.deps.config.idleTimeoutMs;
    if (timeout <= 0 || run.finalized) return;
    run.idleTimer = setTimeout(() => {
      if (run.finalized || this.running.get(run.session.id) !== run) return;
      const workspace = this.deps.store.getWorkspace(run.workspaceId);
      if (!workspace || workspace.state !== "working") return;
      const seconds = Math.max(1, Math.round(timeout / 1000));
      const reason = `No output for ${seconds}s. The agent may be waiting for you.`;
      run.needsKind = "idle";
      const session = this.deps.store.updateSession(run.session.id, { needs_reason: reason });
      this.emitSession(session);
      this.setWorkspaceState(run.workspaceId, "needs_input", reason);
    }, timeout);
    run.idleTimer.unref?.();
  }

  private handleOutput(run: RunningSession, chunk: string): void {
    if (run.finalized) return;
    const { store, bus } = this.deps;
    this.armIdleTimer(run);

    const workspace = store.getWorkspace(run.workspaceId);
    if (workspace && workspace.state === "needs_input" && run.needsKind === "idle") {
      run.needsKind = null;
      store.updateSession(run.session.id, { needs_reason: null });
      this.setWorkspaceState(run.workspaceId, "working", null);
      this.emitSession(store.getSession(run.session.id));
    }

    const clean = stripAnsi(chunk);
    run.assistantRaw += clean;
    if (run.assistantMessageId !== null) {
      store.updateMessage(run.assistantMessageId, stripNeedsMarkers(run.assistantRaw).trim());
    }
    store.addChunk(run.session.id, run.workspaceId, chunk);
    bus.emit({ type: "output", workspaceId: run.workspaceId, sessionId: run.session.id, chunk });

    run.usagePending += clean;
    const lines = run.usagePending.split(/\r?\n/);
    run.usagePending = lines.pop() ?? "";
    for (const line of lines) this.recordUsage(run, line);

    const analysis = analyzeOutputChunk(chunk);
    if (analysis.needsInput && analysis.kind) {
      run.needsKind = analysis.kind;
      const reason = analysis.reason ?? "Agent asked for your input.";
      const session = store.updateSession(run.session.id, { needs_reason: reason });
      run.session = session ?? run.session;
      this.emitSession(session);
      const current = store.getWorkspace(run.workspaceId);
      if (current && current.state !== "needs_input" && current.state !== "kept" && current.state !== "dropped") {
        this.setWorkspaceState(run.workspaceId, "needs_input", reason);
      } else if (current && current.state === "needs_input" && current.needs_reason !== reason) {
        this.setWorkspaceState(run.workspaceId, "needs_input", reason);
      }
    }
  }

  private recordUsage(run: RunningSession, line: string): void {
    if (!line.trim()) return;
    const snapshot = parseUsageLine(line, run.agentName);
    if (!snapshot) return;
    const row = this.deps.store.addUsage(run.workspaceId, run.session.id, snapshot);
    this.deps.bus.emit({ type: "usage", usage: row });
  }

  private finalize(run: RunningSession, code: number | null, signal: NodeJS.Signals | null, error: Error | null): Promise<void> {
    const task = this.finalizeRun(run, code, signal, error);
    this.finalizing.add(task);
    void task.finally(() => this.finalizing.delete(task));
    return task;
  }

  private async finalizeRun(run: RunningSession, code: number | null, signal: NodeJS.Signals | null, error: Error | null): Promise<void> {
    if (run.finalized) return;
    run.finalized = true;
    if (run.idleTimer) clearTimeout(run.idleTimer);
    if (run.killTimer) clearTimeout(run.killTimer);
    this.running.delete(run.session.id);
    const { store, bus } = this.deps;

    if (run.usagePending.trim()) this.recordUsage(run, run.usagePending);
    run.usagePending = "";

    const text = stripNeedsMarkers(run.assistantRaw).trim();
    if (run.assistantMessageId !== null) {
      const finalText = text || (error ? `Failed to start agent: ${error.message}` : "");
      store.updateMessage(run.assistantMessageId, finalText);
      const message = store.getMessage(run.assistantMessageId);
      if (message) bus.emit({ type: "message", workspaceId: run.workspaceId, sessionId: run.session.id, message });
    }

    const endedAt = nowIso();
    if (run.stopReason) {
      const stopped = store.updateSession(run.session.id, {
        status: "stopped",
        exit_code: code,
        ended_at: endedAt,
      });
      this.emitSession(stopped);
      for (const waiter of run.waiters.splice(0)) waiter();
      return;
    }

    const workspace = store.getWorkspace(run.workspaceId);
    const failed = error !== null || code !== 0 || signal !== null;
    if (failed) {
      const reason = error ? `Failed to start agent: ${error.message}` : `Agent exited with ${code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`}.`;
      const session = store.updateSession(run.session.id, {
        status: "failed",
        exit_code: code,
        needs_reason: run.session.needs_reason ?? reason,
        ended_at: endedAt,
      });
      this.emitSession(session);
      if (workspace && workspace.state !== "kept" && workspace.state !== "dropped") {
        this.setWorkspaceState(workspace.id, "needs_input", workspace.needs_reason ?? reason);
      }
      for (const waiter of run.waiters.splice(0)) waiter();
      return;
    }

    const session = store.updateSession(run.session.id, {
      status: "exited",
      exit_code: 0,
      ended_at: endedAt,
      needs_reason: run.needsKind === "marker" || run.needsKind === "question" ? run.session.needs_reason : null,
    });
    this.emitSession(session);

    if (workspace && workspace.state !== "kept" && workspace.state !== "dropped") {
      if (this.hasRunningForWorkspace(workspace.id)) {
        // Another session in this workspace is still running.
      } else if (workspace.state === "needs_input" && (run.needsKind === "marker" || run.needsKind === "question")) {
        // Keep the existing needs_input state and reason set by the marker.
      } else {
        let changed = false;
        try {
          changed = await awaitHasChanges(workspace);
        } catch {
          changed = false;
        }
        // Re-read after the await: the workspace may have been kept, dropped
        // or given another run while we were checking for changes.
        const current = store.getWorkspace(workspace.id);
        if (current && current.state !== "kept" && current.state !== "dropped" && !this.hasRunningForWorkspace(workspace.id)) {
          this.setWorkspaceState(workspace.id, changed ? "review" : "idle", null);
        }
      }
    }
    for (const waiter of run.waiters.splice(0)) waiter();
  }

  /** Stop one session's process group and wait for it to be reaped. */
  async stopSession(sessionId: string, reason: "keep" | "drop" | "stop" | "shutdown" = "stop"): Promise<void> {
    const run = this.running.get(sessionId);
    if (!run) return;
    run.stopReason = run.stopReason ?? reason;
    if (run.idleTimer) clearTimeout(run.idleTimer);
    const done = new Promise<void>((resolve) => run.waiters.push(resolve));
    this.killRun(run, "SIGTERM");
    run.killTimer = setTimeout(() => {
      if (this.running.get(sessionId) === run) this.killRun(run, "SIGKILL");
    }, 1200);
    run.killTimer.unref?.();
    await Promise.race([done, new Promise<void>((resolve) => setTimeout(resolve, 2500).unref?.())]);
  }

  private killRun(run: RunningSession, signal: NodeJS.Signals): void {
    const pid = run.child.pid;
    if (!pid) return;
    try {
      if (process.platform === "win32") {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
        killer.unref();
      } else {
        process.kill(-pid, signal);
      }
    } catch {
      try {
        run.child.kill(signal);
      } catch {
        // Already gone.
      }
    }
  }

  async stopWorkspaceSessions(workspaceId: string, reason: "keep" | "drop" | "stop" = "stop"): Promise<number> {
    const sessions = this.deps.store.listSessions(workspaceId).filter((session) => this.running.has(session.id));
    await Promise.all(sessions.map((session) => this.stopSession(session.id, reason)));
    return sessions.length;
  }

  async shutdown(): Promise<void> {
    // Finalizing a session can await a git diff after it leaves the running
    // map. Wait for those tasks too so the SQLite store stays open until done.
    for (let round = 0; round < 5; round += 1) {
      const ids = [...this.running.keys()];
      if (ids.length === 0 && this.finalizing.size === 0) break;
      await Promise.all(ids.map((id) => this.stopSession(id, "shutdown")));
      if (this.finalizing.size > 0) await Promise.allSettled([...this.finalizing]);
    }
  }
}

async function awaitHasChanges(workspace: WorkspaceRow): Promise<boolean> {
  return worktreeHasChanges(workspace.path, workspace.base_commit);
}
