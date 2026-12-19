import fs from "node:fs";
import path from "node:path";
import { addProject, api, createWorkspace, expect, openWorkspace, startTestApp, test, waitForWorkspace, waitForWorkspaceByTitle } from "./fixtures.js";

test.describe("fleet, chat and worktree lifecycle", () => {
  test("starts an agent from the UI, shows live output, reviews the diff and merges with keep", async ({ page, berth }) => {
    const project = await addProject(berth);
    expect(project.name).toBe("repo");
    await page.goto(berth.baseUrl, { waitUntil: "domcontentloaded" });
    await expect(page.locator(".hero h1")).toContainText("Give every coding agent its own berth");

    await page.getByRole("button", { name: "New workspace" }).first().click();
    await expect(page.getByRole("dialog", { name: "New workspace" })).toBeVisible();
    await page.getByPlaceholder("Fix the login redirect").fill("Add a harbor greeting");
    await page
      .getByPlaceholder(/Describe what the agent should do/)
      .fill("Write a greeting file [file=greeting.txt] [content=Ahoy from the berth] [slow=220]");
    await page.getByRole("button", { name: "Create workspace" }).click();

    await expect(page.locator(".workspace-view")).toBeVisible();
    await expect(page.locator(".workspace-title-wrap h1")).toHaveText("Add a harbor greeting");
    // The agent streams output while working, then settles into review.
    await expect(page.locator(".workspace-header .state-badge")).toHaveText(/Working|Review/);
    await expect(page.locator(".msg-assistant").last()).toContainText("Fake agent received", { timeout: 8000 });
    await expect(page.locator(".workspace-header .state-badge")).toHaveText("Review", { timeout: 15_000 });
    await expect(page.locator(".msg-assistant").last()).toContainText("Done. The change is ready for review.");
    await expect(page.locator(".workspace-meta")).toContainText("berth/add-a-harbor-greeting");

    await page.getByRole("tab", { name: "Diff" }).click();
    await expect(page.locator(".diff-panel")).toBeVisible();
    await expect(page.locator(".diff-file-head")).toContainText("greeting.txt");
    await expect(page.locator(".diff-content").filter({ hasText: "Ahoy from the berth" })).toBeVisible();
    await page.screenshot({ path: path.join(berth.root, "diff.png") });

    await page.getByRole("button", { name: "Keep & merge" }).click();
    await expect(page.locator(".workspace-header .state-badge")).toHaveText("Kept", { timeout: 15_000 });
    await expect(page.locator(".workspace-notice")).toContainText(/merge|Merged/i);
    expect(fs.readFileSync(path.join(berth.repo, "greeting.txt"), "utf8").trim()).toBe("Ahoy from the berth");
    const listed = await api(berth, "GET", "/api/workspaces");
    const created = listed.workspaces.find((w: any) => w.title === "Add a harbor greeting");
    const merged = await waitForWorkspace(berth, created.id, (w) => w.state === "kept");
    expect(merged.state).toBe("kept");

    // The fleet dashboard lists the kept workspace with its state.
    await page.goto(berth.baseUrl, { waitUntil: "domcontentloaded" });
    const card = page.locator(".ws-card").filter({ hasText: "Add a harbor greeting" });
    await expect(card).toBeVisible();
    await expect(card).toContainText("Kept");
  });

  test("shows the needs-you alert and accepts a chat reply", async ({ page, berth }) => {
    const project = await addProject(berth);
    const workspace = await createWorkspace(berth, project.id, {
      title: "Needs a decision",
      task: "Ask for the API key [ask]",
    });
    await waitForWorkspace(berth, workspace.id, (w) => w.state === "needs_input");
    await openWorkspace(page, berth, workspace.id);

    await expect(page.locator(".workspace-header .state-badge")).toHaveText("Needs you");
    await expect(page.locator(".workspace-alert")).toContainText("I need the API key before I can continue.");
    await expect(page.locator(".needs-banner")).toBeVisible();

    const composer = page.getByLabel("Message the agent");
    await composer.fill("Here is the key. Continue [file=answer.txt] [content=Continued after reply]");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.locator(".msg-assistant").last()).toContainText("Fake agent received: Here is the key", { timeout: 10_000 });
    await expect(page.locator(".workspace-header .state-badge")).toHaveText("Review", { timeout: 15_000 });
    await expect(page.locator(".workspace-alert")).toHaveCount(0);
    const detail = await api(berth, "GET", `/api/workspaces/${workspace.id}`);
    expect(detail.sessions.length).toBe(1);
    expect(detail.workspace.state).toBe("review");
  });

  test("marks an idle agent as needs-you after the idle timeout", async ({ page }) => {
    const app = await startTestApp({ idleTimeoutMs: 350 });
    try {
      const project = await addProject(app);
      const workspace = await createWorkspace(app, project.id, { title: "Quiet agent", task: "Think quietly [sleep=3500]" });
      const updated = await waitForWorkspace(app, workspace.id, (w) => w.state === "needs_input", 8000);
      expect(updated.needs_reason).toMatch(/No output for/);
      await openWorkspace(page, app, workspace.id);
      await expect(page.locator(".workspace-header .state-badge")).toHaveText("Needs you");
      await expect(page.locator(".workspace-alert")).toContainText("No output for");
      await page.getByRole("button", { name: "Stop" }).click();
      await expect(page.locator(".workspace-notice")).toContainText("Agent stopped.");
    } finally {
      await app.close();
    }
  });

  test("filters the fleet, opens quick open with the keyboard, and starts from an empty state", async ({ page, berth }) => {
    const project = await addProject(berth);
    await createWorkspace(berth, project.id, { title: "Done task", task: "Write done [file=done.txt] [content=done]" });
    await createWorkspace(berth, project.id, { title: "Waiting task", task: "Question [question]" });
    await waitForWorkspaceByTitle(berth, "Waiting task", (w) => w.state === "needs_input");
    await waitForWorkspaceByTitle(berth, "Done task", (w) => w.state === "review");

    await page.goto(berth.baseUrl, { waitUntil: "domcontentloaded" });
    await expect(page.locator(".ws-card")).toHaveCount(2);
    await page.locator(".sidebar .filter-chip").filter({ hasText: "Needs you" }).click();
    await expect(page.locator(".ws-card")).toHaveCount(1);
    await expect(page.locator(".ws-card")).toContainText("Waiting task");
    await page.locator(".sidebar .filter-chip").filter({ hasText: "Review" }).click();
    await expect(page.locator(".ws-card")).toContainText("Done task");
    await page.locator(".sidebar .filter-chip").filter({ hasText: "All" }).click();

    await page.keyboard.press("Control+k");
    await expect(page.getByRole("dialog", { name: "Quick open" })).toBeVisible();
    await page.getByLabel("Quick open search").fill("waiting");
    await page.keyboard.press("Enter");
    await expect(page.locator(".workspace-title-wrap h1")).toHaveText("Waiting task");

    // Starting a new workspace without a task creates an empty workspace, not an error.
    await page.goto(berth.baseUrl, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "New workspace" }).first().click();
    await page.getByPlaceholder("Fix the login redirect").fill("Empty berth");
    await page.getByLabel("Start the agent now").uncheck();
    await page.getByRole("button", { name: "Create workspace" }).click();
    await expect(page.locator(".workspace-title-wrap h1")).toHaveText("Empty berth");
    await expect(page.locator(".chat-empty")).toBeVisible();
  });

  test("recovers the fleet after a reload and keeps workspaces isolated per repo", async ({ page, berth }) => {
    const project = await addProject(berth);
    const one = await createWorkspace(berth, project.id, { title: "One", task: "One [file=one.txt] [content=1]" });
    const two = await createWorkspace(berth, project.id, { title: "Two", task: "Two [file=two.txt] [content=2]" });
    await waitForWorkspace(berth, one.id, (w) => w.state === "review");
    await waitForWorkspace(berth, two.id, (w) => w.state === "review");
    expect(one.branch).not.toBe(two.branch);
    expect(fs.existsSync(path.join(berth.repo, "one.txt"))).toBe(false);
    expect(fs.existsSync(path.join(berth.repo, "two.txt"))).toBe(false);

    await openWorkspace(page, berth, one.id);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator(".workspace-title-wrap h1")).toHaveText("One");
    await expect(page.locator(".workspace-header .state-badge")).toHaveText("Review");
    await page.getByRole("tab", { name: "Diff" }).click();
    await expect(page.locator(".diff-file-head")).toContainText("one.txt");
    await expect(page.locator(".diff-file-head")).not.toContainText("two.txt");
  });
});
