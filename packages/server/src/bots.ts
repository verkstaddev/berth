import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  parseGitHubRemote,
  remoteUrl,
  verifyGenericSignature,
  verifyGitHubSignature,
  verifyLinearSignature,
  verifySlackSignature,
} from "@berth/core";
import type { ServerConfig } from "./config.js";
import type { Store } from "./db.js";
import type { EventBus } from "./events.js";
import type { IntegrationsService } from "./integrations.js";
import type { BotsAutomationLink } from "./automations.js";
import type { BotRow, BotRunRow, SessionRow, WorkspaceRow } from "./types.js";
import { AppError, NotFoundError, asRecord, asString, firstLine, newId, nowIso } from "./util.js";
import type { WorkspaceService } from "./workspaces.js";

export interface WebhookResult {
  status: number;
  body: Record<string, unknown>;
}

export interface BotPromptContext {
  trigger: string;
  context?: string;
}

const DEFAULT_SOUL = `# Soul

You are a careful coding bot. Make the smallest change that solves the task.
Read the code before editing it. Do not invent test results. Leave the worktree ready for review.
`;

const DEFAULT_MEMORY = `# Memory

Notes added after each bot run. Edit this file freely; Berth includes it in every prompt.
`;

const BOT_FILES = { "SOUL.md": "SOUL.md", "MEMORY.md": "MEMORY.md" } as const;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cleanTask(text: string): string {
  return text.replace(/<@[A-Z0-9]+>/gi, " ").replace(/@berth\b/gi, " ").replace(/\/berth\b/gi, " ").replace(/[ \t]+/g, " ").trim();
}

/** Extract a task from a Slack event, slash command or URL verification payload. */
export function extractSlackTask(payload: Record<string, unknown>): { kind: "challenge"; challenge: string } | { kind: "task"; task: string; user?: string } | null {
  if (payload.type === "url_verification" && typeof payload.challenge === "string") {
    return { kind: "challenge", challenge: payload.challenge };
  }
  if (typeof payload.command === "string" && typeof payload.text === "string") {
    const task = cleanTask(payload.text);
    return task ? { kind: "task", task } : null;
  }
  const event = asRecord(payload.event);
  const type = String(event.type ?? "");
  if (type !== "app_mention" && type !== "message") return null;
  if (event.subtype || event.bot_id) return null;
  // Channel messages are handled by app_mention; regular message events are for DMs only,
  // so subscribing to both events does not start two runs for one mention.
  if (type === "message" && event.channel_type !== "im") return null;
  const text = typeof event.text === "string" ? cleanTask(event.text) : "";
  if (!text) return null;
  return { kind: "task", task: text, user: typeof event.user === "string" ? event.user : undefined };
}

/** Extract a task from a Linear webhook payload (Comment or Issue). */
export function extractLinearTask(payload: Record<string, unknown>): string | null {
  const data = asRecord(payload.data);
  const type = String(payload.type ?? "");
  // Only newly created issues/comments start work; edits, removals and state changes do not.
  if (payload.action !== undefined && payload.action !== "create") return null;
  const actor = asRecord(payload.actor);
  if (actor.type === "application" || actor.type === "bot") return null;
  if (type === "Comment") {
    const body = typeof data.body === "string" ? cleanTask(data.body) : "";
    return body || null;
  }
  if (type === "Issue") {
    const title = typeof data.title === "string" ? data.title.trim() : "";
    const description = typeof data.description === "string" ? cleanTask(data.description) : "";
    const task = [title, description].filter(Boolean).join("\n\n");
    return task || null;
  }
  return null;
}

/** Extract a task from a GitHub issues or issue_comment webhook. */
export function extractGitHubTask(eventName: string, payload: Record<string, unknown>): string | null {
  const action = String(payload.action ?? "");
  const sender = asRecord(payload.sender);
  if (sender.type === "Bot") return null;
  if (eventName === "issues") {
    if (action !== "opened") return null;
    const issue = asRecord(payload.issue);
    const title = typeof issue.title === "string" ? issue.title.trim() : "";
    const body = typeof issue.body === "string" ? cleanTask(issue.body) : "";
    return [title, body].filter(Boolean).join("\n\n") || null;
  }
  if (eventName === "issue_comment" && action === "created") {
    const comment = asRecord(payload.comment);
    const commentUser = asRecord(comment.user);
    if (commentUser.type === "Bot") return null;
    const body = typeof comment.body === "string" ? comment.body : "";
    if (!/@berth\b|\/berth\b/i.test(body)) return null;
    const task = cleanTask(body);
    if (!task) return null;
    const issue = asRecord(payload.issue);
    const title = typeof issue.title === "string" ? issue.title.trim() : "";
    const isPull = Boolean(asRecord(issue.pull_request).url) || Boolean(issue.pull_request);
    return `${task}${title ? `\n\n${isPull ? "Pull request" : "Issue"}: ${title}` : ""}`;
  }
  return null;
}

