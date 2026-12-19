import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  extractGitHubTask,
  extractLinearTask,
  extractSlackTask,
  interpolatePrompt,
} from "@berth/server";
import {
  createProject,
  del,
  get,
  githubSignature,
  hmacHex,
  patch,
  post,
  put,
  request,
  setupServer,
  slackSignature,
  waitFor,
  waitForWorkspace,
  type TestServer,
} from "./helpers.js";

describe("webhook payload extraction", () => {
  it("handles Slack URL verification challenges", () => {
    expect(extractSlackTask({ type: "url_verification", challenge: "abc123" })).toEqual({ kind: "challenge", challenge: "abc123" });
  });

  it("extracts Slack slash command text and removes bot mentions", () => {
    expect(extractSlackTask({ command: "/berth", text: "<@U123>  fix   the typo @berth " })).toEqual({ kind: "task", task: "fix the typo" });
    expect(extractSlackTask({ command: "/berth", text: "<@U123>" })).toBeNull();
  });

  it("extracts Slack app_mention events and ignores bot or empty messages", () => {
    const mention = extractSlackTask({ event: { type: "app_mention", text: "<@B1> add tests /berth", user: "U9" } });
    expect(mention).toEqual({ kind: "task", task: "add tests", user: "U9" });
    expect(extractSlackTask({ event: { type: "message", text: "hello", user: "U1", channel_type: "im" } })).toEqual({ kind: "task", task: "hello", user: "U1" });
    expect(extractSlackTask({ event: { type: "message", text: "channel chatter", user: "U1", channel_type: "channel" } })).toBeNull();
    expect(extractSlackTask({ event: { type: "message", text: "hello", bot_id: "B1" } })).toBeNull();
    expect(extractSlackTask({ event: { type: "message", subtype: "channel_join", text: "joined" } })).toBeNull();
    expect(extractSlackTask({ event: { type: "reaction_added", text: "x" } })).toBeNull();
    expect(extractSlackTask({ event: { type: "app_mention", text: "  " } })).toBeNull();
  });

  it("extracts Linear comment and issue tasks", () => {
    expect(extractLinearTask({ type: "Comment", data: { body: "@berth fix the build" } })).toBe("fix the build");
    expect(extractLinearTask({ type: "Issue", data: { title: "Fix login", description: "Users cannot log in." } })).toBe("Fix login\n\nUsers cannot log in.");
    expect(extractLinearTask({ type: "Issue", data: { title: "Only title" } })).toBe("Only title");
    expect(extractLinearTask({ type: "Project", data: { body: "nope" } })).toBeNull();
    expect(extractLinearTask({ type: "Comment", data: { body: "  " } })).toBeNull();
    expect(extractLinearTask({ type: "Comment", action: "update", data: { body: "edited" } })).toBeNull();
    expect(extractLinearTask({ type: "Issue", action: "remove", data: { title: "Gone" } })).toBeNull();
    expect(extractLinearTask({ type: "Comment", action: "create", actor: { type: "application" }, data: { body: "bot comment" } })).toBeNull();
    expect(extractLinearTask({ type: "Comment", action: "create", actor: { type: "user" }, data: { body: "@berth fix it" } })).toBe("fix it");
  });

  it("extracts GitHub issue opened tasks", () => {
    const payload = { action: "opened", issue: { title: "Bug report", body: "Steps to reproduce" } };
    expect(extractGitHubTask("issues", payload)).toBe("Bug report\n\nSteps to reproduce");
    expect(extractGitHubTask("issues", { ...payload, action: "edited" })).toBeNull();
    expect(extractGitHubTask("issues", { action: "opened", issue: { title: "", body: "" } })).toBeNull();
    expect(extractGitHubTask("push", payload)).toBeNull();
  });

  it("extracts GitHub issue_comment tasks only when the bot is mentioned", () => {
    const issue = { title: "Crash on start" };
    expect(extractGitHubTask("issue_comment", { action: "created", comment: { body: "Please look at this @berth" }, issue })).toBe("Please look at this\n\nIssue: Crash on start");
    expect(extractGitHubTask("issue_comment", { action: "created", comment: { body: "/berth retry" }, issue: { title: "PR title", pull_request: { url: "https://x" } } })).toBe("retry\n\nPull request: PR title");
    expect(extractGitHubTask("issue_comment", { action: "created", comment: { body: "just chatting" }, issue })).toBeNull();
    expect(extractGitHubTask("issue_comment", { action: "edited", comment: { body: "@berth x" }, issue })).toBeNull();
    expect(extractGitHubTask("issue_comment", { action: "created", comment: { body: "@berth" }, issue })).toBeNull();
    expect(extractGitHubTask("issue_comment", { action: "created", comment: { body: "@berth retry", user: { type: "Bot" } }, issue })).toBeNull();
    expect(extractGitHubTask("issues", { action: "opened", sender: { type: "Bot" }, issue: { title: "Bot issue", body: "x" } })).toBeNull();
  });

  it("interpolates trigger prompt placeholders", () => {
    expect(interpolatePrompt("Event {{ event }}: {{summary}}\n{{PAYLOAD}}", { event: "webhook", summary: "PR opened", payload: "{\"a\":1}" })).toBe(
      "Event webhook: PR opened\n{\"a\":1}",
    );
    expect(interpolatePrompt("Keep {{unknown}} and {{payload}}", {})).toBe("Keep {{unknown}} and ");
  });
});

async function waitForRun(server: TestServer["server"], runId: string, predicate: (run: any) => boolean, timeout = 15_000): Promise<any> {
  const response = await waitFor(
    () => get(server, "/api/bots"),
    (result) => {
      const run = result.body.runs.find((entry: any) => entry.id === runId);
      return Boolean(run) && predicate(run);
    },
    { timeout, label: `bot run ${runId}` },
  );
  return response.body.runs.find((entry: any) => entry.id === runId);
}

