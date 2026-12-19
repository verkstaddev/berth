import type { ServerConfig } from "./config.js";
import type { Store } from "./db.js";
import type { EventBus } from "./events.js";
import type { OrchestrationRow, OrchestrationWorkerRow, WorkspaceRow } from "./types.js";
import { AppError, NotFoundError, asRecord, asString, firstLine, newId, nowIso } from "./util.js";
import type { WorkspaceService, WorkspaceView } from "./workspaces.js";

export interface WorkerPlanItem {
  title: string;
  prompt: string;
}

const SETTLE_TIMEOUT_MS = Number(process.env.BERTH_SETTLE_TIMEOUT_MS) > 0 ? Number(process.env.BERTH_SETTLE_TIMEOUT_MS) : 120_000;
const POLL_MS = 25;

/** Pull a `{ "workers": [...] }` plan out of an agent reply. */
export function parseWorkerPlan(text: string, maxWorkers: number): WorkerPlanItem[] {
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenced.exec(text)) !== null) {
    if (match[1]) candidates.push(match[1].trim());
  }
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  candidates.push(text.trim());
  let sawJson = false;
  let raw: Record<string, unknown> | null = null;
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate) as unknown;
    } catch {
      continue;
    }
    sawJson = true;
    const record = asRecord(parsed);
    if (Array.isArray(record.workers) && record.workers.length > 0) {
      raw = record;
      break;
    }
  }
  if (!sawJson) throw new Error("No JSON plan found in the coordinator output");
  if (!raw) throw new Error("Plan JSON needs a non-empty workers array");
  const workersInput = raw.workers as unknown[];
  const workers: WorkerPlanItem[] = [];
  for (const entry of workersInput.slice(0, Math.max(1, maxWorkers))) {
    const item = asRecord(entry);
    const title = typeof item.title === "string" ? item.title.trim() : "";
    const prompt = typeof item.prompt === "string" ? item.prompt.trim() : "";
    if (!title || !prompt) throw new Error("Each worker needs a title and a prompt");
    workers.push({ title: title.slice(0, 100), prompt: prompt.slice(0, 12_000) });
  }
  if (workers.length === 0) throw new Error("Plan JSON has no usable workers");
  return workers;
}

export function coordinatorPrompt(task: string, maxWorkers: number): string {
  return [
    "You are the coordinator for a Berth orchestration. Split the task below into independent worker tasks.",
    "Each worker runs in its own git worktree and cannot see the other workers' changes.",
    `Return at most ${maxWorkers} workers. For a small task, return one worker.`,
    "Reply with ONLY a JSON object in this shape:",
    '{"workers":[{"title":"short title","prompt":"complete, self-contained instructions for one worker"}]}',
    "",
    "Task:",
    task.trim(),
  ].join("\n");
}

export interface OrchestrationDetail {
  orchestration: OrchestrationRow;
  workers: (OrchestrationWorkerRow & { workspace: WorkspaceView | null })[];
}

export class OrchestratorService {
  constructor(
    private readonly store: Store,
    private readonly bus: EventBus,
    private readonly config: ServerConfig,
    private readonly workspaces: WorkspaceService,
  ) {}

  reconcileOnStartup(): void {
    const reason = "Server restarted before the orchestration finished.";
    for (const orchestration of this.store.listOrchestrations()) {
      if (orchestration.status === "planning" || orchestration.status === "running") {
        this.store.updateOrchestration(orchestration.id, { status: "failed", error: reason, updated_at: nowIso() });
        for (const worker of this.store.listOrchestrationWorkers(orchestration.id)) {
          if (worker.status === "pending" || worker.status === "running") {
            this.store.updateOrchestrationWorker(worker.id, { status: "failed", summary: reason });
          }
        }
      }
    }
  }

  listOrchestrations(): OrchestrationRow[] {
    return this.store.listOrchestrations();
  }

  getOrchestration(id: string): OrchestrationRow {
    const orchestration = this.store.getOrchestration(id);
    if (!orchestration) throw new NotFoundError("Orchestration not found");
    return orchestration;
  }

  async detail(id: string): Promise<OrchestrationDetail> {
    const orchestration = this.getOrchestration(id);
    const workers = this.store.listOrchestrationWorkers(id);
    const enriched = await Promise.all(
      workers.map(async (worker) => {
        const row = worker.workspace_id ? this.store.getWorkspace(worker.workspace_id) : undefined;
        return { ...worker, workspace: row ? await this.workspaces.view(row) : null };
      }),
    );
    return { orchestration, workers: enriched };
  }