export class BotService {
  automations: BotsAutomationLink | null = null;

  constructor(
    private readonly store: Store,
    private readonly bus: EventBus,
    private readonly config: ServerConfig,
    readonly workspaces: WorkspaceService,
    private readonly integrations: IntegrationsService,
  ) {
    this.bus.onType("session", (event) => {
      const session = event.session as SessionRow;
      if (["exited", "failed", "stopped", "interrupted"].includes(session.status)) {
        void this.onSessionEnd(session);
      }
    });
  }

  /** Mark runs that were in flight when the server stopped as failed. */
  reconcileOnStartup(): void {
    for (const run of this.store.listRunningBotRuns()) {
      const reason = "Server restarted while the bot run was in progress.";
      if (run.workspace_id) {
        const sessions = this.store.listSessions(run.workspace_id);
        const latest = sessions[sessions.length - 1];
        if (latest && this.workspaces.sessions.isRunning(latest.id)) continue;
      }
      this.finish(run, { status: "failed", error: reason });
    }
  }

  // CRUD ---------------------------------------------------------------------
  listBots(): BotRow[] {
    return this.store.listBots();
  }

  getBot(id: string): BotRow {
    const bot = this.store.getBot(id);
    if (!bot) throw new NotFoundError("Bot not found");
    return bot;
  }

  publicBot(bot: BotRow): Record<string, unknown> {
    return {
      id: bot.id,
      name: bot.name,
      project_id: bot.project_id,
      agent_config_id: bot.agent_config_id,
      provider: bot.provider,
      auto_pr: bot.auto_pr,
      enabled: bot.enabled,
      has_webhook_secret: Boolean(bot.webhook_secret),
      webhook_url: `/api/webhooks/${bot.provider}/${bot.id}`,
      created_at: bot.created_at,
    };
  }

  createBot(input: {
    name: string;
    projectId: string;
    agentConfigId?: string;
    provider?: string;
    webhookSecret?: string;
    autoPr?: boolean;
    enabled?: boolean;
  }): { bot: BotRow; webhookSecret: string } {
    const name = asString(input.name, "name", { required: true, max: 60 })!.trim();
    this.workspaces.getProject(input.projectId);
    const agentConfigId = input.agentConfigId ?? "fake-agent";
    this.workspaces.getAgent(agentConfigId);
    const provider = input.provider ?? "generic";
    if (!["slack", "linear", "github", "generic"].includes(provider)) throw new AppError(400, "provider must be slack, linear, github or generic");
    const providedSecret = (asString(input.webhookSecret, "webhookSecret", { max: 200 }) ?? "").trim();
    const secret = providedSecret || crypto.randomBytes(24).toString("hex");
    const bot: BotRow = {
      id: newId("bot", 5),
      name,
      project_id: input.projectId,
      agent_config_id: agentConfigId,
      provider: provider as BotRow["provider"],
      webhook_secret: secret,
      auto_pr: input.autoPr === false ? 0 : 1,
      enabled: input.enabled === false ? 0 : 1,
      created_at: nowIso(),
    };
    this.store.createBot(bot);
    this.ensureFiles(bot);
    return { bot, webhookSecret: secret };
  }

  updateBot(
    id: string,
    input: { name?: string; agentConfigId?: string; projectId?: string; webhookSecret?: string; autoPr?: boolean; enabled?: boolean },
  ): BotRow {
    const bot = this.getBot(id);
    const patch: Partial<BotRow> = {};
    if (input.name !== undefined) patch.name = asString(input.name, "name", { required: true, max: 60 })!.trim();
    if (input.agentConfigId !== undefined) {
      this.workspaces.getAgent(input.agentConfigId);
      patch.agent_config_id = input.agentConfigId;
    }
    if (input.projectId !== undefined) {
      this.workspaces.getProject(input.projectId);
      patch.project_id = input.projectId;
    }
    if (input.webhookSecret !== undefined) {
      const secret = asString(input.webhookSecret, "webhookSecret", { max: 200 })!.trim();
      patch.webhook_secret = secret || crypto.randomBytes(24).toString("hex");
    }
    if (input.autoPr !== undefined) patch.auto_pr = input.autoPr ? 1 : 0;
    if (input.enabled !== undefined) patch.enabled = input.enabled ? 1 : 0;
    return this.store.updateBot(bot.id, patch) ?? bot;
  }

