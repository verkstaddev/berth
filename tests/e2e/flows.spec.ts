import fs from "node:fs";
import path from "node:path";
import { addProject, api, expect, openWorkspace, startTestApp, test } from "./fixtures.js";

test.describe("orchestration, bots, integrations, machines and auth", () => {
  test("runs an orchestration from the dashboard and shows the coordinator report", async ({ page, berth }) => {
    await addProject(berth);
    await page.goto(berth.baseUrl, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Orchestrate a task" }).click();
    const dialog = page.getByRole("dialog", { name: "Orchestrate a task" });
    await expect(dialog).toBeVisible();
    await dialog.getByPlaceholder(/Example: \[workers=2\]/).fill("[workers=2] Split the harbor work");
    await dialog.getByRole("button", { name: "Start orchestration" }).click();

    await expect(page.locator(".workspace-view")).toBeVisible();
    await expect(page.locator(".workspace-title-wrap h1")).toContainText("Plan: [workers=2] Split the harbor work");
    await expect(page.locator(".workspace-meta")).toContainText("coordinator · 2 worker(s)", { timeout: 20_000 });
    const report = page.locator(".msg-system").filter({ hasText: "Coordinator report for:" });
    await expect(report).toBeVisible({ timeout: 25_000 });
    await expect(report).toContainText("Worker 1: update worker-1.txt");
    await expect(report).toContainText("Worker 2: update worker-2.txt");
    await expect(report).toContainText("done");
    await expect(report).toContainText("Review each worker diff, then keep or drop each workspace.");

    const list = await api<{ workspaces: any[] }>(berth, "GET", "/api/workspaces");
    expect(list.workspaces.length).toBe(3);
    expect(list.workspaces.filter((workspace) => workspace.parent_id).length).toBe(2);
    expect(fs.existsSync(path.join(berth.repo, "worker-1.txt"))).toBe(false);

    // Worker workspaces show up in the sidebar and can be opened individually.
    await page.locator(".sidebar .ws-item").filter({ hasText: "Worker 1: update worker-1.txt" }).click();
    await expect(page.locator(".workspace-title-wrap h1")).toHaveText("Worker 1: update worker-1.txt");
    await expect(page.locator(".workspace-meta")).toContainText("worker");
    await page.getByRole("tab", { name: "Diff" }).click();
    await expect(page.locator(".diff-file-head")).toContainText("worker-1.txt");
  });

  test("creates a bot, edits its Markdown files, runs it and adds a schedule and trigger", async ({ page, berth }) => {
    await addProject(berth);
    await page.goto(berth.baseUrl, { waitUntil: "domcontentloaded" });
    await page.locator(".topbar").getByRole("button", { name: "Bots", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Bots & automations" })).toBeVisible();

    const botForm = page.locator("form").filter({ has: page.getByRole("button", { name: "Create bot" }) });
    await botForm.getByLabel("Name").fill("Harbor bot");
    await botForm.getByLabel("Provider").selectOption("github");
    await botForm.getByRole("button", { name: "Create bot" }).click();
    await expect(page.locator(".secret-card")).toContainText("Signing secret");
    await expect(page.locator(".bot-item").filter({ hasText: "Harbor bot" })).toBeVisible();

    const soul = page.getByLabel("SOUL.md content");
    await expect(soul).toContainText("You are a careful coding bot");
    await soul.fill("# Harbor Soul\n\nAlways explain the change and keep diffs small.");
    await page.getByRole("button", { name: "Save file", exact: true }).click();
    await expect(page.locator(".panel-notice").first()).toContainText("SOUL.md saved.");
    await page.getByLabel("Preview").check();
    await expect(page.locator(".bot-preview")).toContainText("Always explain the change and keep diffs small.");

    // Edit MEMORY.md, the other Markdown file stored on disk for the bot.
    await page.getByRole("tab", { name: "MEMORY.md" }).click();
    const memory = page.getByLabel("MEMORY.md content");
    await memory.fill("# Memory\n\n- Prefer small pull requests.");
    await page.getByRole("button", { name: "Save file", exact: true }).click();
    await expect(page.locator(".panel-notice").first()).toContainText("MEMORY.md saved.");
    const bot = (await api<{ bots: any[] }>(berth, "GET", "/api/bots")).bots.find((entry) => entry.name === "Harbor bot");
    const storedSoul = fs.readFileSync(path.join(berth.home, "bots", bot.id, "SOUL.md"), "utf8");
    const storedMemory = fs.readFileSync(path.join(berth.home, "bots", bot.id, "MEMORY.md"), "utf8");
    expect(storedSoul).toContain("Always explain the change");
    expect(storedMemory).toContain("Prefer small pull requests.");

    // Run the bot by hand. Without a GitHub remote/token the run completes with an honest note.
    await page.getByLabel("Run now with task").fill("Add a short note [file=bot-note.txt] [content=Bot note]");
    await page.getByRole("button", { name: "Run bot" }).click();
    await expect(page.locator(".panel-notice").first()).toContainText(/Run .* started/);
    const runRow = page.locator(".data-table").first().locator("tbody tr").filter({ hasText: "Harbor bot" }).first();
    await expect(runRow).toContainText("Completed", { timeout: 25_000 });
    await expect(runRow).toContainText(/pull request|token|remote|PR/i);
    await expect(runRow.getByRole("button", { name: "Open" })).toBeVisible();

    const scheduleForm = page.locator("form").filter({ has: page.getByRole("button", { name: "Add schedule" }) });
    await scheduleForm.getByLabel("Name").fill("Weekday harbor check");
    await scheduleForm.getByLabel("Prompt").fill("Check open changes and summarize them.");
    await scheduleForm.getByRole("button", { name: "Add schedule" }).click();
    await expect(page.locator(".panel-notice").first()).toContainText("Schedule \"Weekday harbor check\" added (0 9 * * 1-5).");

    const triggerForm = page.locator("form").filter({ has: page.getByRole("button", { name: "Add trigger" }) });
    await triggerForm.getByLabel("Name").fill("On new pull request");
    await triggerForm.getByRole("button", { name: "Add trigger" }).click();
    await expect(page.locator(".panel-notice").first()).toContainText("Trigger \"On new pull request\" added for pr_opened.");

    // A generic webhook trigger gets its own signing secret, shown once.
    await triggerForm.getByLabel("Name").fill("On generic hook");
    await triggerForm.getByLabel("Event").selectOption("webhook");
    await triggerForm.getByRole("button", { name: "Add trigger" }).click();
    await expect(page.locator(".panel-notice").first()).toContainText("Trigger \"On generic hook\" added for webhook.");
    await expect(page.locator(".secret-card")).toContainText("Webhook trigger created");
    await expect(page.locator(".secret-card")).toContainText("/api/webhooks/github/");

    // The automations table lists both, and Run now starts a scheduled automation.
    const automationRows = page.locator(".data-table").last().locator("tbody tr");
    await expect(automationRows.filter({ hasText: "Weekday harbor check" })).toBeVisible();
    await expect(automationRows.filter({ hasText: "On new pull request" }).first()).toBeVisible();
    await automationRows.filter({ hasText: "Weekday harbor check" }).getByRole("button", { name: "Run now" }).click();
    await expect(page.locator(".panel-notice").first()).toContainText("Automation \"Weekday harbor check\" started.");
    await page.screenshot({ path: path.join(berth.root, "bots.png") });

    // Webhook without a valid signature is rejected by the server.
    const badHook = await fetch(`${berth.baseUrl}/api/webhooks/github/${bot.id}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=deadbeef", "x-github-event": "pull_request" },
      body: JSON.stringify({ action: "opened", pull_request: { title: "Bad signature", html_url: "https://example.com/pr/1" } }),
    });
    expect(badHook.status).toBe(401);
  });

  test("shows graceful empty states for integrations, machines and settings without tokens", async ({ page, berth }) => {
    await addProject(berth);
    await page.goto(berth.baseUrl, { waitUntil: "domcontentloaded" });

    await page.locator(".topbar").getByRole("button", { name: "Issues & PRs" }).click();
    const integrations = page.getByRole("dialog", { name: "Issues & pull requests" });
    await expect(integrations).toBeVisible();
    await expect(integrations).toContainText("No GitHub token configured");
    await integrations.getByRole("tab", { name: "Linear issues" }).click();
    await expect(integrations).toContainText("No Linear token configured");
    await integrations.getByRole("button", { name: "Open settings" }).click();

    const settings = page.getByRole("dialog", { name: "Settings" });
    await expect(settings).toBeVisible();
    await expect(settings).toContainText("No token configured.");
    await settings.getByLabel("GitHub token", { exact: true }).fill("ghp_example_token_value");
    await settings.getByRole("button", { name: "Save settings" }).click();
    await expect(settings.locator(".panel-notice")).toContainText("Settings saved");
    await expect(settings).toContainText("A token is configured.");
    // The API never returns the token itself.
    const raw = await (await fetch(`${berth.baseUrl}/api/settings`)).text();
    expect(raw).not.toContain("ghp_example_token_value");
    await settings.getByRole("button", { name: "Remove GitHub token" }).click();
    await expect(settings.locator(".panel-notice")).toContainText("GitHub token removed.");

    // Any CLI command can be registered as an agent from Settings.
    const newAgent = settings.locator(".agent-add");
    await newAgent.getByLabel("New agent name").fill("Echo agent");
    await newAgent.getByLabel(/^Command/).fill("node examples/agents/fake-agent.mjs {prompt}");
    await settings.getByRole("button", { name: "Add agent command" }).click();
    await expect(settings.locator(".panel-notice")).toContainText("Agent command added");
    const agentsNow = await api<{ agents: any[] }>(berth, "GET", "/api/agents");
    expect(agentsNow.agents.some((agent) => agent.name === "Echo agent" && agent.command.includes("{prompt}"))).toBe(true);
    page.once("dialog", (dialog) => void dialog.accept());
    await settings.getByRole("button", { name: "Delete agent Echo agent" }).click();
    await expect(settings.locator(".panel-notice")).toContainText('Agent "Echo agent" removed.');
    await settings.getByRole("button", { name: "Close", exact: true }).click();

    await page.locator(".topbar").getByRole("button", { name: /local/ }).click();
    const machines = page.getByRole("dialog", { name: "Machines" });
    await expect(machines).toBeVisible();
    await expect(machines).toContainText("Connected to this server (local)");
    await machines.getByLabel(/Server URL/).fill("http://127.0.0.1:9");
    await machines.getByLabel("Label").fill("Test box");
    await machines.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page.locator(".top-btn").first()).toContainText("Test box");
    // Switch back to the local server so the connection is clean.
    await page.locator(".top-btn").first().click();
    await page.getByRole("dialog", { name: "Machines" }).getByRole("button", { name: "Use this server (local)" }).click();
    await expect(page.locator(".hero h1")).toBeVisible();

    await page.locator(".topbar").getByRole("button", { name: "Usage", exact: true }).click();
    const usage = page.getByRole("dialog", { name: "Usage" });
    await expect(usage).toBeVisible();
    await expect(usage).toContainText("Unknown");
    await expect(usage).toContainText("Berth will not guess them");
  });

  test("shows reported usage with a reset time and keeps unknown values honest", async ({ page, berth }) => {
    const project = await addProject(berth);
    const workspace = (await api<{ workspace: any }>(berth, "POST", "/api/workspaces", {
      projectId: project.id,
      title: "Usage reporter",
      initialMessage: "Report numbers [usage] [nochange]",
    })).workspace;
    for (let i = 0; i < 100; i += 1) {
      const usage = await api<{ items: any[] }>(berth, "GET", "/api/usage");
      if (usage.items.length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await openWorkspace(page, berth, workspace.id);
    await page.locator(".topbar").getByRole("button", { name: "Usage", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Usage" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Usage reporter");
    await expect(dialog).toContainText("42 / 100");
    await expect(dialog).toContainText(/Resets Jan 1, 2030/);
    await expect(dialog).toContainText("Unknown");
  });

  test("asks for a bearer token and rejects a wrong one before connecting", async ({ page }) => {
    const app = await startTestApp({ token: "sailor-secret-token" });
    try {
      await api(app, "POST", "/api/projects", { path: app.repo }, "sailor-secret-token");
      await page.goto(app.baseUrl, { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: "This server needs a token" })).toBeVisible();
      await page.getByLabel("Bearer token").fill("wrong-token");
      await page.getByRole("button", { name: "Connect" }).click();
      await expect(page.locator(".form-error")).toContainText("That token was not accepted by the server.");
      await page.getByLabel("Bearer token").fill("sailor-secret-token");
      await page.getByRole("button", { name: "Connect" }).click();
      await expect(page.locator(".hero h1")).toContainText("Give every coding agent its own berth");
      // The token is kept in browser storage and used for API requests after a reload.
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.locator(".hero h1")).toBeVisible();
      const apiWithoutToken = await fetch(`${app.baseUrl}/api/workspaces`);
      expect(apiWithoutToken.status).toBe(401);
      const token = await page.evaluate(() => localStorage.getItem("berth.localToken"));
      expect(token).toBe("sailor-secret-token");
    } finally {
      await app.close();
    }
  });
});