  async start(input: {
    projectId: string;
    task: string;
    title?: string;
    agentConfigId?: string;
    maxWorkers?: number;
    baseBranch?: string;
  }): Promise<OrchestrationRow> {
    const task = (asString(input.task, "task", { required: true, max: 12_000 }) ?? "").trim();
    if (task === "") throw new AppError(400, "task is required");
    const project = this.workspaces.getProject(input.projectId);
    const agentConfigId = input.agentConfigId ?? "fake-agent";
    this.workspaces.getAgent(agentConfigId);
    const maxWorkers = Math.max(1, Math.min(8, Number.isFinite(Number(input.maxWorkers)) ? Math.floor(Number(input.maxWorkers)) : this.config.maxOrchestrationWorkers));
    const now = nowIso();
    const orchestration: OrchestrationRow = {
      id: newId("orch", 5),
      title: (input.title ?? firstLine(task, 80)).trim().slice(0, 120) || "Orchestration",
      task,
      project_id: project.id,
      agent_config_id: agentConfigId,
      coordinator_workspace_id: null,
      status: "planning",
      result: null,
      error: null,
      created_at: now,
      updated_at: now,
    };
    this.store.createOrchestration(orchestration);
    this.bus.emit({ type: "orchestration", orchestration });

    try {
      const coordinator = await this.workspaces.createWorkspace({
        projectId: project.id,
        title: `Plan: ${firstLine(task, 60)}`,
        task,
        agentConfigId,
        baseBranch: input.baseBranch,
        initialMessage: coordinatorPrompt(task, maxWorkers),
        source: "orchestrator",
        sourceRef: orchestration.id,
      });
      const updated = this.store.updateOrchestration(orchestration.id, {
        coordinator_workspace_id: coordinator.id,
        updated_at: nowIso(),
      }) ?? orchestration;
      this.bus.emit({ type: "orchestration", orchestration: updated });
      void this.run(updated.id, coordinator.id, maxWorkers);
      return updated;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failed = this.store.updateOrchestration(orchestration.id, { status: "failed", error: message, updated_at: nowIso() }) ?? orchestration;
      this.bus.emit({ type: "orchestration", orchestration: failed });
      throw error;
    }
  }

  private isStillRunning(workspace: WorkspaceRow): boolean {
    return workspace.state === "working" || this.store.listSessions(workspace.id).some((session) => this.workspaces.sessions.isRunning(session.id));
  }

  private async waitForSettled(workspaceId: string): Promise<WorkspaceRow | undefined> {
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    for (;;) {
      const workspace = this.store.getWorkspace(workspaceId);
      if (!workspace) return undefined;
      if (!this.isStillRunning(workspace)) return workspace;
      if (Date.now() > deadline) return this.store.getWorkspace(workspaceId);
      await new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
    }
  }

  private appendSystemMessage(workspaceId: string, content: string, meta?: Record<string, unknown>): void {
    const sessions = this.store.listSessions(workspaceId);
    const session = sessions[sessions.length - 1];
    if (!session) return;
    const message = this.store.addMessage(session.id, workspaceId, "system", content, meta ? JSON.stringify(meta) : null);
    this.bus.emit({ type: "message", workspaceId, sessionId: session.id, message });
    // Touch the workspace so open UI views reload the conversation and show the report.
    const updated = this.store.updateWorkspace(workspaceId, { updated_at: nowIso() });
    if (updated) this.bus.emit({ type: "workspace", workspace: updated });
  }