  deleteBot(id: string): void {
    this.getBot(id);
    this.store.deleteBot(id);
    fs.rmSync(path.join(this.config.botsDir, id), { recursive: true, force: true });
  }

  // Markdown files -----------------------------------------------------------
  private botDir(botId: string): string {
    if (!/^[a-z0-9_]{3,40}$/i.test(botId)) throw new AppError(400, "Invalid bot id");
    return path.join(this.config.botsDir, botId);
  }

  private fileName(name: string): "SOUL.md" | "MEMORY.md" {
    const upper = name.toUpperCase();
    if (upper === "SOUL.MD") return "SOUL.md";
    if (upper === "MEMORY.MD") return "MEMORY.md";
    throw new AppError(400, "Bot file must be SOUL.md or MEMORY.md");
  }

  ensureFiles(bot: BotRow): void {
    const dir = this.botDir(bot.id);
    fs.mkdirSync(dir, { recursive: true });
    const soul = path.join(dir, "SOUL.md");
    const memory = path.join(dir, "MEMORY.md");
    if (!fs.existsSync(soul)) fs.writeFileSync(soul, DEFAULT_SOUL, { mode: 0o600 });
    if (!fs.existsSync(memory)) fs.writeFileSync(memory, DEFAULT_MEMORY, { mode: 0o600 });
  }

  readFile(botId: string, name: string): string {
    const bot = this.getBot(botId);
    this.ensureFiles(bot);
    const file = path.join(this.botDir(botId), this.fileName(name));
    return fs.readFileSync(file, "utf8");
  }

  writeFile(botId: string, name: string, content: string): string {
    const bot = this.getBot(botId);
    this.ensureFiles(bot);
    if (typeof content !== "string") throw new AppError(400, "content must be a string");
    if (content.length > 100_000) throw new AppError(413, "Bot file is larger than 100 KB");
    fs.writeFileSync(path.join(this.botDir(botId), this.fileName(name)), content, { mode: 0o600 });
    return content;
  }

  listFiles(botId: string): { name: string; content: string }[] {
    this.getBot(botId);
    return (Object.keys(BOT_FILES) as (keyof typeof BOT_FILES)[]).map((name) => ({ name, content: this.readFile(botId, name) }));
  }

  private appendMemory(botId: string, line: string): void {
    try {
      const file = path.join(this.botDir(botId), "MEMORY.md");
      const bot = this.getBot(botId);
      this.ensureFiles(bot);
      // Keep MEMORY.md within the same 100 KB limit enforced for manual edits.
      const entry = `\n- ${nowIso().slice(0, 10)} ${line}\n`;
      const current = fs.existsSync(file) ? fs.statSync(file).size : 0;
      if (current + Buffer.byteLength(entry, "utf8") > 100_000) return;
      fs.appendFileSync(file, entry, { mode: 0o600 });
    } catch {
      // Memory is a convenience; a failed append never breaks a run.
    }
  }