describe("bots CRUD, Markdown files and runs", () => {
  let ctx: TestServer;
  let project: any;
  beforeEach(async () => {
    ctx = await setupServer({ repo: { remote: "https://github.com/acme/demo.git" } });
    project = await createProject(ctx.server, ctx.repo);
  });
  afterEach(async () => {
    await ctx.close();
  });

  async function makeBot(overrides: Record<string, unknown> = {}): Promise<{ bot: any; secret: string }> {
    const response = await post(ctx.server, "/api/bots", { name: "Helper", projectId: project.id, provider: "generic", webhookSecret: "hook-secret", ...overrides });
    expect(response.status).toBe(201);
    return { bot: response.body.bot, secret: response.body.webhookSecret };
  }

  it("creates a bot with defaults and a webhook URL, hiding the secret from public fields", async () => {
    const response = await post(ctx.server, "/api/bots", { name: "Helper", projectId: project.id });
    expect(response.status).toBe(201);
    expect(response.body.webhookSecret).toMatch(/^[0-9a-f]{48}$/);
    expect(response.body.bot).toMatchObject({ name: "Helper", project_id: project.id, provider: "generic", auto_pr: 1, enabled: 1, has_webhook_secret: true });
    expect(response.body.bot.webhook_url).toBe(`/api/webhooks/generic/${response.body.bot.id}`);
    expect(response.body.bot).not.toHaveProperty("webhook_secret");
    const list = await get(ctx.server, "/api/bots");
    expect(list.body.bots).toHaveLength(1);
    expect(list.body.bots[0]).not.toHaveProperty("webhookSecret");
    expect(list.body.runs).toEqual([]);
  });

  it("validates bot creation inputs", async () => {
    expect((await post(ctx.server, "/api/bots", { projectId: project.id })).status).toBe(400);
    expect((await post(ctx.server, "/api/bots", { name: "x", projectId: "missing" })).status).toBe(404);
    expect((await post(ctx.server, "/api/bots", { name: "x", projectId: project.id, agentConfigId: "missing" })).status).toBe(404);
    const badProvider = await post(ctx.server, "/api/bots", { name: "x", projectId: project.id, provider: "teams" });
    expect(badProvider.status).toBe(400);
    expect(badProvider.body.error).toMatch(/provider must be/);
  });

  it("updates a bot, including auto PR and enabled flags", async () => {
    const { bot } = await makeBot();
    const updated = await patch(ctx.server, `/api/bots/${bot.id}`, { name: "Renamed", autoPr: false, enabled: false, webhookSecret: "new-secret" });
    expect(updated.status).toBe(200);
    expect(updated.body.bot).toMatchObject({ name: "Renamed", auto_pr: 0, enabled: 0, has_webhook_secret: true, provider: "generic" });
    expect(updated.body.bot).not.toHaveProperty("webhook_secret");
    expect((await patch(ctx.server, `/api/bots/${bot.id}`, { agentConfigId: "missing" })).status).toBe(404);
    expect((await patch(ctx.server, "/api/bots/bot_missing", { name: "x" })).status).toBe(404);
    expect((await patch(ctx.server, `/api/bots/${bot.id}`, { name: "  " })).status).toBe(400);
  });

  it("creates default SOUL.md and MEMORY.md files, edits them on disk and rejects other names", async () => {
    const { bot } = await makeBot();
    const files = await get(ctx.server, `/api/bots/${bot.id}/files`);
    expect(files.status).toBe(200);
    expect(files.body.files.map((file: any) => file.name)).toEqual(["SOUL.md", "MEMORY.md"]);
    expect(files.body.files[0].content).toContain("# Soul");
    const soulPath = path.join(ctx.home, "bots", bot.id, "SOUL.md");
    expect(fs.existsSync(soulPath)).toBe(true);
    const saved = await put(ctx.server, `/api/bots/${bot.id}/files/SOUL.md`, { content: "# Soul\n\nBe brief.\n" });
    expect(saved.status).toBe(200);
    expect(saved.body.content).toBe("# Soul\n\nBe brief.\n");
    expect(fs.readFileSync(soulPath, "utf8")).toBe("# Soul\n\nBe brief.\n");
    const lower = await get(ctx.server, `/api/bots/${bot.id}/files/soul.md`);
    expect(lower.body.content).toBe("# Soul\n\nBe brief.\n");
    const badName = await get(ctx.server, `/api/bots/${bot.id}/files/AGENTS.md`);
    expect(badName.status).toBe(400);
    expect((await put(ctx.server, `/api/bots/${bot.id}/files/TRAIN.md`, { content: "x" })).status).toBe(400);
    expect((await put(ctx.server, `/api/bots/${bot.id}/files/SOUL.md`, { content: 42 })).status).toBe(400);
    expect((await put(ctx.server, `/api/bots/${bot.id}/files/SOUL.md`, { content: "x".repeat(100_001) })).status).toBe(413);
    expect((await get(ctx.server, "/api/bots/bot_missing/files")).status).toBe(404);
    expect((await get(ctx.server, `/api/bots/bot_missing/files/SOUL.md`)).status).toBe(404);
  });

  it("deletes a bot and its Markdown folder", async () => {
    const { bot } = await makeBot();
    const dir = path.join(ctx.home, "bots", bot.id);
    expect(fs.existsSync(dir)).toBe(true);
    expect((await del(ctx.server, `/api/bots/${bot.id}`)).status).toBe(200);
    expect(fs.existsSync(dir)).toBe(false);
    expect((await get(ctx.server, `/api/bots/${bot.id}/files`)).status).toBe(404);
    expect((await del(ctx.server, "/api/bots/bot_missing")).status).toBe(404);
  });

  it("runs a bot by hand, uses SOUL.md and MEMORY.md, and finishes honestly without a PR", async () => {
    const { bot } = await makeBot({ autoPr: true });
    await put(ctx.server, `/api/bots/${bot.id}/files/SOUL.md`, { content: "# Soul\n\nAlways answer in one line.\n" });
    const started = await post(ctx.server, `/api/bots/${bot.id}/run`, { task: "Add a bot note [file=bot.txt] [content=from bot]" });
    expect(started.status).toBe(202);
    expect(started.body.run).toMatchObject({ bot_id: bot.id, trigger: "manual" });
    expect(["running", "completed"]).toContain(started.body.run.status);
    expect(started.body.run.workspace_id).toBe(started.body.workspace_id);
    expect(started.body.workspace_id).toBeTruthy();
    const finished = await waitForRun(ctx.server, started.body.run.id, (run) => run.status !== "running");
    expect(finished.status).toBe("completed");
    expect(finished.note).toContain("PR not opened");
    const workspace = await waitForWorkspace(ctx.server, started.body.workspace_id, ["review"]);
    expect(workspace.source).toBe("bot");
    expect(workspace.title).toBe("Add a bot note [file=bot.txt] [content=from bot]");
    const detail = await get(ctx.server, `/api/workspaces/${workspace.id}`);
    const session = await get(ctx.server, `/api/sessions/${detail.body.sessions[0].id}`);
    const prompt = session.body.messages.find((message: any) => message.role === "user").content;
    expect(prompt).toContain("## SOUL.md");
    expect(prompt).toContain("Always answer in one line.");
    expect(prompt).toContain("## MEMORY.md");
    expect(prompt).toContain("## Task");
    const memory = await get(ctx.server, `/api/bots/${bot.id}/files/MEMORY.md`);
    expect(memory.body.content).toContain("ready for review, PR not opened");
    const runs = await get(ctx.server, `/api/bots/${bot.id}/runs`);
    expect(runs.body.runs.map((run: any) => run.id)).toContain(started.body.run.id);
  });

  it("reports no-change runs and honors autoPr=false", async () => {
    const { bot } = await makeBot({ name: "No PR", autoPr: false });
    const noChange = await post(ctx.server, `/api/bots/${bot.id}/run`, { task: "Just look [nochange]" });
    const finishedNoChange = await waitForRun(ctx.server, noChange.body.run.id, (run) => run.status !== "running");
    expect(finishedNoChange).toMatchObject({ status: "completed", note: "Agent finished with no file changes." });
    const withChange = await post(ctx.server, `/api/bots/${bot.id}/run`, { task: "Change something [file=auto.txt] [content=auto]" });
    const finishedChange = await waitForRun(ctx.server, withChange.body.run.id, (run) => run.status !== "running");
    expect(finishedChange.status).toBe("completed");
    expect(finishedChange.note).toContain("Auto PR is off");
    expect(finishedChange.pr_url).toBeNull();
  });

  it("records failed runs when the agent fails", async () => {
    const { bot } = await makeBot({ autoPr: false });
    const failedRun = await post(ctx.server, `/api/bots/${bot.id}/run`, { task: "Break [fail]" });
    const finished = await waitForRun(ctx.server, failedRun.body.run.id, (run) => run.status !== "running");
    expect(finished.status).toBe("failed");
    expect(finished.error).toContain("code 3");
  });

  it("records needs_input runs when the agent asks a question", async () => {
    const { bot } = await makeBot({ autoPr: false });
    const asking = await post(ctx.server, `/api/bots/${bot.id}/run`, { task: "[ask]" });
    const finished = await waitForRun(ctx.server, asking.body.run.id, (run) => run.status !== "running");
    expect(finished.status).toBe("needs_input");
    expect(finished.note).toContain("API key");
  });

  it("validates manual bot runs", async () => {
    const { bot } = await makeBot();
    expect((await post(ctx.server, `/api/bots/${bot.id}/run`, { task: "  " })).status).toBe(400);
    expect((await post(ctx.server, `/api/bots/${bot.id}/run`, {})).status).toBe(400);
    expect((await post(ctx.server, "/api/bots/bot_missing/run", { task: "x" })).status).toBe(404);
    expect((await get(ctx.server, "/api/bots/bot_missing/runs")).status).toBe(404);
  });

  it("opens a pull request through the workspace integration when a token and GitHub remote exist", async () => {
    const real = ctx.server.workspaces.integrations!;
    const pushes: { repoPath: string; branch: string }[] = [];
    const pullRequests: any[] = [];
    ctx.server.workspaces.integrations = {
      getSetting: (key) => real.getSetting(key),
      pushBranch: async (repoPath, branch) => {
        pushes.push({ repoPath, branch });
      },
      openPullRequest: async (input) => {
        pullRequests.push(input);
        return { url: "https://github.com/acme/demo/pull/12", number: 12 };
      },
      failingChecks: (workspace) => real.failingChecks(workspace),
      pullRequestComments: (workspace) => real.pullRequestComments(workspace),
    };
    await put(ctx.server, "/api/settings", { githubToken: "ghp_test_token" });
    const { bot } = await makeBot({ autoPr: true, name: "PR bot" });
    const started = await post(ctx.server, `/api/bots/${bot.id}/run`, { task: "Open a PR [file=pr.txt] [content=pr content]" });
    const finished = await waitForRun(ctx.server, started.body.run.id, (run) => run.status !== "running");
    expect(finished.status).toBe("completed");
    expect(finished.pr_url).toBe("https://github.com/acme/demo/pull/12");
    expect(finished.note).toContain("Pull request opened.");
    expect(pushes).toHaveLength(1);
    expect(pullRequests).toHaveLength(1);
    expect(pullRequests[0]).toMatchObject({ owner: "acme", repo: "demo", head: pushes[0]!.branch, base: "main", token: "ghp_test_token" });
    expect(pushes[0]!.branch).toMatch(/^berth\//);
    const workspace = await waitForWorkspace(ctx.server, started.body.workspace_id, ["review"]);
    expect(workspace.pr_url).toBe("https://github.com/acme/demo/pull/12");
    expect(workspace.pr_number).toBe(12);
    const memory = await get(ctx.server, `/api/bots/${bot.id}/files/MEMORY.md`);
    expect(memory.body.content).toContain("https://github.com/acme/demo/pull/12");
  });

  it("deletes bot run history, automations and automation runs with a bot", async () => {
    const { bot } = await makeBot();
    const started = await post(ctx.server, `/api/bots/${bot.id}/run`, { task: "[file=bot-one.txt] [content=from bot]" });
    expect(started.status).toBe(202);
    const botRun = await waitForRun(ctx.server, started.body.run.id, (run) => run.status !== "running");
    expect(botRun.status).toBe("completed");
    const automation = await post(ctx.server, "/api/automations", { name: "Bot hook", botId: bot.id, kind: "trigger", event: "webhook", prompt: "Handle it" });
    const automationRun = await post(ctx.server, `/api/automations/${automation.body.automation.id}/run`, { summary: "Manual", payload: "{}" });
    expect(automationRun.status).toBe(202);
    await waitFor(async () => (await get(ctx.server, "/api/bots")).body.runs as any[], (runs) => runs.filter((run) => run.bot_id === bot.id && run.id !== botRun.id).every((run) => run.status !== "running"), {
      label: "second bot run",
    });
    expect((await del(ctx.server, `/api/bots/${bot.id}`)).status).toBe(200);
    const after = await get(ctx.server, "/api/bots");
    expect(after.body.bots).toEqual([]);
    expect(after.body.runs).toEqual([]);
    const automations = await get(ctx.server, "/api/automations");
    expect(automations.body.automations).toEqual([]);
    expect(automations.body.runs).toEqual([]);
    expect(fs.existsSync(path.join(ctx.server.config.botsDir, bot.id))).toBe(false);
  });

  it("blocks manual runs of a paused bot, skips its schedules, and resumes cleanly", async () => {
    const { bot } = await makeBot();
    const paused = await patch(ctx.server, `/api/bots/${bot.id}`, { enabled: false });
    expect(paused.status).toBe(200);
    expect(paused.body.bot.enabled).toBe(0);
    const blocked = await post(ctx.server, `/api/bots/${bot.id}/run`, { task: "Should not start" });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatch(/paused/);
    const schedule = await post(ctx.server, "/api/automations", { name: "Weekdays 9", botId: bot.id, kind: "schedule", cron: "0 9 * * 1-5", prompt: "Morning check" });
    expect(await ctx.server.automations.tick(new Date(2026, 0, 5, 9, 0, 0))).toBe(0);
    const resumed = await patch(ctx.server, `/api/bots/${bot.id}`, { enabled: true });
    expect(resumed.body.bot.enabled).toBe(1);
    expect(await ctx.server.automations.tick(new Date(2026, 0, 6, 9, 0, 0))).toBe(1);
    const runs = (await get(ctx.server, `/api/automations/${schedule.body.automation.id}/runs`)).body.runs;
    expect(runs).toHaveLength(1);
    await waitForWorkspace(ctx.server, runs[0].workspace_id, ["review"]);
  });

  it("rejects generic webhooks for bots configured for another provider", async () => {
    const { bot, secret } = await makeBot({ provider: "slack", webhookSecret: "slack-secret" });
    const body = JSON.stringify({ text: "hello" });
    const response = await request(ctx.server, "POST", `/api/webhooks/generic/${bot.id}`, body, {
      "content-type": "application/json",
      "x-berth-signature": hmacHex(secret, body),
    });
    expect(response.status).toBe(404);
    expect(response.body.error).toMatch(/Generic webhook/);
  });

  it("finishes automation runs with the settled bot run status", async () => {
    const { bot } = await makeBot({ autoPr: false });
    const completedAutomation = await post(ctx.server, "/api/automations", { name: "Complete run", botId: bot.id, kind: "trigger", event: "webhook", prompt: "Change a file [file=auto-done.txt] [content=done]" });
    const completedRun = await post(ctx.server, `/api/automations/${completedAutomation.body.automation.id}/run`, { summary: "Go", payload: "{}" });
    expect(completedRun.status).toBe(202);
    const settledCompleted = await waitFor(
      () => get(ctx.server, `/api/automations/${completedAutomation.body.automation.id}/runs`),
      (result) => result.body.runs[0]?.status === "completed",
      { timeout: 15_000, label: "completed automation run" },
    );
    expect(settledCompleted.body.runs[0]).toMatchObject({ status: "completed" });

    const askAutomation = await post(ctx.server, "/api/automations", { name: "Ask run", botId: bot.id, kind: "trigger", event: "webhook", prompt: "Please [ask]" });
    const askRun = await post(ctx.server, `/api/automations/${askAutomation.body.automation.id}/run`, { summary: "Go", payload: "{}" });
    expect(askRun.status).toBe(202);
    const settledAsk = await waitFor(
      () => get(ctx.server, `/api/automations/${askAutomation.body.automation.id}/runs`),
      (result) => result.body.runs[0]?.status === "needs_input",
      { timeout: 15_000, label: "needs-input automation run" },
    );
    expect(settledAsk.body.runs[0]).toMatchObject({ status: "needs_input" });
  });

  it("removes bots, automations, runs and bot folders when a project is deleted", async () => {
    const { bot } = await makeBot();
    const started = await post(ctx.server, `/api/bots/${bot.id}/run`, { task: "[file=project-cascade.txt] [content=cascade]" });
    const botRun = await waitForRun(ctx.server, started.body.run.id, (run) => run.status !== "running");
    expect(botRun.status).toBe("completed");
    await post(ctx.server, "/api/automations", { name: "Cascade hook", botId: bot.id, kind: "trigger", event: "webhook", prompt: "Run" });
    const workspaceId = started.body.run.workspace_id;
    expect(workspaceId).toBeTruthy();
    await waitForWorkspace(ctx.server, workspaceId, ["review"]);
    const kept = await post(ctx.server, `/api/workspaces/${workspaceId}/keep`, { mode: "branch" });
    expect(kept.status).toBe(200);
    expect((await del(ctx.server, `/api/projects/${project.id}`)).status).toBe(200);
    expect((await get(ctx.server, "/api/bots")).body).toEqual({ bots: [], runs: [] });
    expect((await get(ctx.server, "/api/automations")).body).toEqual({ automations: [], runs: [] });
    expect((await get(ctx.server, "/api/workspaces")).body.workspaces).toEqual([]);
    expect(fs.existsSync(path.join(ctx.server.config.botsDir, bot.id))).toBe(false);
  });
});

describe("bot webhooks", () => {
  let ctx: TestServer;
  let project: any;
  beforeEach(async () => {
    ctx = await setupServer();
    project = await createProject(ctx.server, ctx.repo);
  });
  afterEach(async () => {
    await ctx.close();
  });

  async function makeBot(provider: string, overrides: Record<string, unknown> = {}): Promise<{ bot: any; secret: string }> {
    const response = await post(ctx.server, "/api/bots", { name: `${provider} bot`, projectId: project.id, provider, webhookSecret: "hook-secret", ...overrides });
    expect(response.status).toBe(201);
    return { bot: response.body.bot, secret: response.body.webhookSecret };
  }

  async function sendWebhook(provider: string, botId: string, body: unknown, headers: Record<string, string>): Promise<any> {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    return request(ctx.server, "POST", `/api/webhooks/${provider}/${botId}`, raw, { "content-type": "application/json", ...headers });
  }

  it("rejects generic webhooks with a missing or invalid signature", async () => {
    const { bot } = await makeBot("generic");
    const body = JSON.stringify({ task: "fix it" });
    const missing = await sendWebhook("generic", bot.id, body, {});
    expect(missing.status).toBe(401);
    expect(missing.body.error).toMatch(/Invalid webhook signature/);
    const wrong = await sendWebhook("generic", bot.id, body, { "x-berth-signature": "sha256=" + "0".repeat(64) });
    expect(wrong.status).toBe(401);
    expect((await sendWebhook("generic", "bot_missing", body, { "x-berth-signature": hmacHex("x", body) })).status).toBe(404);
  });

  it("accepts signed generic webhooks and starts a bot run", async () => {
    const { bot, secret } = await makeBot("generic", { autoPr: false });
    const body = JSON.stringify({ task: "@berth tidy the readme", number: 7 });
    for (const header of [hmacHex(secret, body), githubSignature(secret, body)]) {
      const response = await sendWebhook("generic", bot.id, body, { "x-berth-signature": header });
      expect(response.status).toBe(202);
      expect(response.body).toEqual({ accepted: true, triggers: 0 });
    }
    const runs = await waitFor(
      async () => (await get(ctx.server, "/api/bots")).body.runs as any[],
      (list) => list.length === 2 && list.every((run) => run.status !== "running"),
      { label: "two generic webhook runs" },
    );
    expect(runs.every((run) => run.trigger === "webhook")).toBe(true);
    const workspaces = (await get(ctx.server, "/api/workspaces")).body.workspaces;
    const started = workspaces.find((workspace: any) => workspace.id === runs[0].workspace_id)!;
    expect(started.task).toBe("tidy the readme");
    expect(started.title).toBe("tidy the readme");
  });

  it("turns a generic payload without a task into a run that includes the payload as context", async () => {
    const { bot, secret } = await makeBot("generic", { autoPr: false });
    const body = JSON.stringify({ alert: "disk almost full", host: "db-1" });
    const response = await sendWebhook("generic", bot.id, body, { "x-berth-signature": hmacHex(secret, body) });
    expect(response.status).toBe(202);
    const runs = await waitFor(async () => (await get(ctx.server, "/api/bots")).body.runs as any[], (list) => list.length === 1 && list[0].status !== "running", { label: "payload run" });
    const workspace = await waitForWorkspace(ctx.server, runs[0].workspace_id, ["review"]);
    expect(workspace.task).toContain("Handle this webhook payload:");
    const detail = await get(ctx.server, `/api/workspaces/${workspace.id}`);
    const session = await get(ctx.server, `/api/sessions/${detail.body.sessions[0].id}`);
    expect(session.body.messages[0].content).toContain("disk almost full");
    expect(session.body.messages[0].content).toContain("## Trigger context");
  });

  it("preserves the raw body of a text/plain generic webhook", async () => {
    const { bot, secret } = await makeBot("generic", { autoPr: false });
    const body = "ship the release notes";
    const response = await request(ctx.server, "POST", `/api/webhooks/generic/${bot.id}`, body, {
      "content-type": "text/plain",
      "x-berth-signature": hmacHex(secret, body),
    });
    expect(response.status).toBe(202);
    const runs = await waitFor(
      async () => (await get(ctx.server, "/api/bots")).body.runs as any[],
      (list) => list.length === 1 && list[0].status !== "running",
      { label: "text/plain webhook run" },
    );
    const workspace = await waitForWorkspace(ctx.server, runs[0].workspace_id, ["review"]);
    expect(workspace.task).toBe("ship the release notes");
  });

  it("rejects a disabled bot with accepted=false and starts no run", async () => {
    const { bot, secret } = await makeBot("generic", { enabled: false });
    const body = JSON.stringify({ task: "ignored" });
    const response = await sendWebhook("generic", bot.id, body, { "x-berth-signature": hmacHex(secret, body) });
    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: false, reason: "bot disabled" });
    expect((await get(ctx.server, "/api/bots")).body.runs).toEqual([]);
  });

  it("returns 404 when a Slack webhook hits a non-Slack bot", async () => {
    const { bot } = await makeBot("generic");
    const response = await sendWebhook("slack", bot.id, { type: "url_verification", challenge: "x" }, {});
    expect(response.status).toBe(404);
    expect(response.body.error).toMatch(/Slack webhook is not configured/);
  });

  it("handles Slack challenges, retries, slash commands and signature failures", async () => {
    const { bot, secret } = await makeBot("slack", { autoPr: false });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const sign = (body: string, ts = timestamp): string => slackSignature(secret, ts, body);

    const challengeBody = JSON.stringify({ type: "url_verification", challenge: "chal-1" });
    const challenge = await sendWebhook("slack", bot.id, challengeBody, { "x-slack-request-timestamp": timestamp, "x-slack-signature": sign(challengeBody) });
    expect(challenge.status).toBe(200);
    expect(challenge.body).toEqual({ challenge: "chal-1" });

    const badSig = await sendWebhook("slack", bot.id, challengeBody, { "x-slack-request-timestamp": timestamp, "x-slack-signature": "v0=bad" });
    expect(badSig.status).toBe(401);
    expect(badSig.body.error).toMatch(/Invalid Slack signature/);
    const staleTs = "1600000000";
    const stale = await sendWebhook("slack", bot.id, challengeBody, { "x-slack-request-timestamp": staleTs, "x-slack-signature": sign(challengeBody, staleTs) });
    expect(stale.status).toBe(401);

    const retryBody = JSON.stringify({ command: "/berth", text: "fix it", user_id: "U1" });
    const retry = await sendWebhook("slack", bot.id, retryBody, { "x-slack-request-timestamp": timestamp, "x-slack-signature": sign(retryBody), "x-slack-retry-num": "1" });
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ ok: true, ignored: "retry" });

    const commandBody = JSON.stringify({ command: "/berth", text: "<@U1>  update docs", user_id: "U1" });
    const command = await sendWebhook("slack", bot.id, commandBody, { "x-slack-request-timestamp": timestamp, "x-slack-signature": sign(commandBody) });
    expect(command.status).toBe(202);
    expect(command.body).toEqual({ accepted: true });

    const mentionBody = JSON.stringify({ event: { type: "app_mention", text: "<@B1> add a changelog entry", user: "U2" } });
    const mention = await sendWebhook("slack", bot.id, mentionBody, { "x-slack-request-timestamp": timestamp, "x-slack-signature": sign(mentionBody) });
    expect(mention.status).toBe(202);

    const ignoredBody = JSON.stringify({ event: { type: "reaction_added", text: "x" } });
    const ignored = await sendWebhook("slack", bot.id, ignoredBody, { "x-slack-request-timestamp": timestamp, "x-slack-signature": sign(ignoredBody) });
    expect(ignored.status).toBe(200);
    expect(ignored.body).toEqual({ ok: true, ignored: true });

    const runs = await waitFor(async () => (await get(ctx.server, "/api/bots")).body.runs as any[], (list) => list.length === 2 && list.every((run) => run.status !== "running"), {
      label: "slack runs",
    });
    expect(runs.every((run) => run.trigger === "slack")).toBe(true);
    const tasks = (await get(ctx.server, "/api/workspaces")).body.workspaces.map((workspace: any) => workspace.task);
    expect(tasks).toEqual(expect.arrayContaining(["update docs", "add a changelog entry"]));
  });

  it("verifies Linear signatures and starts runs from issue and comment payloads", async () => {
    const { bot, secret } = await makeBot("linear", { autoPr: false });
    const payload = JSON.stringify({ type: "Issue", data: { title: "Fix flaky test", description: "It fails on CI." } });
    const bad = await sendWebhook("linear", bot.id, payload, { "linear-signature": "deadbeef" });
    expect(bad.status).toBe(401);
    expect(bad.body.error).toMatch(/Invalid Linear signature/);
    const good = await sendWebhook("linear", bot.id, payload, { "linear-signature": hmacHex(secret, payload) });
    expect(good.status).toBe(202);
    expect(good.body).toEqual({ accepted: true });
    const comment = JSON.stringify({ type: "Comment", data: { body: "@berth add a regression test" } });
    const commentResponse = await sendWebhook("linear", bot.id, comment, { "linear-signature": `sha256=${hmacHex(secret, comment)}` });
    expect(commentResponse.status).toBe(202);
    const ignored = JSON.stringify({ type: "Project", data: {} });
    const ignoredResponse = await sendWebhook("linear", bot.id, ignored, { "linear-signature": hmacHex(secret, ignored) });
    expect(ignoredResponse.status).toBe(200);
    expect(ignoredResponse.body).toEqual({ ok: true, ignored: true });
    const runs = await waitFor(async () => (await get(ctx.server, "/api/bots")).body.runs as any[], (list) => list.length === 2 && list.every((run) => run.status !== "running"), {
      label: "linear runs",
    });
    const workspaces = (await get(ctx.server, "/api/workspaces")).body.workspaces;
    const tasks = workspaces.map((workspace: any) => workspace.task);
    expect(tasks).toContain("Fix flaky test\n\nIt fails on CI.");
    expect(tasks).toContain("add a regression test");
    expect(runs.every((run) => run.trigger === "linear")).toBe(true);
  });

  it("verifies GitHub signatures and starts runs from opened issues and bot mentions", async () => {
    const { bot, secret } = await makeBot("github", { autoPr: false });
    const issueBody = JSON.stringify({ action: "opened", issue: { number: 5, title: "Crash on start", body: "Steps here" } });
    const headers = { "x-github-event": "issues", "x-hub-signature-256": githubSignature(secret, issueBody) };
    const bad = await sendWebhook("github", bot.id, issueBody, { "x-github-event": "issues", "x-hub-signature-256": "sha256=bad" });
    expect(bad.status).toBe(401);
    expect(bad.body.error).toMatch(/Invalid GitHub signature/);
    const opened = await sendWebhook("github", bot.id, issueBody, headers);
    expect(opened.status).toBe(202);
    expect(opened.body).toEqual({ accepted: true, triggers: 0 });
    const editedBody = JSON.stringify({ action: "edited", issue: { number: 5, title: "Crash on start", body: "Steps here" } });
    const edited = await sendWebhook("github", bot.id, editedBody, { "x-github-event": "issues", "x-hub-signature-256": githubSignature(secret, editedBody) });
    expect(edited.status).toBe(202);
    const commentBody = JSON.stringify({ action: "created", comment: { body: "@berth add logs" }, issue: { title: "Crash on start" } });
    const comment = await sendWebhook("github", bot.id, commentBody, { "x-github-event": "issue_comment", "x-hub-signature-256": githubSignature(secret, commentBody) });
    expect(comment.status).toBe(202);
    const runs = await waitFor(async () => (await get(ctx.server, "/api/bots")).body.runs as any[], (list) => list.length === 2 && list.every((run) => run.status !== "running"), {
      label: "github runs",
    });
    expect(runs.every((run) => run.trigger === "github")).toBe(true);
    const tasks = (await get(ctx.server, "/api/workspaces")).body.workspaces.map((workspace: any) => workspace.task);
    expect(tasks).toContain("Crash on start\n\nSteps here");
    expect(tasks).toContain("add logs\n\nIssue: Crash on start");
  });

  it("starts pr_opened and check_failed trigger automations from GitHub events", async () => {
    const { bot, secret } = await makeBot("github", { autoPr: false });
    const prTrigger = await post(ctx.server, "/api/automations", { name: "Review PR", botId: bot.id, kind: "trigger", event: "pr_opened", prompt: "Review PR: {{summary}}" });
    expect(prTrigger.status).toBe(201);
    const checkTrigger = await post(ctx.server, "/api/automations", { name: "Fix checks", botId: bot.id, kind: "trigger", event: "check_failed", prompt: "Fix failing check: {{summary}}" });
    expect(checkTrigger.status).toBe(201);

    const prBody = JSON.stringify({ action: "opened", pull_request: { number: 7, title: "Add widget" } });
    const pr = await sendWebhook("github", bot.id, prBody, { "x-github-event": "pull_request", "x-hub-signature-256": githubSignature(secret, prBody) });
    expect(pr.status).toBe(202);
    expect(pr.body).toEqual({ accepted: true, triggers: 1 });

    const failedCheck = JSON.stringify({ action: "completed", check_run: { name: "build", conclusion: "failure" } });
    const failed = await sendWebhook("github", bot.id, failedCheck, { "x-github-event": "check_run", "x-hub-signature-256": githubSignature(secret, failedCheck) });
    expect(failed.body).toEqual({ accepted: true, triggers: 1 });

    const passedCheck = JSON.stringify({ action: "completed", check_run: { name: "build", conclusion: "success" } });
    const passed = await sendWebhook("github", bot.id, passedCheck, { "x-github-event": "check_run", "x-hub-signature-256": githubSignature(secret, passedCheck) });
    expect(passed.body).toEqual({ accepted: true, triggers: 0 });

    const automations = (await get(ctx.server, "/api/automations")).body;
    expect(automations.automations).toHaveLength(2);
    expect(automations.runs).toHaveLength(2);
    const prAutomation = automations.automations.find((entry: any) => entry.id === prTrigger.body.automation.id);
    const checkAutomation = automations.automations.find((entry: any) => entry.id === checkTrigger.body.automation.id);
    expect(prAutomation.last_run_at).toBeTruthy();
    expect(checkAutomation.last_run_at).toBeTruthy();
    const prRun = automations.runs.find((run: any) => run.automation_id === prAutomation.id);
    expect(prRun.workspace_id).toBeTruthy();
    const workspace = await waitForWorkspace(ctx.server, prRun.workspace_id, ["review"]);
    expect(workspace.task).toBe("Review PR: Pull request #7 opened: Add widget");
    const checkRun = automations.runs.find((run: any) => run.automation_id === checkAutomation.id);
    const checkWorkspace = await waitForWorkspace(ctx.server, checkRun.workspace_id, ["review"]);
    expect(checkWorkspace.task).toContain("Check \"build\" failed with conclusion failure.");
    const runs = await waitFor(async () => (await get(ctx.server, "/api/bots")).body.runs as any[], (list) => list.length === 2 && list.every((run) => run.status !== "running"), {
      label: "trigger bot runs",
    });
    expect(runs.map((run) => run.trigger).sort()).toEqual(["automation:Fix checks", "automation:Review PR"]);
  });

  it("ignores GitHub pull_request events when no trigger is configured", async () => {
    const { bot, secret } = await makeBot("github", { autoPr: false });
    const body = JSON.stringify({ action: "opened", pull_request: { number: 3, title: "No triggers" } });
    const response = await sendWebhook("github", bot.id, body, { "x-github-event": "pull_request", "x-hub-signature-256": githubSignature(secret, body) });
    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: true, triggers: 0 });
    expect((await get(ctx.server, "/api/bots")).body.runs).toEqual([]);
  });
});

