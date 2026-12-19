import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildAgentEnv } from "@berth/server";
import {
  createProject,
  createWorkspace,
  get,
  gitSync,
  post,
  setupServer,
  waitFor,
  waitForSessionEnd,
  waitForWorkspace,
  type TestServer,
} from "./helpers.js";

async function sessionOutput(server: TestServer["server"], sessionId: string): Promise<string> {
  const response = await get(server, `/api/sessions/${sessionId}/output`);
  expect(response.status).toBe(200);
  return response.raw;
}

async function waitForOutput(server: TestServer["server"], sessionId: string, needle: string, timeout = 10_000): Promise<string> {
  return waitFor(() => sessionOutput(server, sessionId), (text) => text.includes(needle), { timeout, label: `output containing "${needle}"` });
}

describe("agent environment", () => {
  it("strips server secrets and applies extra variables", () => {
    const env = buildAgentEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/tester",
        BERTH_TOKEN: "server-secret",
        GITHUB_TOKEN: "gh",
        LINEAR_TOKEN: "lin",
        BERTH_INTERNAL_TOKEN: "internal",
        BERTH_WEBHOOK_SECRET: "hook",
        UNRELATED: "kept",
      },
      { BERTH_PROMPT: "do the thing", BERTH_AGENT: "Fake" },
    );
    expect(env.PATH).toBe("/usr/bin");
    expect(env.UNRELATED).toBe("kept");
    expect(env.BERTH_PROMPT).toBe("do the thing");
    expect(env.BERTH_AGENT).toBe("Fake");
    for (const name of ["BERTH_TOKEN", "GITHUB_TOKEN", "LINEAR_TOKEN", "BERTH_INTERNAL_TOKEN", "BERTH_WEBHOOK_SECRET"]) {
      expect(env[name], name).toBeUndefined();
    }
  });
});