  private buildPrompt(bot: BotRow, task: string, context?: string): string {
    const soul = this.readFile(bot.id, "SOUL.md").trim();
    const memory = this.readFile(bot.id, "MEMORY.md").trim();
    return [
      `You are "${bot.name}", a Berth bot. Follow the soul and memory below.`,
      `## SOUL.md\n${soul}`,
      memory ? `## MEMORY.md\n${memory}` : "",
      `## Task\n${task.trim()}`,
      context ? `## Trigger context\n${context.trim().slice(0, 6000)}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  // Runs ---------------------------------------------------------------------
  async runBot(botId: string, input: { trigger: string; task: string; context?: string }): Promise<{ run: BotRunRow; workspace: WorkspaceRow | null }> {
    const bot = this.getBot(botId);
    if (bot.enabled !== 1) throw new AppError(409, "This bot is paused. Resume it before running.");
    const task = (asString(input.task, "task", { required: true, max: 20_000 }) ?? "").trim();
    if (task === "") throw new AppError(400, "Task is required");
    const project = this.workspaces.getProject(bot.project_id);
    const run: BotRunRow = {
      id: newId("run", 5),
      bot_id: bot.id,
      workspace_id: null,
      trigger: input.trigger,
      status: "running",
      pr_url: null,
      note: null,
      error: null,
      created_at: nowIso(),
      finished_at: null,
    };
    this.store.createBotRun(run);
    this.bus.emit({ type: "bot_run", run });
    try {
      const workspace = await this.workspaces.createWorkspace({
        projectId: project.id,
        title: firstLine(task, 80),
        task,
        agentConfigId: bot.agent_config_id,
        initialMessage: this.buildPrompt(bot, task, input.context),
        source: "bot",
        sourceRef: `${bot.provider}:${input.trigger}`,
      });
      const updated = this.store.updateBotRun(run.id, { workspace_id: workspace.id }) ?? run;
      this.bus.emit({ type: "bot_run", run: updated });
      // A very fast agent can exit before the workspace id is written above,
      // so the session-end event had no run to match. Check the latest session
      // now and finish the run if it has already ended.
      const sessions = this.store.listSessions(workspace.id);
      const latestRow = sessions[sessions.length - 1];
      const latest = latestRow ? this.store.getSession(latestRow.id) : undefined;
      if (latest && latest.status !== "running") {
        try {
          await this.finishRunForSession(latest);
        } catch {
          // finishRunForSession records its own errors on the run.
        }
      }
      return { run: this.store.getBotRun(run.id) ?? updated, workspace: this.store.getWorkspace(workspace.id) ?? null };
    } catch (error) {
      const failed = this.store.updateBotRun(run.id, {
        status: "failed",
        error: errorText(error),
        finished_at: nowIso(),
      }) ?? run;
      this.bus.emit({ type: "bot_run", run: failed });
      throw error;
    }
  }

  private async onSessionEnd(session: SessionRow): Promise<void> {
    setImmediate(() => {
      void this.finishRunForSession(session).catch(() => {
        // finishRunForSession records its own errors on the run.
      });
    });
  }

  /** Wait until the runner has finished updating the workspace after its last session ended. */
  private async waitForWorkspaceSettled(workspaceId: string, timeoutMs = 15_000): Promise<WorkspaceRow | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const workspace = this.store.getWorkspace(workspaceId);
      if (!workspace) return undefined;
      const running = this.store.listSessions(workspaceId).some((session) => this.workspaces.sessions.isRunning(session.id));
      if (!running && workspace.state !== "working") return workspace;
      if (Date.now() > deadline) return workspace;
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
  }

  private async finishRunForSession(session: SessionRow): Promise<void> {
    if (!session.workspace_id) return;
    const pending = this.store.listRunningBotRuns().find((run) => run.workspace_id === session.workspace_id);
    if (!pending) return;
    // Only the latest session for the bot workspace controls the run.
    const sessions = this.store.listSessions(session.workspace_id);
    const latest = sessions[sessions.length - 1];
    if (latest && latest.id !== session.id) return;
    const bot = this.store.getBot(pending.bot_id);
    const workspace = this.store.getWorkspace(session.workspace_id);
    if (!bot || !workspace) return;
    // The session status changes before the runner finishes updating the
    // workspace state. Wait until the workspace has settled so the run result
    // reflects the final state (review, idle, needs_input) instead of "working".
    await new Promise<void>((resolve) => setImmediate(resolve));
    const fresh = (await this.waitForWorkspaceSettled(workspace.id)) ?? workspace;
    if (this.store.getBotRun(pending.id)?.status !== "running") return;

    if (session.status === "stopped") {
      this.finish(pending, { status: "failed", error: "Run was stopped before the agent finished." });
      return;
    }
    if (session.status === "failed" || session.status === "interrupted") {
      this.finish(pending, { status: "failed", error: session.needs_reason ?? (session.exit_code !== null ? `Agent exited with code ${session.exit_code}.` : "Agent failed.") });
      return;
    }

    if (fresh.state === "needs_input") {
      this.finish(pending, { status: "needs_input" as BotRunRow["status"], note: fresh.needs_reason ?? "Agent is waiting for input." });
      this.appendMemory(bot.id, `[${pending.trigger}] ${firstLine(fresh.task, 100)} → needs input`);
      return;
    }

    const summary = this.store.latestAssistantMessage(fresh.id, session.id);
    const hasChanges = fresh.state === "review";
    if (!hasChanges) {
      this.finish(pending, { status: "completed", note: "Agent finished with no file changes." });
      this.appendMemory(bot.id, `[${pending.trigger}] ${firstLine(fresh.task, 100)} → no changes`);
      return;
    }

    if (bot.auto_pr !== 1) {
      this.finish(pending, { status: "completed", note: "Agent finished. Auto PR is off; review and keep the workspace." });
      this.appendMemory(bot.id, `[${pending.trigger}] ${firstLine(fresh.task, 100)} → ready for review (no PR requested)`);
      return;
    }

    const token = this.integrations.getSetting("github_token");
    let remote: string | null = null;
    try {
      const project = this.workspaces.getProject(fresh.project_id);
      remote = await remoteUrl(project.repo_path);
    } catch {
      remote = null;
    }
    if (!token || !remote || !parseGitHubRemote(remote)) {
      this.finish(pending, {
        status: "completed",
        note: "Agent finished. PR not opened: add a GitHub token in Settings and a GitHub origin remote.",
      });
      this.appendMemory(bot.id, `[${pending.trigger}] ${firstLine(fresh.task, 100)} → ready for review, PR not opened`);
      return;
    }

    try {
      const pr = await this.workspaces.openPullRequest(fresh.id, { title: firstLine(fresh.task, 72) });
      const note = summary?.content.trim() ? `Pull request opened. ${firstLine(summary.content, 300)}` : "Pull request opened.";
      this.finish(pending, { status: "completed", pr_url: pr.url, note });
      this.appendMemory(bot.id, `[${pending.trigger}] ${firstLine(fresh.task, 100)} → ${pr.url}`);
    } catch (error) {
      this.finish(pending, { status: "failed", error: `Agent finished, but opening the PR failed: ${errorText(error)}` });
      this.appendMemory(bot.id, `[${pending.trigger}] ${firstLine(fresh.task, 100)} → PR failed`);
    }
  }

  private finish(run: BotRunRow, patch: Partial<BotRunRow>): void {
    const updated = this.store.updateBotRun(run.id, { ...patch, finished_at: nowIso() }) ?? run;
    this.bus.emit({ type: "bot_run", run: updated });
  }

  // Webhooks -----------------------------------------------------------------
  private requireSecret(bot: BotRow): string {
    if (!bot.webhook_secret) throw new AppError(401, "This bot has no webhook secret configured.");
    return bot.webhook_secret;
  }

  async handleSlackWebhook(botId: string, headers: Record<string, string | string[] | undefined>, rawBody: Buffer, payload: Record<string, unknown>): Promise<WebhookResult> {
    const bot = this.getBot(botId);
    if (bot.provider !== "slack") throw new AppError(404, "Slack webhook is not configured for this bot");
    const header = (name: string): string | undefined => {
      const value = headers[name];
      return Array.isArray(value) ? value[0] : value;
    };
    if (!verifySlackSignature({ secret: this.requireSecret(bot), rawBody, timestamp: header("x-slack-request-timestamp"), signature: header("x-slack-signature") })) {
      throw new AppError(401, "Invalid Slack signature");
    }
    const extracted = extractSlackTask(payload);
    if (!extracted) return { status: 200, body: { ok: true, ignored: true } };
    if (extracted.kind === "challenge") return { status: 200, body: { challenge: extracted.challenge } };
    if (header("x-slack-retry-num")) return { status: 200, body: { ok: true, ignored: "retry" } };
    if (bot.enabled !== 1) return { status: 202, body: { accepted: false, reason: "bot disabled" } };
    void this.runBot(bot.id, { trigger: "slack", task: extracted.task, context: extracted.user ? `Requested by Slack user ${extracted.user}.` : undefined }).catch(() => undefined);
    return { status: 202, body: { accepted: true } };
  }

  async handleLinearWebhook(botId: string, headers: Record<string, string | string[] | undefined>, rawBody: Buffer, payload: Record<string, unknown>): Promise<WebhookResult> {
    const bot = this.getBot(botId);
    if (bot.provider !== "linear") throw new AppError(404, "Linear webhook is not configured for this bot");
    const signature = headers["linear-signature"];
    if (!verifyLinearSignature(this.requireSecret(bot), rawBody, Array.isArray(signature) ? signature[0] : signature)) {
      throw new AppError(401, "Invalid Linear signature");
    }
    const task = extractLinearTask(payload);
    if (!task) return { status: 200, body: { ok: true, ignored: true } };
    if (bot.enabled !== 1) return { status: 202, body: { accepted: false, reason: "bot disabled" } };
    void this.runBot(bot.id, { trigger: "linear", task }).catch(() => undefined);
    return { status: 202, body: { accepted: true } };
  }

  async handleGitHubWebhook(botId: string, headers: Record<string, string | string[] | undefined>, rawBody: Buffer, payload: Record<string, unknown>): Promise<WebhookResult> {
    const bot = this.getBot(botId);
    if (bot.provider !== "github") throw new AppError(404, "GitHub webhook is not configured for this bot");
    const signature = headers["x-hub-signature-256"];
    if (!verifyGitHubSignature(this.requireSecret(bot), rawBody, Array.isArray(signature) ? signature[0] : signature)) {
      throw new AppError(401, "Invalid GitHub signature");
    }
    const eventName = String(headers["x-github-event"] ?? "");
    const action = String(payload.action ?? "");
    let triggers = 0;
    if (eventName === "pull_request" && action === "opened" && bot.enabled === 1) {
      const pr = asRecord(payload.pull_request);
      triggers = (await this.automations?.handleTrigger(bot.id, "pr_opened", {
        payload: JSON.stringify(payload).slice(0, 6000),
        summary: `Pull request #${String(pr.number ?? "")} opened: ${String(pr.title ?? "")}`,
      })) ?? 0;
    } else if (eventName === "check_run" && action === "completed" && bot.enabled === 1) {
      const check = asRecord(payload.check_run);
      if (["failure", "timed_out", "cancelled", "action_required", "startup_failure"].includes(String(check.conclusion))) {
        triggers = (await this.automations?.handleTrigger(bot.id, "check_failed", {
          payload: JSON.stringify(payload).slice(0, 6000),
          summary: `Check "${String(check.name ?? "check")}" failed with conclusion ${String(check.conclusion)}.`,
        })) ?? 0;
      }
    }
    const task = extractGitHubTask(eventName, payload);
    if (task) {
      if (bot.enabled !== 1) return { status: 202, body: { accepted: false, reason: "bot disabled" } };
      void this.runBot(bot.id, { trigger: "github", task }).catch(() => undefined);
      return { status: 202, body: { accepted: true, triggers } };
    }
    return { status: 202, body: { accepted: true, triggers } };
  }

  async handleGenericWebhook(botId: string, headers: Record<string, string | string[] | undefined>, rawBody: Buffer, payload: Record<string, unknown>): Promise<WebhookResult> {
    const bot = this.getBot(botId);
    if (bot.provider !== "generic") throw new AppError(404, "Generic webhook is not configured for this bot");
    const signature = headers["x-berth-signature"];
    const signatureValue = Array.isArray(signature) ? signature[0] : signature;
    // A generic bot webhook can be signed with the bot's own secret or with the
    // signing secret generated for a generic-webhook trigger on that bot.
    const botSecretOk = verifyGenericSignature(this.requireSecret(bot), rawBody, signatureValue);
    const triggerSecrets = this.automations?.webhookSecretsForBot(bot.id) ?? [];
    const triggerSecretOk = triggerSecrets.some((secret: string) => verifyGenericSignature(secret, rawBody, signatureValue));
    if (!botSecretOk && !triggerSecretOk) throw new AppError(401, "Invalid webhook signature");
    if (bot.enabled !== 1) return { status: 202, body: { accepted: false, reason: "bot disabled" } };
    const payloadText = JSON.stringify(payload, null, 2).slice(0, 6000);
    const triggers = (await this.automations?.handleTrigger(bot.id, "webhook", { payload: payloadText, summary: "Generic webhook received." })) ?? 0;
    if (triggers > 0) return { status: 202, body: { accepted: true, triggers } };
    const task = cleanTask(String(payload.task ?? payload.prompt ?? payload.text ?? "")) || `Handle this webhook payload:\n\n${payloadText}`;
    void this.runBot(bot.id, { trigger: "webhook", task, context: payloadText }).catch(() => undefined);
    return { status: 202, body: { accepted: true, triggers: 0 } };
  }
}
