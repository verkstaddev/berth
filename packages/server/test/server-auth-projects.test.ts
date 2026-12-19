import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject, createWorkspace, del, get, initRepo, patch, post, put, request, setupServer, type TestServer } from "./helpers.js";

describe("health, auth and CORS", () => {
  let ctx: TestServer;
  beforeEach(async () => {
    ctx = await setupServer({ overrides: { token: "secret-token" } });
  });
  afterEach(async () => {
    await ctx.close();
  });

  it("serves health without a token", async () => {
    const response = await get(ctx.server, "/api/health");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, name: "berth", version: "0.1.0" });
    expect(typeof response.body.time).toBe("string");
  });

  it("rejects API requests without a bearer token", async () => {
    const response = await get(ctx.server, "/api/workspaces");
    expect(response.status).toBe(401);
    expect(response.body.error).toMatch(/Unauthorized/);
  });

  it("rejects a wrong token and accepts the configured token", async () => {
    expect((await get(ctx.server, "/api/workspaces", { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await get(ctx.server, "/api/workspaces", { authorization: "secret-token" })).status).toBe(401);
    const ok = await get(ctx.server, "/api/workspaces", { authorization: "Bearer secret-token" });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ workspaces: [] });
  });

  it("answers CORS preflight for explicitly configured origins without a token", async () => {
    const allowed = await setupServer({ overrides: { token: "secret-token", corsOrigins: ["https://phone.example.com"] } });
    try {
      const response = await request(allowed.server, "OPTIONS", "/api/workspaces", undefined, { origin: "https://phone.example.com", "access-control-request-method": "POST" });
      expect(response.status).toBe(204);
      expect(response.headers["access-control-allow-origin"]).toBe("https://phone.example.com");
      expect(response.headers.vary).toBe("Origin");
      expect(String(response.headers["access-control-allow-headers"])).toContain("Authorization");
      expect(String(response.headers["access-control-allow-methods"])).toContain("POST");
      // CORS never replaces auth: an allowed origin still needs the bearer token.
      expect((await get(allowed.server, "/api/workspaces", { origin: "https://phone.example.com" })).status).toBe(401);
      const health = await get(allowed.server, "/api/health", { origin: "https://phone.example.com" });
      expect(health.headers["access-control-allow-origin"]).toBe("https://phone.example.com");
    } finally {
      await allowed.close();
    }
  });

  it("allows same-origin requests that send an Origin header", async () => {
    const response = await request(ctx.server, "GET", "/api/health", undefined, { origin: "http://127.0.0.1:4317", host: "127.0.0.1:4317" });
    expect(response.status).toBe(200);
    expect(response.headers["access-control-allow-origin"]).toBe("http://127.0.0.1:4317");
  });

  it("honours X-Forwarded-Proto for same-origin checks only when BERTH_TRUST_PROXY is enabled", async () => {
    const proxied = { origin: "https://berth.example.com", host: "berth.example.com", "x-forwarded-proto": "https" };
    // Default: proxy headers are not trusted, so the HTTPS origin is refused.
    const untrusted = await request(ctx.server, "GET", "/api/health", undefined, proxied);
    expect(untrusted.status).toBe(403);
    const trusted = await setupServer({ overrides: { token: "secret-token", trustProxy: true, allowedHosts: ["berth.example.com"] } });
    try {
      const response = await request(trusted.server, "GET", "/api/health", undefined, proxied);
      expect(response.status).toBe(200);
      expect(response.headers["access-control-allow-origin"]).toBe("https://berth.example.com");
      // A proxy claiming plain http does not make a different host same-origin.
      const crossHost = await request(trusted.server, "GET", "/api/health", undefined, { ...proxied, origin: "https://evil.example.com" });
      expect(crossHost.status).toBe(403);
    } finally {
      await trusted.close();
    }
  });

  it("rejects DNS-rebinding Host/Origin pairs and untrusted Host headers", async () => {
    const spoofed = await request(ctx.server, "GET", "/api/health", undefined, { origin: "http://evil.example", host: "evil.example" });
    expect(spoofed.status).toBe(403);
    expect(String(spoofed.body.error ?? "")).toMatch(/Host is not allowed/);
    const noOrigin = await request(ctx.server, "GET", "/api/agents", undefined, { host: "evil.example" });
    expect(noOrigin.status).toBe(403);
    const lanIp = await request(ctx.server, "GET", "/api/health", undefined, { origin: "http://192.168.1.20:4317", host: "192.168.1.20:4317" });
    expect(lanIp.status).toBe(200);
  });

  it("refuses cross-origin requests and preflights from unknown websites", async () => {
    const preflight = await request(ctx.server, "OPTIONS", "/api/workspaces", undefined, { origin: "https://evil.example", "access-control-request-method": "POST" });
    expect(preflight.status).toBe(403);
    expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
    expect(preflight.headers["access-control-allow-methods"]).toBeUndefined();
    const read = await get(ctx.server, "/api/health", { origin: "https://evil.example" });
    expect(read.status).toBe(403);
    expect(read.headers["access-control-allow-origin"]).toBeUndefined();
    const write = await request(ctx.server, "POST", "/api/agents", JSON.stringify({ name: "X", command: "echo {prompt}" }), {
      origin: "https://evil.example",
      "content-type": "application/json",
    });
    expect(write.status).toBe(403);
    // Requests without an Origin header (curl, native clients, webhooks) are not blocked here.
    expect((await get(ctx.server, "/api/health")).status).toBe(200);
  });

  it("does not require the bearer token for webhook routes", async () => {
    const response = await post(ctx.server, "/api/webhooks/generic/missing-bot", { task: "hello" });
    expect(response.status).toBe(404);
    expect(response.body.error).toMatch(/Bot not found/);
  });

  it("returns JSON 404 for unknown API routes", async () => {
    const response = await get(ctx.server, "/api/does-not-exist", { authorization: "Bearer secret-token" });
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: "Not found" });
  });

  it("rejects invalid JSON bodies with 400", async () => {
    const response = await request(ctx.server, "POST", "/api/agents", "{not json", { authorization: "Bearer secret-token", "content-type": "application/json" });
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/not valid JSON/);
  });

  it("treats a JSON array body as an empty object", async () => {
    const response = await post(ctx.server, "/api/agents", "[]", { authorization: "Bearer secret-token", "content-type": "application/json" });
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/name is required/);
  });
});