describe("agent session lifecycle", () => {
  let ctx: TestServer;
  let project: any;
  beforeEach(async () => {
    ctx = await setupServer();
    project = await createProject(ctx.server, ctx.repo);
  });
  afterEach(async () => {
    await ctx.close();
  });

  it("runs a fake agent from working to review with messages, output and a diff", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, {
      title: "Add a hello file",
      initialMessage: "Create a greeting [file=hello.txt] [content=Hello from Berth]",
    });
    expect(["working", "review"]).toContain(workspace.state);
    const done = await waitForWorkspace(ctx.server, workspace.id, ["review"]);
    expect(done.summary).toMatchObject({ changed: true, files: 1, additions: 1, deletions: 0 });
    expect(done.needs_reason).toBeNull();

    const detail = await get(ctx.server, `/api/workspaces/${workspace.id}`);
    expect(detail.body.sessions).toHaveLength(1);
    const sessionRow = detail.body.sessions[0];
    expect(sessionRow.status).toBe("exited");
    expect(sessionRow.exit_code).toBe(0);
    const session = await get(ctx.server, `/api/sessions/${sessionRow.id}`);
    expect(session.body.running).toBe(false);
    expect(session.body.messages.map((message: any) => message.role)).toEqual(["user", "assistant"]);
    expect(session.body.messages[0].content).toContain("Create a greeting");
    expect(session.body.messages[1].content).toContain("Done. The change is ready for review.");
    expect(session.body.output).toContain("Changed hello.txt.");

    const raw = await get(ctx.server, `/api/sessions/${sessionRow.id}/output`);
    expect(String(raw.headers["content-type"])).toContain("text/plain");
    expect(raw.raw).toBe(session.body.output);

    const diff = await get(ctx.server, `/api/workspaces/${workspace.id}/diff`);
    expect(diff.status).toBe(200);
    expect(diff.body.files).toHaveLength(1);
    expect(diff.body.files[0]).toMatchObject({ path: "hello.txt", status: "added", additions: 1, deletions: 0 });
    expect(diff.body.stats).toEqual({ files: 1, additions: 1, deletions: 0 });
    expect(diff.body.untracked).toContain("hello.txt");
  });

  it("keeps and merges the workspace into the base branch", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, {
      title: "Add hello",
      initialMessage: "[file=hello.txt] [content=Hello from Berth]",
    });
    await waitForWorkspace(ctx.server, workspace.id, ["review"]);
    const response = await post(ctx.server, `/api/workspaces/${workspace.id}/keep`, { mode: "merge", commitMessage: "Add hello file" });
    expect(response.status).toBe(200);
    expect(response.body.result).toMatchObject({ mode: "merge", merged: true, committed: true });
    expect(response.body.result.note).toContain("Merged");
    expect(response.body.workspace.state).toBe("kept");
    expect(response.body.workspace.summary).toBeNull();
    expect(fs.readFileSync(path.join(ctx.repo, "hello.txt"), "utf8")).toBe("Hello from Berth\n");
    expect(fs.existsSync(workspace.path)).toBe(false);
    expect(gitSync(ctx.repo, ["branch", "--list", workspace.branch]).trim()).toBe("");
    expect(gitSync(ctx.repo, ["log", "-1", "--format=%s", "HEAD~0"]).trim()).toBe("berth: merge " + workspace.branch);

    expect((await get(ctx.server, `/api/workspaces/${workspace.id}/diff`)).status).toBe(409);
    expect((await get(ctx.server, `/api/workspaces/${workspace.id}/files`)).status).toBe(409);
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/drop`, {})).status).toBe(409);
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/keep`, { mode: "branch" })).status).toBe(409);
    const again = await post(ctx.server, `/api/workspaces/${workspace.id}/keep`, { mode: "merge" });
    expect(again.status).toBe(409);
    expect((await get(ctx.server, `/api/workspaces/${workspace.id}`)).body.workspace.state).toBe("kept");
  });

  it("keeps the branch without merging in branch mode", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, {
      title: "Branch only",
      initialMessage: "[file=branch.txt] [content=only on the branch]",
    });
    await waitForWorkspace(ctx.server, workspace.id, ["review"]);
    const response = await post(ctx.server, `/api/workspaces/${workspace.id}/keep`, { mode: "branch" });
    expect(response.status).toBe(200);
    expect(response.body.result).toMatchObject({ mode: "branch", merged: false, committed: true });
    expect(response.body.workspace.state).toBe("kept");
    expect(fs.existsSync(path.join(ctx.repo, "branch.txt"))).toBe(false);
    expect(gitSync(ctx.repo, ["show", `${workspace.branch}:branch.txt`]).trim()).toBe("only on the branch");
    expect(gitSync(ctx.repo, ["log", "-1", "--format=%s", workspace.branch]).trim()).toBe("berth: Branch only");
    expect(gitSync(ctx.repo, ["worktree", "list"])).not.toContain(workspace.id);
  });

  it("drops a workspace, removing its worktree and branch, and treats a second drop as a no-op", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, {
      title: "Drop me",
      initialMessage: "[file=drop.txt] [content=temporary]",
    });
    await waitForWorkspace(ctx.server, workspace.id, ["review"]);
    const response = await post(ctx.server, `/api/workspaces/${workspace.id}/drop`, {});
    expect(response.status).toBe(200);
    expect(response.body.workspace.state).toBe("dropped");
    expect(fs.existsSync(workspace.path)).toBe(false);
    expect(gitSync(ctx.repo, ["branch", "--list", workspace.branch]).trim()).toBe("");
    const again = await post(ctx.server, `/api/workspaces/${workspace.id}/drop`, {});
    expect(again.status).toBe(200);
    expect(again.body.workspace.state).toBe("dropped");
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/messages`, { content: "hi" })).status).toBe(409);
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/keep`, { mode: "branch" })).status).toBe(409);
    expect((await get(ctx.server, `/api/workspaces/${workspace.id}`)).body.sessions).toHaveLength(1);
  });

  it("marks a workspace idle when the agent finishes without changing files", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "No change", initialMessage: "Just look around [nochange]" });
    const done = await waitForWorkspace(ctx.server, workspace.id, ["idle", "review"]);
    expect(done.state).toBe("idle");
    expect(done.summary).toMatchObject({ changed: false, files: 0 });
    const detail = await get(ctx.server, `/api/workspaces/${workspace.id}/diff`);
    expect(detail.body.files).toEqual([]);
  });

  it("marks needs_input when the agent prints the needs-input marker", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Ask marker", initialMessage: "[ask]" });
    const waiting = await waitForWorkspace(ctx.server, workspace.id, ["needs_input"]);
    expect(waiting.needs_reason).toBe("I need the API key before I can continue.");
    const detail = await get(ctx.server, `/api/workspaces/${workspace.id}`);
    expect(detail.body.sessions[0].needs_reason).toBe("I need the API key before I can continue.");
    const session = await get(ctx.server, `/api/sessions/${detail.body.sessions[0].id}`);
    expect(session.body.running).toBe(false);
    expect(session.body.session.status).toBe("exited");
  });

  it("marks needs_input when the agent ends with a question", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Question", initialMessage: "[question]" });
    const waiting = await waitForWorkspace(ctx.server, workspace.id, ["needs_input"]);
    expect(waiting.needs_reason).toBe("Should I use the staging or production config?");
  });

  it("marks needs_input with the exit code when the agent fails", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Fail", initialMessage: "[fail]" });
    const waiting = await waitForWorkspace(ctx.server, workspace.id, ["needs_input"]);
    expect(waiting.needs_reason).toContain("code 3");
    const detail = await get(ctx.server, `/api/workspaces/${workspace.id}`);
    expect(detail.body.sessions[0].status).toBe("failed");
    expect(detail.body.sessions[0].exit_code).toBe(3);
    expect(detail.body.sessions[0].needs_reason).toContain("code 3");
  });

  it("stops a running agent and asks the human to look", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Stop me", initialMessage: "[sleep=5000] [nochange]" });
    await waitForOutput(ctx.server, (await get(ctx.server, `/api/workspaces/${workspace.id}`)).body.workspace.latest_session_id, "Working on it");
    const response = await post(ctx.server, `/api/workspaces/${workspace.id}/stop`, {});
    expect(response.status).toBe(200);
    expect(response.body.workspace.state).toBe("needs_input");
    expect(response.body.workspace.needs_reason).toBe("Stopped by you.");
    const detail = await get(ctx.server, `/api/workspaces/${workspace.id}`);
    const session = await get(ctx.server, `/api/sessions/${detail.body.sessions[0].id}`);
    expect(session.body.running).toBe(false);
    expect(session.body.session.status).toBe("stopped");
  });

  it("marks a quiet running agent as needs_input after the idle timeout", async () => {
    ctx.server.config.idleTimeoutMs = 600;
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Quiet", initialMessage: "[sleep=2200] [nochange]" });
    const waiting = await waitForWorkspace(ctx.server, workspace.id, ["needs_input"], 6_000);
    expect(waiting.needs_reason).toContain("No output for 1s");
    const sessionId = waiting.latest_session_id as string;
    const detail = await waitFor(() => get(ctx.server, `/api/sessions/${sessionId}`), (response) => response.body.running === false, { timeout: 8_000, label: "quiet agent exit" });
    expect(detail.body.session.status).toBe("exited");
    const finalState = await waitForWorkspace(ctx.server, workspace.id, ["idle", "review"], 4_000);
    expect(finalState.state).toBe("idle");
    expect(finalState.needs_reason).toBeNull();
  });

  it("sends follow-up chat messages to a live interactive agent's stdin and exits on request", async () => {
    ctx.server.config.idleTimeoutMs = 30_000;
    const workspace = await createWorkspace(ctx.server, project.id, {
      title: "Interactive",
      initialMessage: "Start [interactive] [file=chat.txt] [content=first]",
    });
    const detail = await waitFor(
      async () => (await get(ctx.server, `/api/workspaces/${workspace.id}`)).body,
      (body) => Boolean(body.sessions[0]) && body.workspace.state === "working",
      { label: "interactive session start" },
    );
    const sessionId = detail.sessions[0].id as string;
    await waitForOutput(ctx.server, sessionId, "Interactive session ready");
    const followUp = await post(ctx.server, `/api/workspaces/${workspace.id}/messages`, { content: "second line", sessionId });
    expect(followUp.status).toBe(201);
    expect(followUp.body.running).toBe(true);
    expect(followUp.body.session.id).toBe(sessionId);
    await waitForOutput(ctx.server, sessionId, "Follow-up applied: second line");
    // Stop the live interactive process; the follow-up is already applied on disk.
    const stopped = await post(ctx.server, `/api/workspaces/${workspace.id}/stop`, {});
    expect(stopped.status).toBe(200);
    expect(stopped.body.workspace.state).toBe("needs_input");
    expect(stopped.body.workspace.needs_reason).toBe("Stopped by you.");
    const content = fs.readFileSync(path.join(workspace.path, "chat.txt"), "utf8");
    expect(content).toContain("first");
    expect(content).toContain("- follow-up: second line");
    const diff = await get(ctx.server, `/api/workspaces/${workspace.id}/diff`);
    expect(diff.body.files.find((file: any) => file.path === "chat.txt")).toMatchObject({ status: "added" });
    const final = await get(ctx.server, `/api/sessions/${sessionId}`);
    expect(final.body.running).toBe(false);
    expect(final.body.session.status).toBe("stopped");
    expect(final.body.messages.map((message: any) => message.role)).toEqual(["user", "assistant", "user"]);
  });

  it("starts a new run in the same session when a finished workspace gets another message", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Again", initialMessage: "First run [nochange]" });
    await waitForWorkspace(ctx.server, workspace.id, ["idle"]);
    const firstId = (await get(ctx.server, `/api/workspaces/${workspace.id}`)).body.sessions[0].id;
    const followUp = await post(ctx.server, `/api/workspaces/${workspace.id}/messages`, { content: "Second run [nochange]" });
    expect(followUp.status).toBe(201);
    expect(followUp.body.session.id).toBe(firstId);
    await waitForSessionEnd(ctx.server, workspace.id);
    await waitForWorkspace(ctx.server, workspace.id, ["idle"]);
    const detail = await get(ctx.server, `/api/workspaces/${workspace.id}`);
    expect(detail.body.sessions).toHaveLength(1);
    const session = await get(ctx.server, `/api/sessions/${firstId}`);
    expect(session.body.messages.map((message: any) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(session.body.output).toContain("Second run");
  });

  it("creates a separate session when newSession is true", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Sessions", initialMessage: "Session one [nochange]" });
    await waitForWorkspace(ctx.server, workspace.id, ["idle"]);
    const response = await post(ctx.server, `/api/workspaces/${workspace.id}/messages`, { content: "Session two [nochange]", newSession: true });
    expect(response.status).toBe(201);
    await waitForSessionEnd(ctx.server, workspace.id);
    const detail = await get(ctx.server, `/api/workspaces/${workspace.id}`);
    expect(detail.body.sessions).toHaveLength(2);
    expect(detail.body.sessions[1].id).toBe(response.body.session.id);
    await waitForWorkspace(ctx.server, workspace.id, ["idle"]);
  });

  it("rejects empty messages and messages on closed workspaces", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Empty" });
    const empty = await post(ctx.server, `/api/workspaces/${workspace.id}/messages`, { content: "   " });
    expect(empty.status).toBe(400);
    expect(empty.body.error).toMatch(/empty/);
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/messages`, {})).status).toBe(400);
    await post(ctx.server, `/api/workspaces/${workspace.id}/drop`, {});
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/messages`, { content: "hello" })).status).toBe(409);
  });

  it("appends attachment names to the prompt sent to the agent", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Attachments" });
    const response = await post(ctx.server, `/api/workspaces/${workspace.id}/messages`, { content: "Look at this", attachments: ["screen.png", "notes.md\r\nignore"] });
    expect(response.status).toBe(201);
    await waitForWorkspace(ctx.server, workspace.id, ["review"]);
    const sessionId = response.body.session.id;
    const session = await get(ctx.server, `/api/sessions/${sessionId}`);
    const userMessage = session.body.messages.find((message: any) => message.role === "user");
    expect(userMessage.content).toContain("Attached files:");
    expect(userMessage.content).toContain("- screen.png");
    expect(userMessage.content).toContain("- notes.mdignore");
    expect(session.body.output).toContain("screen.png");
  });

  it("reports a clean merge conflict through the API and lets the branch be kept instead", async () => {
    const first = await createWorkspace(ctx.server, project.id, { title: "Conflict A", initialMessage: "[file=README.md] [content=Version A]" });
    const second = await createWorkspace(ctx.server, project.id, { title: "Conflict B", initialMessage: "[file=README.md] [content=Version B]" });
    await waitForWorkspace(ctx.server, first.id, ["review"]);
    await waitForWorkspace(ctx.server, second.id, ["review"]);
    expect((await post(ctx.server, `/api/workspaces/${first.id}/keep`, { mode: "merge" })).status).toBe(200);
    const conflict = await post(ctx.server, `/api/workspaces/${second.id}/keep`, { mode: "merge" });
    expect(conflict.status).toBe(409);
    expect(conflict.body.details).toMatchObject({ kind: "merge_conflict", files: ["README.md"] });
    expect(conflict.body.error).toContain("Merge conflict in README.md");
    expect(fs.readFileSync(path.join(ctx.repo, "README.md"), "utf8")).toBe("Version A\n");
    expect(fs.existsSync(second.path)).toBe(true);
    const waiting = await waitForWorkspace(ctx.server, second.id, ["needs_input"]);
    expect(waiting.needs_reason).toContain("README.md");
    const kept = await post(ctx.server, `/api/workspaces/${second.id}/keep`, { mode: "branch" });
    expect(kept.status).toBe(200);
    expect(kept.body.workspace.state).toBe("kept");
    expect(gitSync(ctx.repo, ["show", `${second.branch}:README.md`]).trim()).toBe("Version B");
  });

  it("stops a live agent before keeping the workspace", async () => {
    ctx.server.config.idleTimeoutMs = 30_000;
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Keep running", initialMessage: "Go [interactive] [file=run.txt] [content=done]" });
    const detail = await waitFor(
      async () => (await get(ctx.server, `/api/workspaces/${workspace.id}`)).body,
      (body) => Boolean(body.sessions[0]) && body.workspace.state === "working",
      { label: "running interactive session" },
    );
    const sessionId = detail.sessions[0].id as string;
    await waitForOutput(ctx.server, sessionId, "Interactive session ready");
    const keep = await post(ctx.server, `/api/workspaces/${workspace.id}/keep`, { mode: "merge" });
    expect(keep.status).toBe(200);
    expect(keep.body.result.merged).toBe(true);
    expect(keep.body.workspace.state).toBe("kept");
    expect(fs.readFileSync(path.join(ctx.repo, "run.txt"), "utf8")).toBe("done\n");
    const session = await get(ctx.server, `/api/sessions/${sessionId}`);
    expect(session.body.running).toBe(false);
    expect(session.body.session.status).toBe("stopped");
  });

  it("serves workspace files and raw content with preview security headers", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, {
      title: "Files",
      initialMessage: "[file=docs/guide.md] [content=# Guide\n\nHello] [file=src/app.ts] [content=export const answer = 42;]",
    });
    await waitForWorkspace(ctx.server, workspace.id, ["review"]);
    const files = await get(ctx.server, `/api/workspaces/${workspace.id}/files`);
    expect(files.status).toBe(200);
    const paths = files.body.files.map((entry: any) => `${entry.type}:${entry.path}`);
    expect(paths).toEqual(expect.arrayContaining(["dir:docs", "file:docs/guide.md", "dir:src", "file:src/app.ts"]));
    expect(paths.some((entry: string) => entry.includes("node_modules") || entry.includes(".git"))).toBe(false);

    const raw = await get(ctx.server, `/api/workspaces/${workspace.id}/files/raw?path=${encodeURIComponent("docs/guide.md")}`);
    expect(raw.status).toBe(200);
    expect(String(raw.headers["content-type"])).toContain("text/markdown");
    expect(raw.headers["content-security-policy"]).toContain("sandbox");
    expect(raw.headers["x-content-type-options"]).toBe("nosniff");
    expect(raw.raw).toContain("# Guide");
  });

  it("blocks file reads that try to leave the worktree", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Traversal", initialMessage: "[file=ok.txt] [content=ok]" });
    await waitForWorkspace(ctx.server, workspace.id, ["review"]);
    fs.writeFileSync(path.join(ctx.root, "outside.txt"), "secret");
    for (const bad of ["../outside.txt", "../../outside.txt", path.join(ctx.root, "outside.txt"), "/etc/passwd", "README.md\0.txt"]) {
      const response = await get(ctx.server, `/api/workspaces/${workspace.id}/files/raw?path=${encodeURIComponent(bad)}`);
      expect(response.status, bad).toBe(400);
      expect(response.raw, bad).not.toContain("secret");
    }
    const missing = await get(ctx.server, `/api/workspaces/${workspace.id}/files/raw?path=missing.txt`);
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatch(/File not found/);
    fs.symlinkSync(path.join(ctx.root, "outside.txt"), path.join(workspace.path, "escape.txt"));
    const symlink = await get(ctx.server, `/api/workspaces/${workspace.id}/files/raw?path=escape.txt`);
    expect(symlink.status).toBe(400);
    expect(symlink.raw).not.toContain("secret");
  });

  it("saves validated attachments under the workspace attachment folder", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Upload", initialMessage: "[nochange]" });
    const data = Buffer.from("hello attachment").toString("base64");
    const response = await post(ctx.server, `/api/workspaces/${workspace.id}/attachments`, { name: "../../weird name?.png", dataBase64: data });
    expect(response.status).toBe(201);
    expect(response.body.name).toBe("weird_name_.png");
    expect(response.body.size).toBe(16);
    expect(response.body.path.startsWith(ctx.home)).toBe(true);
    expect(fs.readFileSync(response.body.path, "utf8")).toBe("hello attachment");
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/attachments`, { name: "x.png", dataBase64: "" })).status).toBe(400);
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/attachments`, { name: "x.png" })).status).toBe(400);
    await post(ctx.server, `/api/workspaces/${workspace.id}/drop`, {});
    expect(fs.existsSync(path.dirname(response.body.path))).toBe(false);
    expect((await post(ctx.server, `/api/workspaces/${workspace.id}/attachments`, { name: "x.png", dataBase64: data })).status).toBe(409);
  });

  it("returns 404 for unknown session and output routes", async () => {
    expect((await get(ctx.server, "/api/sessions/sess_missing")).status).toBe(404);
    expect((await get(ctx.server, "/api/sessions/sess_missing/output")).status).toBe(404);
  });
});
