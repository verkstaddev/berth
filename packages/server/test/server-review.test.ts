import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatReviewFeedback } from "@berth/server";
import { createProject, createWorkspace, del, get, patch, post, setupServer, waitForWorkspace, type TestServer } from "./helpers.js";

describe("review feedback formatting", () => {
  it("numbers notes with file, side, line snippet and body", () => {
    const files: any[] = [
      {
        path: "hello.txt",
        hunks: [{ lines: [{ type: "add", content: "Hello from Berth", oldLine: null, newLine: 1 }] }],
      },
    ];
    const notes: any[] = [
      { file_path: "hello.txt", side: "new", line: 1, body: "Use a greeting constant." },
      { file_path: "missing.txt", side: "old", line: 4, body: "Remove this line." },
    ];
    const text = formatReviewFeedback(notes, files);
    expect(text).toContain("1. hello.txt:1 (new line)");
    expect(text).toContain("> Hello from Berth");
    expect(text).toContain("Note: Use a greeting constant.");
    expect(text).toContain("2. missing.txt:4 (old line)");
    expect(text).toContain("Note: Remove this line.");
    expect(text).not.toContain("> Remove this line.");
  });

  it("handles an empty note list", () => {
    const text = formatReviewFeedback([], []);
    expect(text).toContain("Review notes on your changes.");
  });
});