  private async run(orchestrationId: string, coordinatorWorkspaceId: string, maxWorkers: number): Promise<void> {
    try {
      const coordinator = await this.waitForSettled(coordinatorWorkspaceId);
      if (!coordinator) throw new Error("Coordinator workspace disappeared");
      if (this.isStillRunning(coordinator)) {
        throw new Error(`Coordinator is still running after ${Math.round(SETTLE_TIMEOUT_MS / 1000)}s; stop it or let it finish, then start the orchestration again.`);
      }
      if (coordinator.state === "needs_input") {
        throw new Error(`Coordinator needs input: ${coordinator.needs_reason ?? "unknown reason"}`);
      }
      const reply = this.store.latestAssistantMessage(coordinatorWorkspaceId)?.content ?? "";
      let plan: WorkerPlanItem[];
      try {
        plan = parseWorkerPlan(reply, maxWorkers);
      } catch (error) {
        throw new Error(`Coordinator did not return a valid worker plan: ${error instanceof Error ? error.message : String(error)}`);
      }

      const running = this.store.updateOrchestration(orchestrationId, { status: "running", updated_at: nowIso() });
      if (running) this.bus.emit({ type: "orchestration", orchestration: running });

      const workerRows: OrchestrationWorkerRow[] = [];
      for (let position = 0; position < plan.length; position += 1) {
        const item = plan[position]!;
        const worker: OrchestrationWorkerRow = {
          id: newId("worker", 5),
          orchestration_id: orchestrationId,
          workspace_id: null,
          title: item.title,
          prompt: item.prompt,
          position,
          status: "pending",
          summary: null,
        };
        this.store.createOrchestrationWorker(worker);
        workerRows.push(worker);
      }

      const started: OrchestrationWorkerRow[] = [];
      for (const worker of workerRows) {
        try {
          const workspace = await this.workspaces.createWorkspace({
            projectId: this.getOrchestration(orchestrationId).project_id,
            title: worker.title,
            task: worker.prompt,
            agentConfigId: this.getOrchestration(orchestrationId).agent_config_id,
            baseBranch: coordinator.base_branch,
            parentId: coordinatorWorkspaceId,
            initialMessage: worker.prompt,
            source: "orchestrator-worker",
            sourceRef: orchestrationId,
          });
          const updated = this.store.updateOrchestrationWorker(worker.id, { workspace_id: workspace.id, status: "running" }) ?? worker;
          started.push(updated);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const failed = this.store.updateOrchestrationWorker(worker.id, {
            status: "failed",
            summary: `Could not start worker: ${message}`,
          }) ?? worker;
          started.push(failed);
        }
      }

      const settled = await Promise.all(
        started.map(async (worker) => {
          if (!worker.workspace_id || worker.status === "failed") return worker;
          const workspace = await this.waitForSettled(worker.workspace_id);
          if (!workspace) {
            return this.store.updateOrchestrationWorker(worker.id, { status: "failed", summary: "Workspace disappeared." }) ?? worker;
          }
          const view = await this.workspaces.view(workspace);
          const files = view.summary ? ` — ${view.summary.files} file(s), +${view.summary.additions} / -${view.summary.deletions}` : "";
          let status: OrchestrationWorkerRow["status"];
          let summary: string;
          if (this.isStillRunning(workspace)) {
            status = "running";
            summary = `Still running when the report was assembled. Check the workspace before keeping or dropping.${files}`;
          } else if (workspace.state === "needs_input") {
            status = "blocked";
            summary = `Needs input: ${workspace.needs_reason ?? "agent is waiting."}`;
          } else if (workspace.state === "kept" || workspace.state === "dropped") {
            status = "done";
            summary = `Workspace was ${workspace.state} by the user before this report.`;
          } else {
            status = "done";
            const replyText = this.store.latestAssistantMessage(workspace.id)?.content.trim() ?? "";
            summary = `${replyText ? firstLine(replyText, 400) : workspace.state === "review" ? "Changes are ready for review." : "Finished with no file changes."}${files}`;
          }
          return this.store.updateOrchestrationWorker(worker.id, { status, summary }) ?? worker;
        }),
      );

      const lines = [`Coordinator report for: ${this.getOrchestration(orchestrationId).task}`, ""];
      settled
        .sort((a, b) => a.position - b.position)
        .forEach((worker, index) => {
          const branch = worker.workspace_id ? this.store.getWorkspace(worker.workspace_id)?.branch : null;
          lines.push(`${index + 1}. ${worker.title} — ${worker.status}${branch ? ` — ${branch}` : ""}`);
          if (worker.summary) lines.push(`   ${worker.summary}`);
        });
      lines.push("", "Review each worker diff, then keep or drop each workspace.");
      const report = lines.join("\n");
      const anyStarted = settled.some((worker) => worker.workspace_id);
      const final = this.store.updateOrchestration(orchestrationId, {
        status: anyStarted ? "needs_review" : "failed",
        result: report,
        error: anyStarted ? null : "No worker workspaces could be started.",
        updated_at: nowIso(),
      });
      this.appendSystemMessage(coordinatorWorkspaceId, report, { kind: "orchestration_report", orchestrationId });
      if (final) this.bus.emit({ type: "orchestration", orchestration: final });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failed = this.store.updateOrchestration(orchestrationId, { status: "failed", error: message, updated_at: nowIso() });
      this.appendSystemMessage(coordinatorWorkspaceId, `Orchestration failed: ${message}`, { kind: "orchestration_error", orchestrationId });
      if (failed) this.bus.emit({ type: "orchestration", orchestration: failed });
    }
  }
}