describe("automations", () => {
  let ctx: TestServer;
  let project: any;
  let bot: any;
  beforeEach(async () => {
    ctx = await setupServer();
    project = await createProject(ctx.server, ctx.repo);
    const created = await post(ctx.server, "/api/bots", { name: "Auto bot", projectId: project.id, provider: "generic", webhookSecret: "hook-secret", autoPr: false });
    bot = created.body.bot;
  });
  afterEach(async () => {
    await ctx.close();
  });

  it("creates schedule and trigger automations with validation", async () => {
    const schedule = await post(ctx.server, "/api/automations", { name: "Weekday morning", botId: bot.id, kind: "schedule", cron: "0 9 * * 1-5", prompt: "Check the repo." });
    expect(schedule.status).toBe(201);
    expect(schedule.body.webhookSecret).toBeNull();
    expect(schedule.body.automation).toMatchObject({ name: "Weekday morning", kind: "schedule", cron: "0 9 * * 1-5", event: null, enabled: 1, has_webhook_secret: false, last_run_at: null });
    expect(schedule.body.automation).not.toHaveProperty("webhook_secret");

    const trigger = await post(ctx.server, "/api/automations", { name: "On webhook", botId: bot.id, kind: "trigger", event: "webhook", prompt: "Handle {{payload}}" });
    expect(trigger.status).toBe(201);
    expect(trigger.body.webhookSecret).toMatch(/^[0-9a-f]{48}$/);
    expect(trigger.body.automation).toMatchObject({ kind: "trigger", event: "webhook", cron: null, has_webhook_secret: true });

    expect((await post(ctx.server, "/api/automations", { name: "Bad cron", botId: bot.id, kind: "schedule", cron: "0 9 * *", prompt: "x" })).status).toBe(400);
    expect((await post(ctx.server, "/api/automations", { name: "No prompt", botId: bot.id, kind: "schedule", cron: "0 9 * * 1-5" })).status).toBe(400);
    expect((await post(ctx.server, "/api/automations", { name: "Bad event", botId: bot.id, kind: "trigger", event: "push", prompt: "x" })).status).toBe(400);
    expect((await post(ctx.server, "/api/automations", { name: "Bad kind", botId: bot.id, kind: "later", prompt: "x" })).status).toBe(400);
    expect((await post(ctx.server, "/api/automations", { name: "Missing bot", botId: "bot_missing", kind: "schedule", cron: "* * * * *", prompt: "x" })).status).toBe(404);
    expect((await post(ctx.server, "/api/automations", { botId: bot.id, kind: "schedule", cron: "* * * * *", prompt: "x" })).status).toBe(400);
  });

  it("updates and deletes automations and returns runs", async () => {
    const created = await post(ctx.server, "/api/automations", { name: "One", botId: bot.id, kind: "schedule", cron: "0 9 * * 1-5", prompt: "First" });
    const id = created.body.automation.id;
    const updated = await patch(ctx.server, `/api/automations/${id}`, { name: "Two", prompt: "Second", cron: "*/5 * * * *", enabled: false });
    expect(updated.status).toBe(200);
    expect(updated.body.automation).toMatchObject({ name: "Two", prompt: "Second", cron: "*/5 * * * *", enabled: 0 });
    expect((await patch(ctx.server, `/api/automations/${id}`, { cron: "bad" })).status).toBe(400);
    expect((await patch(ctx.server, `/api/automations/${id}`, { prompt: "  " })).status).toBe(400);
    expect((await patch(ctx.server, "/api/automations/auto_missing", { name: "x" })).status).toBe(404);
    expect((await get(ctx.server, `/api/automations/${id}/runs`)).body.runs).toEqual([]);
    expect((await get(ctx.server, "/api/automations/auto_missing/runs")).status).toBe(404);
    expect((await del(ctx.server, `/api/automations/${id}`)).status).toBe(200);
    expect((await del(ctx.server, `/api/automations/${id}`)).status).toBe(404);
    expect((await get(ctx.server, "/api/automations")).body.automations).toEqual([]);
  });

  it("tick starts matching schedules once per minute and skips disabled or non-matching ones", async () => {
    const schedule = await post(ctx.server, "/api/automations", { name: "Weekdays 9", botId: bot.id, kind: "schedule", cron: "0 9 * * 1-5", prompt: "Morning check" });
    await post(ctx.server, "/api/automations", { name: "Disabled", botId: bot.id, kind: "schedule", cron: "0 9 * * 1-5", prompt: "Never", enabled: false });
    const id = schedule.body.automation.id;
    const mondayNine = new Date(2026, 0, 5, 9, 0, 0);
    expect(await ctx.server.automations.tick(mondayNine)).toBe(1);
    expect(await ctx.server.automations.tick(mondayNine)).toBe(0);
    expect(await ctx.server.automations.tick(new Date(2026, 0, 5, 9, 1, 0))).toBe(0);
    expect(await ctx.server.automations.tick(new Date(2026, 0, 10, 9, 0, 0))).toBe(0);
    expect(await ctx.server.automations.tick(new Date(2026, 0, 6, 9, 0, 0))).toBe(1);
    const row = ctx.server.store.getAutomation(id)!;
    expect(row.last_minute_key).toBe("2026-01-06T09:00");
    expect(row.last_run_at).toBeTruthy();
    const runs = (await get(ctx.server, `/api/automations/${id}/runs`)).body.runs;
    expect(runs).toHaveLength(2);
    expect(runs.every((run: any) => run.workspace_id)).toBe(true);
    const workspaces = (await get(ctx.server, "/api/workspaces")).body.workspaces;
    expect(workspaces).toHaveLength(2);
    expect(workspaces.every((workspace: any) => workspace.task === "Morning check")).toBe(true);
    await waitFor(async () => (await get(ctx.server, "/api/bots")).body.runs as any[], (list) => list.length === 2 && list.every((run) => run.status !== "running"), {
      label: "scheduled bot runs",
    });
  });

  it("runs an automation manually with interpolated context", async () => {
    const created = await post(ctx.server, "/api/automations", {
      name: "Manual",
      botId: bot.id,
      kind: "trigger",
      event: "webhook",
      prompt: "Handle {{event}}: {{summary}}\n{{payload}}",
    });
    const id = created.body.automation.id;
    const response = await post(ctx.server, `/api/automations/${id}/run`, { summary: "Clicked by hand", payload: "extra data" });
    expect(response.status).toBe(202);
    expect(response.body.run.automation_id).toBe(id);
    expect(response.body.run.workspace_id).toBeTruthy();
    const workspace = await waitForWorkspace(ctx.server, response.body.run.workspace_id, ["review"]);
    expect(workspace.task).toBe("Handle webhook: Clicked by hand\nextra data");
    expect(response.body.automation.last_run_at).toBeTruthy();
    expect((await post(ctx.server, "/api/automations/auto_missing/run", {})).status).toBe(404);
    await waitFor(async () => (await get(ctx.server, "/api/bots")).body.runs as any[], (list) => list.length === 1 && list[0].status !== "running", { label: "manual automation run" });
  });

  it("dispatches a generic webhook into a matching webhook trigger and accepts the trigger's own signing secret", async () => {
    const created = await post(ctx.server, "/api/automations", { name: "Hook trigger", botId: bot.id, kind: "trigger", event: "webhook", prompt: "Webhook {{event}} {{summary}}\n{{payload}}" });
    const triggerSecret = created.body.webhookSecret as string;
    expect(triggerSecret).toBeTruthy();
    expect(triggerSecret).not.toBe("hook-secret");
    // A wrong signature and an unknown bot secret are both rejected.
    const probe = JSON.stringify({ task: "nope" });
    expect(
      (
        await request(ctx.server, "POST", `/api/webhooks/generic/${bot.id}`, probe, {
          "content-type": "application/json",
          "x-berth-signature": hmacHex("not-a-real-secret", probe),
        })
      ).status,
    ).toBe(401);
    // The bot's own secret still works for direct bot runs.
    const wrongForTrigger = JSON.stringify({ task: "direct" });
    expect(
      (
        await request(ctx.server, "POST", `/api/webhooks/generic/${bot.id}`, wrongForTrigger, {
          "content-type": "application/json",
          "x-berth-signature": hmacHex("not-the-bot-secret", wrongForTrigger),
        })
      ).status,
    ).toBe(401);
    const body = JSON.stringify({ task: "do it", number: 5 });
    const response = await request(ctx.server, "POST", `/api/webhooks/generic/${bot.id}`, body, {
      "content-type": "application/json",
      "x-berth-signature": hmacHex(triggerSecret, body),
    });
    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: true, triggers: 1 });
    const automations = (await get(ctx.server, "/api/automations")).body;
    expect(automations.runs).toHaveLength(1);
    expect(automations.runs[0].workspace_id).toBeTruthy();
    const workspace = await waitForWorkspace(ctx.server, automations.runs[0].workspace_id, ["review"]);
    expect(workspace.task).toContain("Webhook webhook Generic webhook received.");
    expect(workspace.task).toContain('"number": 5');
    const botRuns = await waitFor(async () => (await get(ctx.server, "/api/bots")).body.runs as any[], (list) => list.length === 1 && list[0].status !== "running", {
      label: "webhook trigger bot run",
    });
    expect(botRuns[0].trigger).toBe("automation:Hook trigger");
  });

  it("rejects signatures made with the secret of a disabled webhook trigger", async () => {
    const created = await post(ctx.server, "/api/automations", {
      name: "Paused trigger",
      botId: bot.id,
      kind: "trigger",
      event: "webhook",
      prompt: "Should not run",
      enabled: false,
    });
    const secret = created.body.webhookSecret as string;
    expect(secret).toBeTruthy();
    const body = JSON.stringify({ task: "hello" });
    const rejected = await request(ctx.server, "POST", `/api/webhooks/generic/${bot.id}`, body, {
      "content-type": "application/json",
      "x-berth-signature": hmacHex(secret, body),
    });
    expect(rejected.status).toBe(401);
    // No workspace or automation run was created.
    expect((await get(ctx.server, "/api/automations")).body.runs).toHaveLength(0);
  });

  it("only triggers enabled automations that match the bot and event", async () => {
    const enabled = await post(ctx.server, "/api/automations", { name: "Enabled", botId: bot.id, kind: "trigger", event: "webhook", prompt: "Run enabled" });
    await post(ctx.server, "/api/automations", { name: "Disabled", botId: bot.id, kind: "trigger", event: "webhook", prompt: "Run disabled", enabled: false });
    const otherBot = await post(ctx.server, "/api/bots", { name: "Other", projectId: project.id, provider: "generic", webhookSecret: "other-secret", autoPr: false });
    await post(ctx.server, "/api/automations", { name: "Other bot", botId: otherBot.body.bot.id, kind: "trigger", event: "webhook", prompt: "Other" });
    const count = await ctx.server.automations.handleTrigger(bot.id, "webhook", { summary: "Test", payload: "{}" });
    expect(count).toBe(1);
    const runs = (await get(ctx.server, `/api/automations/${enabled.body.automation.id}/runs`)).body.runs;
    expect(runs).toHaveLength(1);
    await waitFor(async () => (await get(ctx.server, "/api/bots")).body.runs as any[], (list) => list.length === 1 && list[0].status !== "running", { label: "enabled trigger run" });
    expect((await get(ctx.server, "/api/automations")).body.runs).toHaveLength(1);
  });
});
