import crypto from "node:crypto";
import { cronMatches, isValidCron, minuteKey } from "@berth/core";
import type { Store } from "./db.js";
import type { EventBus } from "./events.js";
import type { BotService } from "./bots.js";
import type { AutomationRow, AutomationRunRow, BotRunRow } from "./types.js";
import { AppError, NotFoundError, asString, newId, nowIso } from "./util.js";

export interface BotsAutomationLink {
  handleTrigger(botId: string, event: "pr_opened" | "check_failed" | "webhook", context: { payload: string; summary: string }): Promise<number>;
  webhookSecretsForBot(botId: string): string[];
}

export interface TriggerContext {
  payload?: string;
  event?: string;
  summary?: string;
}

export function interpolatePrompt(template: string, context: TriggerContext): string {
  return template
    .replace(/\{\{\s*payload\s*\}\}/gi, context.payload ?? "")
    .replace(/\{\{\s*event\s*\}\}/gi, context.event ?? "")
    .replace(/\{\{\s*summary\s*\}\}/gi, context.summary ?? "");
}

export class AutomationService implements BotsAutomationLink {
  private bots: BotService | null = null;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    private readonly store: Store,
    private readonly bus: EventBus,
  ) {
    // Automation runs share their workspace with one bot run. When that bot run
    // settles, copy its final status onto the automation run.
    this.bus.on((event) => {
      if (event.type !== "bot_run") return;
      this.settleForBotRun(event.run as BotRunRow);
    });
  }

  private settleForBotRun(botRun: BotRunRow): void {
    if (!botRun?.workspace_id || botRun.status === "running") return;
    const status = botRun.status === "needs_input" ? "needs_input" : botRun.status;
    const pending = this.store.listRunningAutomationRuns().filter((run) => run.workspace_id === botRun.workspace_id);
    for (const run of pending) {
      const updated = this.store.updateAutomationRun(run.id, { status, error: botRun.error ?? null });
      if (updated) this.bus.emit({ type: "automation", run: updated });
    }
  }

  /** Fail automation runs that were still marked running when the server stopped. */
  reconcileOnStartup(): void {
    for (const run of this.store.listRunningAutomationRuns()) {
      if (run.workspace_id) {
        const sessions = this.store.listSessions(run.workspace_id);
        const latest = sessions[sessions.length - 1];
        if (latest && this.bots && this.bots.workspaces.sessions.isRunning(latest.id)) continue;
      }
      const updated = this.store.updateAutomationRun(run.id, {
        status: "failed",
        error: "Server restarted while the automation run was in progress.",
      });
      if (updated) this.bus.emit({ type: "automation", run: updated });
    }
  }

  attachBots(bots: BotService): void {
    this.bots = bots;
  }

  private requireBots(): BotService {
    if (!this.bots) throw new AppError(503, "Bot service is not ready");
    return this.bots;
  }

  listAutomations(): AutomationRow[] {
    return this.store.listAutomations();
  }

  getAutomation(id: string): AutomationRow {
    const automation = this.store.getAutomation(id);
    if (!automation) throw new NotFoundError("Automation not found");
    return automation;
  }

  publicAutomation(automation: AutomationRow): Record<string, unknown> {
    return {
      id: automation.id,
      name: automation.name,
      bot_id: automation.bot_id,
      kind: automation.kind,
      cron: automation.cron,
      event: automation.event,
      prompt: automation.prompt,
      enabled: automation.enabled,
      has_webhook_secret: Boolean(automation.webhook_secret),
      last_run_at: automation.last_run_at,
      created_at: automation.created_at,
    };
  }

  createAutomation(input: {
    name: string;
    botId: string;
    kind: string;
    cron?: string;
    event?: string;
    prompt: string;
    enabled?: boolean;
    webhookSecret?: string;
  }): { automation: AutomationRow; webhookSecret: string | null } {
    const bots = this.requireBots();
    bots.getBot(input.botId);
    const name = asString(input.name, "name", { required: true, max: 60 })!.trim();
    const prompt = asString(input.prompt, "prompt", { required: true, max: 8000 })!.trim();
    if (prompt === "") throw new AppError(400, "prompt is required");
    const kind = input.kind === "schedule" ? "schedule" : input.kind === "trigger" ? "trigger" : null;
    if (!kind) throw new AppError(400, "kind must be schedule or trigger");
    let cron: string | null = null;
    let event: AutomationRow["event"] = null;
    let secret: string | null = null;
    if (kind === "schedule") {
      cron = (asString(input.cron, "cron", { required: true, max: 100 }) ?? "").trim();
      if (!isValidCron(cron)) throw new AppError(400, "cron must be a valid five-field expression");
    } else {
      const allowed = ["pr_opened", "check_failed", "webhook"];
      if (!input.event || !allowed.includes(input.event)) throw new AppError(400, "event must be pr_opened, check_failed or webhook");
      event = input.event as AutomationRow["event"];
      if (event === "webhook") {
        secret = (asString(input.webhookSecret, "webhookSecret", { max: 200 }) ?? "").trim() || crypto.randomBytes(24).toString("hex");
      }
    }
    const automation: AutomationRow = {
      id: newId("auto", 5),
      name,
      bot_id: input.botId,
      kind,
      cron,
      event,
      prompt,
      enabled: input.enabled === false ? 0 : 1,
      webhook_secret: secret,
      last_run_at: null,
      last_minute_key: null,
      created_at: nowIso(),
    };
    this.store.createAutomation(automation);
    return { automation, webhookSecret: secret };
  }

  updateAutomation(id: string, input: { name?: string; enabled?: boolean; prompt?: string; cron?: string }): AutomationRow {
    const automation = this.getAutomation(id);
    const patch: Partial<AutomationRow> = {};
    if (input.name !== undefined) patch.name = asString(input.name, "name", { required: true, max: 60 })!.trim();
    if (input.prompt !== undefined) {
      const prompt = asString(input.prompt, "prompt", { required: true, max: 8000 })!.trim();
      if (prompt === "") throw new AppError(400, "prompt is required");
      patch.prompt = prompt;
    }
    if (input.enabled !== undefined) patch.enabled = input.enabled ? 1 : 0;
    if (input.cron !== undefined && automation.kind === "schedule") {
      const cron = input.cron.trim();
      if (!isValidCron(cron)) throw new AppError(400, "cron must be a valid five-field expression");
      patch.cron = cron;
    }
    return this.store.updateAutomation(id, patch) ?? automation;
  }

  deleteAutomation(id: string): void {
    this.getAutomation(id);
    this.store.deleteAutomation(id);
  }

  listRuns(automationId?: string): AutomationRunRow[] {
    return this.store.listAutomationRuns(automationId);
  }

  /** Run an automation now (manual button or scheduled tick). */
  async runAutomation(id: string, context: TriggerContext = {}, options: { scheduleMinute?: string } = {}): Promise<{ automation: AutomationRow; run: AutomationRunRow }> {
    const automation = this.getAutomation(id);
    const bots = this.requireBots();
    const prompt = interpolatePrompt(automation.prompt, { ...context, event: context.event ?? automation.event ?? "schedule" }).trim();
    const run: AutomationRunRow = {
      id: newId("arun", 5),
      automation_id: automation.id,
      workspace_id: null,
      status: "running",
      error: null,
      created_at: nowIso(),
    };
    this.store.createAutomationRun(run);
    const patch: Partial<AutomationRow> = { last_run_at: run.created_at };
    if (options.scheduleMinute) patch.last_minute_key = options.scheduleMinute;
    const updatedAutomation = this.store.updateAutomation(automation.id, patch) ?? automation;
    this.bus.emit({ type: "automation", run });
    try {
      const result = await bots.runBot(automation.bot_id, {
        trigger: `automation:${automation.name}`,
        task: prompt,
        context: [context.summary, context.payload].filter(Boolean).join("\n\n") || undefined,
      });
      const updatedRun = { ...run, workspace_id: result.workspace?.id ?? result.run.workspace_id ?? null };
      this.store.db.prepare("UPDATE automation_runs SET workspace_id = ? WHERE id = ?").run(updatedRun.workspace_id, run.id);
      this.bus.emit({ type: "automation", run: updatedRun });
      // The bot run may already have settled (fast agent) before the bot_run
      // event carried this workspace id. Catch up here as well.
      const botRun = result.run;
      if (botRun && botRun.status !== "running" && updatedRun.workspace_id) this.settleForBotRun({ ...botRun, workspace_id: updatedRun.workspace_id });
      return { automation: updatedAutomation, run: this.store.getAutomationRun(run.id) ?? updatedRun };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.store.updateAutomationRun(run.id, { status: "failed", error: message });
      throw error;
    }
  }

  /** Start every enabled trigger automation for this bot/event. Returns how many runs started. */
  async handleTrigger(botId: string, event: "pr_opened" | "check_failed" | "webhook", context: TriggerContext): Promise<number> {
    const matching = this.store
      .listAutomations()
      .filter((automation) => automation.enabled === 1 && automation.kind === "trigger" && automation.bot_id === botId && automation.event === event);
    for (const automation of matching) {
      try {
        await this.runAutomation(automation.id, { ...context, event });
      } catch {
        // A failed trigger is recorded on its automation run; the webhook still succeeds.
      }
    }
    return matching.length;
  }

  /** Signing secrets for enabled generic-webhook triggers of one bot. */
  webhookSecretsForBot(botId: string): string[] {
    return this.store
      .listAutomations()
      .filter((automation) => automation.enabled === 1 && automation.kind === "trigger" && automation.bot_id === botId && automation.event === "webhook" && automation.webhook_secret)
      .map((automation) => automation.webhook_secret as string);
  }

  /** Run all schedules whose cron matches this minute. Safe to call repeatedly. */
  async tick(now: Date = new Date()): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    let started = 0;
    try {
      const key = minuteKey(now);
      for (const automation of this.store.listAutomations()) {
        if (automation.enabled !== 1 || automation.kind !== "schedule" || !automation.cron) continue;
        const bot = this.store.getBot(automation.bot_id);
        if (!bot || bot.enabled !== 1) continue;
        if (automation.last_minute_key === key) continue;
        let matches = false;
        try {
          matches = cronMatches(automation.cron, now);
        } catch {
          matches = false;
        }
        if (!matches) continue;
        try {
          await this.runAutomation(automation.id, { event: "schedule", summary: `Scheduled run at ${key}` }, { scheduleMinute: key });
          started += 1;
        } catch {
          // The failure is stored on the automation run; keep processing other schedules.
        }
      }
    } finally {
      this.ticking = false;
    }
    return started;
  }

  startScheduler(intervalMs: number): void {
    if (this.timer || intervalMs <= 0) return;
    this.timer = setInterval(() => {
      void this.tick(new Date());
    }, intervalMs);
    this.timer.unref?.();
  }

  stopScheduler(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