describe("review notes API", () => {
  let ctx: TestServer;
  let project: any;
  beforeEach(async () => {
    ctx = await setupServer();
    project = await createProject(ctx.server, ctx.repo);
  });
  afterEach(async () => {
    await ctx.close();
  });

  async function readyWorkspace(prompt = "[file=hello.txt] [content=Hello from Berth]", title = "Add greeting"): Promise<any> {
    const workspace = await createWorkspace(ctx.server, project.id, { title, task: "Create hello.txt", initialMessage: prompt });
    return waitForWorkspace(ctx.server, workspace.id, ["review"]);
  }

  it("creates, lists, updates and deletes a note on a changed line", async () => {
    const workspace = await readyWorkspace();
    expect((await get(ctx.server, `/api/workspaces/${workspace.id}/notes`)).body.notes).toEqual([]);
    const created = await post(ctx.server, `/api/workspaces/${workspace.id}/notes`, { filePath: "hello.txt", side: "new", line: 1, body: "Use a constant." });
    expect(created.status).toBe(201);
    expect(created.body.note).toMatchObject({ workspace_id: workspace.id, file_path: "hello.txt", side: "new", line: 1, body: "Use a constant.", status: "open", sent_at: null });
    expect(created.body.note.id).toMatch(/^note_/);
    const listed = await get(ctx.server, `/api/workspaces/${workspace.id}/notes`);
    expect(listed.body.notes).toHaveLength(1);
    const updated = await patch(ctx.server, `/api/notes/${created.body.note.id}`, { body: "Use a named constant." });
    expect(updated.status).toBe(200);
    expect(updated.body.note.body).toBe("Use a named constant.");
    const unchanged = await patch(ctx.server, `/api/notes/${created.body.note.id}`, {});
    expect(unchanged.body.note.body).toBe("Use a named constant.");
    expect((await del(ctx.server, `/api/notes/${created.body.note.id}`)).status).toBe(200);
    expect((await get(ctx.server, `/api/workspaces/${workspace.id}/notes`)).body.notes).toEqual([]);
  });

  it("accepts old-side and new-side notes on a modified file and defaults to new", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Modified", initialMessage: "[nochange]" });
    const idle = await waitForWorkspace(ctx.server, workspace.id, ["idle"]);
    // Replace the tracked README line so the diff has a deleted old line 3 and an added new line 3.
    fs.writeFileSync(path.join(idle.path, "README.md"), "# Demo\n\nHello updated world.\n");
    const oldSide = await post(ctx.server, `/api/workspaces/${workspace.id}/notes`, { filePath: "README.md", side: "old", line: 3, body: "Was this line needed?" });
    expect(oldSide.status).toBe(201);
    expect(oldSide.body.note).toMatchObject({ side: "old", line: 3 });
    const defaultSide = await post(ctx.server, `/api/workspaces/${workspace.id}/notes`, { filePath: "README.md", line: 3, body: "New side default." });
    expect(defaultSide.status).toBe(201);
    expect(defaultSide.body.note).toMatchObject({ side: "new", line: 3 });
  });

  it("rejects notes on files or lines that are not part of the diff", async () => {
    const workspace = await readyWorkspace();
    const wrongFile = await post(ctx.server, `/api/workspaces/${workspace.id}/notes`, { filePath: "README.md", line: 1, body: "Not in diff" });
    expect(wrongFile.status).toBe(400);
    expect(wrongFile.body.error).toMatch(/not part of the current diff/);
    const wrongLine = await post(ctx.server, `/api/workspaces/${workspace.id}/notes`, { filePath: "hello.txt", side: "new", line: 99, body: "No such line" });
    expect(wrongLine.status).toBe(400);
    expect(wrongLine.body.error).toMatch(/not part of the current diff/);
    const oldSide = await post(ctx.server, `/api/workspaces/${workspace.id}/notes`, { filePath: "hello.txt", side: "old", line: 1, body: "No old line" });
    expect(oldSide.status).toBe(400);
  });

  it("validates note fields", async () => {
    const workspace = await readyWorkspace();
    const base = `/api/workspaces/${workspace.id}/notes`;
    expect((await post(ctx.server, base, { filePath: "hello.txt", side: "both", line: 1, body: "x" })).status).toBe(400);
    expect((await post(ctx.server, base, { filePath: "hello.txt", line: 0, body: "x" })).status).toBe(400);
    expect((await post(ctx.server, base, { filePath: "hello.txt", line: 1.5, body: "x" })).status).toBe(400);
    expect((await post(ctx.server, base, { filePath: "hello.txt", line: "one", body: "x" })).status).toBe(400);
    expect((await post(ctx.server, base, { filePath: "hello.txt", line: 1, body: "   " })).status).toBe(400);
    expect((await post(ctx.server, base, { line: 1, body: "x" })).status).toBe(400);
    expect((await post(ctx.server, base, { filePath: "hello.txt", line: 1, body: "x".repeat(4001) })).status).toBe(400);
    expect((await post(ctx.server, "/api/workspaces/missing/notes", { filePath: "hello.txt", line: 1, body: "x" })).status).toBe(404);
    expect((await patch(ctx.server, "/api/notes/note_missing", { body: "x" })).status).toBe(404);
    expect((await del(ctx.server, "/api/notes/note_missing")).status).toBe(404);
  });

  it("refuses to send when there are no open notes", async () => {
    const workspace = await readyWorkspace();
    const response = await post(ctx.server, `/api/workspaces/${workspace.id}/notes/send`, {});
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/no open review notes/);
  });

  it("sends open notes to the agent as focused feedback and marks them sent", async () => {
    const workspace = await readyWorkspace();
    await post(ctx.server, `/api/workspaces/${workspace.id}/notes`, { filePath: "hello.txt", side: "new", line: 1, body: "Say hello to Berth instead." });
    const second = await post(ctx.server, `/api/workspaces/${workspace.id}/notes`, { filePath: "hello.txt", side: "new", line: 1, body: "Keep the file short." });
    await del(ctx.server, `/api/notes/${second.body.note.id}`);
    const sent = await post(ctx.server, `/api/workspaces/${workspace.id}/notes/send`, {});
    expect(sent.status).toBe(200);
    expect(sent.body.sent).toBe(1);
    expect(sent.body.sessionId).toBeTruthy();
    expect(sent.body.message.role).toBe("user");
    expect(sent.body.message.content).toContain("hello.txt:1 (new line)");
    expect(sent.body.message.content).toContain("> Hello from Berth");
    expect(sent.body.message.content).toContain("Note: Say hello to Berth instead.");
    const notes = (await get(ctx.server, `/api/workspaces/${workspace.id}/notes`)).body.notes;
    expect(notes[0].status).toBe("sent");
    expect(notes[0].sent_at).toBeTruthy();
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/notes/send`, {})).body.error).toMatch(/no open review notes/);
    await waitForWorkspace(ctx.server, workspace.id, ["review", "idle", "needs_input"]);
  });

  it("drafts commit and PR text from the workspace diff", async () => {
    const workspace = await readyWorkspace("[file=hello.txt] [content=Hello from Berth]", "Add greeting file");
    const response = await get(ctx.server, `/api/workspaces/${workspace.id}/review/drafts`);
    expect(response.status).toBe(200);
    expect(response.body.commitMessage).toContain("Add greeting file");
    expect(response.body.commitMessage).toContain("- hello.txt (+1 -0)");
    expect(response.body.prTitle).toBe("Add greeting file");
    expect(response.body.prBody).toContain("## Summary\nCreate hello.txt");
    expect(response.body.prBody).toContain("- `hello.txt` — added, +1 / -0");
    expect(response.body.prBody).toContain(`- Branch \`${workspace.branch}\` into \`main\`.`);
    expect(response.body.stats).toEqual({ files: 1, additions: 1, deletions: 0 });
  });

  it("rejects drafts and note operations on closed workspaces", async () => {
    const workspace = await readyWorkspace();
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/notes`, { filePath: "hello.txt", line: 1, body: "Open note" })).status).toBe(201);
    await post(ctx.server, `/api/workspaces/${workspace.id}/drop`, {});
    expect((await get(ctx.server, `/api/workspaces/${workspace.id}/review/drafts`)).status).toBe(409);
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/notes`, { filePath: "hello.txt", line: 1, body: "x" })).status).toBe(409);
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/notes/send`, {})).status).toBe(409);
  });

  it("validates feedback kind and requires a linked pull request", async () => {
    const workspace = await readyWorkspace();
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/review/feedback`, { kind: "invalid" })).status).toBe(400);
    const noPr = await post(ctx.server, `/api/workspaces/${workspace.id}/review/feedback`, { kind: "checks" });
    expect(noPr.status).toBe(400);
    expect(noPr.body.error).toMatch(/not linked to a pull request/);
    ctx.server.store.updateWorkspace(workspace.id, { pr_url: "https://github.com/acme/demo/pull/1", pr_number: 1 });
    const noToken = await post(ctx.server, `/api/workspaces/${workspace.id}/review/feedback`, { kind: "comments" });
    expect(noToken.status).toBe(400);
    expect(noToken.body.error).toMatch(/GitHub token/);
  });

  it("refuses PR feedback while the agent is still running", async () => {
    ctx.server.config.idleTimeoutMs = 30_000;
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Busy", initialMessage: "[interactive] [nochange]" });
    const detail = await waitForWorkspace(ctx.server, workspace.id, ["working"]);
    ctx.server.store.updateWorkspace(workspace.id, { pr_url: "https://github.com/acme/demo/pull/2", pr_number: 2 });
    const response = await post(ctx.server, `/api/workspaces/${workspace.id}/review/feedback`, { kind: "checks" });
    expect(response.status).toBe(409);
    expect(response.body.error).toMatch(/still running/);
    expect(detail.state).toBe("working");
  });

  it("rejects opening a PR without a token or GitHub remote", async () => {
    const workspace = await readyWorkspace();
    const noToken = await post(ctx.server, `/api/workspaces/${workspace.id}/pr`, { title: "Hello" });
    expect(noToken.status).toBe(400);
    expect(noToken.body.error).toMatch(/GitHub token/);
    await ctx.server.integrations.updateSettings({ githubToken: "ghp_test" });
    const noRemote = await post(ctx.server, `/api/workspaces/${workspace.id}/pr`, { title: "Hello" });
    expect(noRemote.status).toBe(400);
    expect(noRemote.body.error).toMatch(/no GitHub origin remote/);
  });
});