describe("agents API", () => {
  let ctx: TestServer;
  beforeEach(async () => {
    ctx = await setupServer();
  });
  afterEach(async () => {
    await ctx.close();
  });

  it("seeds the fake demo agent plus Claude Code and Codex templates", async () => {
    const response = await get(ctx.server, "/api/agents");
    expect(response.status).toBe(200);
    const ids = response.body.agents.map((agent: any) => agent.id);
    expect(ids).toEqual(expect.arrayContaining(["fake-agent", "claude-code", "codex"]));
    const fake = response.body.agents.find((agent: any) => agent.id === "fake-agent");
    expect(fake.command).toContain("fake-agent.mjs");
    expect(fake.command).toContain("{prompt}");
    expect(fake.builtin).toBe(1);
  });

  it("creates a custom agent", async () => {
    const response = await post(ctx.server, "/api/agents", { name: "My agent", command: "my-agent --task {prompt}", description: "Local CLI" });
    expect(response.status).toBe(201);
    expect(response.body.agent).toMatchObject({ name: "My agent", command: "my-agent --task {prompt}", description: "Local CLI", builtin: 0 });
    expect(response.body.agent.id).toMatch(/^agent_/);
  });

  it("rejects commands without the {prompt} placeholder", async () => {
    const response = await post(ctx.server, "/api/agents", { name: "Bad", command: "my-agent --print" });
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/placeholder/);
  });

  it("validates required fields and length limits", async () => {
    expect((await post(ctx.server, "/api/agents", { command: "x {prompt}" })).status).toBe(400);
    expect((await post(ctx.server, "/api/agents", { name: "x", command: "   " })).status).toBe(400);
    expect((await post(ctx.server, "/api/agents", { name: "x".repeat(61), command: "x {prompt}" })).status).toBe(400);
    expect((await post(ctx.server, "/api/agents", { name: 42, command: "x {prompt}" })).status).toBe(400);
  });

  it("updates an agent and validates the new command", async () => {
    const created = await post(ctx.server, "/api/agents", { name: "Mine", command: "mine {prompt}" });
    const id = created.body.agent.id;
    const updated = await patch(ctx.server, `/api/agents/${id}`, { name: "Renamed", description: "New" });
    expect(updated.status).toBe(200);
    expect(updated.body.agent).toMatchObject({ name: "Renamed", description: "New", command: "mine {prompt}" });
    const bad = await patch(ctx.server, `/api/agents/${id}`, { command: "no placeholder" });
    expect(bad.status).toBe(400);
    expect((await patch(ctx.server, "/api/agents/missing", { name: "x" })).status).toBe(404);
  });

  it("deletes custom agents but protects built-in agents", async () => {
    const created = await post(ctx.server, "/api/agents", { name: "Mine", command: "mine {prompt}" });
    const id = created.body.agent.id;
    expect((await del(ctx.server, `/api/agents/${id}`)).status).toBe(200);
    expect((await patch(ctx.server, `/api/agents/${id}`, { name: "x" })).status).toBe(404);
    const builtin = await del(ctx.server, "/api/agents/fake-agent");
    expect(builtin.status).toBe(400);
    expect(builtin.body.error).toMatch(/Built-in/);
  });
});

