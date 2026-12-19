import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { addProject, api, createWorkspace, expect, openWorkspace, test, waitForWorkspace } from "./fixtures.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

test.describe("review, files, terminal and browser", () => {
  test("leaves line notes, sends them to the agent, drafts text and previews files", async ({ page, berth }) => {
    const project = await addProject(berth);
    const workspace = await createWorkspace(berth, project.id, {
      title: "Polish greeting",
      task: "Create the greeting [file=hello.txt] [content=Hello Berth] [usage]",
    });
    await waitForWorkspace(berth, workspace.id, (w) => w.state === "review");
    await openWorkspace(page, berth, workspace.id);
    await expect(page.locator(".workspace-header .state-badge")).toHaveText("Review");

    await page.getByRole("tab", { name: "Diff" }).click();
    await expect(page.locator(".diff-panel")).toBeVisible();
    await expect(page.locator(".file-chip").filter({ hasText: "hello.txt" })).toBeVisible();
    await page.screenshot({ path: path.join(berth.root, "review-diff.png") });

    await page.getByRole("button", { name: "Add note at new line 1 of hello.txt" }).click();
    await page.getByLabel("Review note").fill("Please make this greeting friendlier.");
    await page.getByRole("button", { name: "Add note", exact: true }).click();
    await expect(page.locator(".review-note-note")).toContainText("Please make this greeting friendlier.");
    await expect(page.getByRole("button", { name: /Send 1 note to agent/ })).toBeVisible();
    await page.getByRole("button", { name: /Send 1 note to agent/ }).click();
    await expect(page.locator(".panel-notice").first()).toContainText("Sent 1 note(s) to the agent.");

    const notes = await api<{ notes: any[] }>(berth, "GET", `/api/workspaces/${workspace.id}/notes`);
    expect(notes.notes[0].status).toBe("sent");
    expect(notes.notes[0].file_path).toBe("hello.txt");
    expect(notes.notes[0].line).toBe(1);

    // The focused note arrives in chat and the simulated agent responds.
    await page.getByRole("tab", { name: "Chat" }).click();
    await expect(page.locator(".msg-user").last()).toContainText("Please make this greeting friendlier.");
    await expect(page.locator(".msg-assistant").last()).toContainText("Fake agent received:", { timeout: 10_000 });

    // Drafts are generated deterministically from the diff.
    await page.getByRole("tab", { name: "Diff" }).click();
    await page.getByRole("button", { name: /Draft commit & PR/ }).click();
    const drafts = page.locator(".drafts");
    await expect(drafts).toBeVisible();
    await expect(drafts.locator("textarea").first()).not.toHaveValue("");
    await expect(drafts.locator("input").first()).not.toHaveValue("");
    await expect(drafts.locator("textarea").nth(1)).toContainText("hello.txt");
    await expect(drafts.getByRole("button", { name: /Copy commit message/ })).toBeVisible();

    // Files panel previews Markdown, images, PDFs and source code.
    await page.getByRole("tab", { name: "Files" }).click();
    const tree = page.locator(".file-tree");
    await expect(tree).toBeVisible();
    await tree.locator(".file-item").filter({ hasText: "guide.md" }).click();
    await expect(page.getByTestId("markdown-preview")).toContainText("Guide");
    await expect(page.getByTestId("markdown-preview").locator("strong")).toHaveText("guide");
    await tree.locator(".file-item").filter({ hasText: "logo.png" }).click();
    await expect(page.getByTestId("image-preview")).toBeVisible();
    await tree.locator(".file-item").filter({ hasText: "spec.pdf" }).click();
    await expect(page.getByTestId("pdf-preview")).toBeVisible();
    await tree.locator(".file-item").filter({ hasText: "app.js" }).click();
    await expect(page.getByTestId("text-preview")).toContainText("export function greet");
    await page.getByRole("button", { name: "Add to prompt" }).click();

    // Raw terminal shares the session log. It is available from the add-tab menu.
    await page.getByRole("button", { name: "Add a tab" }).click();
    await page.getByRole("menuitem", { name: "Terminal" }).click();
    await expect(page.locator(".terminal-panel")).toBeVisible();
    await expect(page.locator(".terminal-title")).toContainText("raw output");
    await expect(page.locator(".terminal-host")).toContainText("Fake agent received", { timeout: 10_000 });
  });

  test("keeps a branch and drops another workspace safely", async ({ page, berth }) => {
    const project = await addProject(berth);
    const keepMe = await createWorkspace(berth, project.id, { title: "Keep my branch", task: "Keep branch work [file=kept.txt] [content=kept]" });
    await waitForWorkspace(berth, keepMe.id, (w) => w.state === "review");
    await openWorkspace(page, berth, keepMe.id);
    await page.getByRole("button", { name: "Keep branch" }).click();
    await expect(page.locator(".workspace-header .state-badge")).toHaveText("Kept", { timeout: 15_000 });
    expect(git(berth.repo, ["branch", "--list", keepMe.branch]).trim()).not.toBe("");
    expect(fs.existsSync(path.join(berth.repo, "kept.txt"))).toBe(false);
    expect(fs.existsSync(path.join(berth.root, "home", "worktrees", keepMe.id))).toBe(false);

    const dropMe = await createWorkspace(berth, project.id, { title: "Drop my work", task: "Drop branch work [file=dropped.txt] [content=dropped]" });
    await waitForWorkspace(berth, dropMe.id, (w) => w.state === "review");
    await openWorkspace(page, berth, dropMe.id);
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Drop", exact: true }).click();
    await expect(page.locator(".workspace-header .state-badge")).toHaveText("Dropped", { timeout: 15_000 });
    await expect(page.locator(".workspace-notice")).toContainText("Workspace dropped");
    expect(git(berth.repo, ["branch", "--list", dropMe.branch]).trim()).toBe("");
    expect(fs.existsSync(path.join(berth.root, "home", "worktrees", dropMe.id))).toBe(false);
    expect(fs.existsSync(path.join(berth.repo, "dropped.txt"))).toBe(false);

    // Closed workspaces keep their chat history but stop offering keep/drop actions.
    await page.getByRole("tab", { name: "Chat" }).click();
    await expect(page.locator(".msg-assistant").last()).toContainText("Fake agent received");
    await expect(page.getByRole("button", { name: "Keep & merge" })).toHaveCount(0);
    await page.getByRole("tab", { name: "Diff" }).click();
    await expect(page.locator(".workspace-body")).toContainText("This workspace is dropped");
  });

  test("design mode copies an element's selector, HTML and styles into the chat prompt", async ({ page, berth }) => {
    const target = http.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(
        '<!doctype html><html lang="en"><head><title>Design target</title></head><body><main><h1 id="target" style="color: rgb(200, 30, 30); font-family: sans-serif;">Harbor heading</h1><button id="press" type="button">Press me</button></main></body></html>',
      );
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const targetPort = (target.address() as AddressInfo).port;
    try {
      const project = await addProject(berth);
      const workspace = await createWorkspace(berth, project.id, { title: "Style the landing page", task: "Design pass", start: false });
      await openWorkspace(page, berth, workspace.id);
      await page.getByRole("tab", { name: "Browser" }).click();
      await page.getByLabel("Preview URL").fill(`http://127.0.0.1:${targetPort}/`);
      await page.getByRole("button", { name: "Load", exact: true }).click();
      const frame = page.frameLocator('iframe[data-testid="browser-preview"]');
      await expect(frame.locator("#target")).toBeVisible();
      await expect(page.getByRole("button", { name: /Design mode/ })).toBeEnabled();
      await page.getByRole("button", { name: /Design mode/ }).click();
      await expect(page.getByRole("button", { name: "Design mode: on" })).toBeVisible();
      await frame.locator("#target").click();
      // Previewed pages are untrusted, so the pick waits for explicit confirmation.
      await page.getByRole("button", { name: "Insert into prompt" }).click();
      // The confirmed pick switches the pane to Chat and fills the composer.
      const composer = page.getByLabel("Message the agent");
      await expect(composer).toHaveValue(/Design pick from the browser preview/);
      await expect(composer).toHaveValue(/Selector: #target/);
      await expect(composer).toHaveValue(/HTML: <h1 id="target"/);
      await expect(composer).toHaveValue(/color: rgb\(200, 30, 30\)/);

      // Sending the injected prompt reaches the agent like any other message.
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.locator(".msg-assistant").last()).toContainText("Design pick from the browser preview", { timeout: 10_000 });
    } finally {
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });
});