describe("projects API", () => {
  let ctx: TestServer;
  beforeEach(async () => {
    ctx = await setupServer();
  });
  afterEach(async () => {
    await ctx.close();
  });

  it("creates a project from a real git repository", async () => {
    const response = await post(ctx.server, "/api/projects", { path: ctx.repo });
    expect(response.status).toBe(201);
    expect(response.body.project).toMatchObject({ name: "repo", repo_path: fs.realpathSync(ctx.repo), default_branch: "main" });
    expect(response.body.project.id).toMatch(/^proj_/);
  });

  it("accepts a custom name and a subfolder of the repository", async () => {
    const sub = path.join(ctx.repo, "src");
    fs.mkdirSync(sub);
    const response = await post(ctx.server, "/api/projects", { path: sub, name: "Custom" });
    expect(response.status).toBe(201);
    expect(response.body.project).toMatchObject({ name: "Custom", repo_path: fs.realpathSync(ctx.repo) });
  });

  it("returns the existing project when the same repository is added twice", async () => {
    const first = await createProject(ctx.server, ctx.repo);
    const second = await post(ctx.server, "/api/projects", { path: ctx.repo });
    expect(second.status).toBe(201);
    expect(second.body.project.id).toBe(first.id);
    expect((await get(ctx.server, "/api/projects")).body.projects).toHaveLength(1);
  });

  it("rejects missing paths and folders that are not git repositories", async () => {
    expect((await post(ctx.server, "/api/projects", { path: path.join(ctx.root, "missing") })).status).toBe(400);
    const plain = path.join(ctx.root, "plain");
    fs.mkdirSync(plain);
    const response = await post(ctx.server, "/api/projects", { path: plain });
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/Not a git repository/);
    expect((await post(ctx.server, "/api/projects", {})).status).toBe(400);
  });

  it("rejects a repository with no commits", async () => {
    const empty = path.join(ctx.root, "empty-repo");
    fs.mkdirSync(empty);
    const { gitSync } = await import("./helpers.js");
    gitSync(empty, ["init", "-q", "-b", "main"]);
    const response = await post(ctx.server, "/api/projects", { path: empty });
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/no usable commit/);
  });

  it("refuses to delete a project that still has workspaces", async () => {
    const project = await createProject(ctx.server, ctx.repo);
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Keep me" });
    const blocked = await del(ctx.server, `/api/projects/${project.id}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatch(/active workspaces/);
    await post(ctx.server, `/api/workspaces/${workspace.id}/drop`, {});
    expect((await del(ctx.server, `/api/projects/${project.id}`)).status).toBe(200);
    expect((await get(ctx.server, "/api/projects")).body.projects).toEqual([]);
  });

  it("returns 404 when deleting an unknown project", async () => {
    expect((await del(ctx.server, "/api/projects/proj_missing")).status).toBe(404);
  });
});

describe("workspace creation and validation", () => {
  let ctx: TestServer;
  let project: any;
  beforeEach(async () => {
    ctx = await setupServer();
    project = await createProject(ctx.server, ctx.repo);
  });
  afterEach(async () => {
    await ctx.close();
  });

  it("creates an idle workspace in its own worktree and branch", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Fix the login redirect", task: "Fix the redirect." });
    expect(workspace).toMatchObject({
      project_id: project.id,
      project_name: "repo",
      title: "Fix the login redirect",
      task: "Fix the redirect.",
      state: "idle",
      base_branch: "main",
      machine: "local",
      parent_id: null,
      child_count: 0,
      summary: { changed: false, files: 0, additions: 0, deletions: 0 },
    });
    expect(workspace.branch).toMatch(/^berth\/fix-the-login-redirect-[0-9a-f]{6}$/);
    expect(workspace.path).toBe(path.join(fs.realpathSync(ctx.worktreesRoot), workspace.id));
    expect(fs.existsSync(path.join(workspace.path, "README.md"))).toBe(true);
    expect(workspace.latest_session_id).toBeNull();
  });

  it("derives a title from the task and falls back to Untitled workspace", async () => {
    const fromTask = await createWorkspace(ctx.server, project.id, { task: "Add a greeting file\nwith details" });
    expect(fromTask.title).toBe("Add a greeting file with details");
    const untitled = await createWorkspace(ctx.server, project.id, {});
    expect(untitled.title).toBe("Untitled workspace");
    expect(untitled.task).toBe("Untitled workspace");
  });

  it("lists workspaces and returns detail with project and sessions", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "One" });
    const list = await get(ctx.server, "/api/workspaces");
    expect(list.status).toBe(200);
    expect(list.body.workspaces.map((entry: any) => entry.id)).toContain(workspace.id);
    const detail = await get(ctx.server, `/api/workspaces/${workspace.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.project.id).toBe(project.id);
    expect(detail.body.sessions).toEqual([]);
    expect(detail.body.workspace.id).toBe(workspace.id);
  });

  it("starts an agent when initialMessage is supplied", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Run", initialMessage: "Say hello [nochange]" });
    expect(workspace.latest_session_id).toBeTruthy();
    const detail = await get(ctx.server, `/api/workspaces/${workspace.id}`);
    expect(detail.body.sessions).toHaveLength(1);
    expect(detail.body.sessions[0].status).toMatch(/running|exited/);
  });

  it("rejects unknown projects, agents, parents and base branches", async () => {
    expect((await post(ctx.server, "/api/workspaces", { title: "x" })).status).toBe(404);
    expect((await post(ctx.server, "/api/workspaces", { projectId: "proj_missing", title: "x" })).status).toBe(404);
    const badAgent = await post(ctx.server, "/api/workspaces", { projectId: project.id, agentConfigId: "missing-agent" });
    expect(badAgent.status).toBe(404);
    const badParent = await post(ctx.server, "/api/workspaces", { projectId: project.id, parentId: "missing-parent" });
    expect(badParent.status).toBe(404);
    const badBase = await post(ctx.server, "/api/workspaces", { projectId: project.id, baseBranch: "no-such-branch" });
    expect(badBase.status).toBe(400);
    expect(badBase.body.error).toMatch(/Base branch not found/);
  });

  it("returns 404 for unknown workspace resources and validates keep mode", async () => {
    expect((await get(ctx.server, "/api/workspaces/missing")).status).toBe(404);
    expect((await get(ctx.server, "/api/workspaces/missing/diff")).status).toBe(404);
    expect((await get(ctx.server, "/api/workspaces/missing/files")).status).toBe(404);
    expect((await get(ctx.server, "/api/workspaces/missing/notes")).status).toBe(404);
    expect((await post(ctx.server, "/api/workspaces/missing/keep", { mode: "merge" })).status).toBe(404);
    expect((await post(ctx.server, "/api/workspaces/missing/drop", {})).status).toBe(404);
    expect((await post(ctx.server, "/api/workspaces/missing/messages", { content: "hi" })).status).toBe(404);
    expect((await get(ctx.server, "/api/sessions/sess_missing")).status).toBe(404);
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Mode check" });
    const badMode = await post(ctx.server, `/api/workspaces/${workspace.id}/keep`, { mode: "squash" });
    expect(badMode.status).toBe(400);
    expect(badMode.body.error).toMatch(/mode must be merge or branch/);
  });

  it("creates several workspaces concurrently without branch or path collisions", async () => {
    const created = await Promise.all(
      Array.from({ length: 4 }, (_, index) => createWorkspace(ctx.server, project.id, { title: "Parallel task", task: `Task ${index}` })),
    );
    expect(new Set(created.map((workspace) => workspace.id)).size).toBe(4);
    expect(new Set(created.map((workspace) => workspace.branch)).size).toBe(4);
    expect(new Set(created.map((workspace) => workspace.path)).size).toBe(4);
    for (const workspace of created) expect(fs.existsSync(workspace.path)).toBe(true);
    expect((await get(ctx.server, "/api/workspaces")).body.workspaces).toHaveLength(4);
  });

  it("supports creating a workspace from an explicit base branch", async () => {
    const { gitSync } = await import("./helpers.js");
    gitSync(ctx.repo, ["branch", "develop"]);
    const workspace = await createWorkspace(ctx.server, project.id, { title: "On develop", baseBranch: "develop" });
    expect(workspace.base_branch).toBe("develop");
    expect(workspace.branch).toMatch(/^berth\/on-develop-/);
  });

  it("accepts a project path that is a real repository created after startup", async () => {
    const second = initRepo(path.join(ctx.root, "second-repo"), { branch: "trunk" });
    const response = await post(ctx.server, "/api/projects", { path: second });
    expect(response.status).toBe(201);
    expect(response.body.project.default_branch).toBe("trunk");
  });

  it("returns 404 for unknown agent updates and deletes", async () => {
    expect((await patch(ctx.server, "/api/agents/agent_missing", { name: "x" })).status).toBe(404);
    expect((await del(ctx.server, "/api/agents/agent_missing")).status).toBe(404);
    expect((await put(ctx.server, "/api/agents/fake-agent", {})).status).toBe(404);
  });
});
