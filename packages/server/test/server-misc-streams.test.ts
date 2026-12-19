import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorktree } from "@berth/core";
import {
  createProject,
  createWorkspace,
  del,
  get,
  gitSync,
  hmacHex,
  patch,
  post,
  request,
  setupServer,
  waitFor,
  waitForWorkspace,
  type TestServer,
} from "./helpers.js";

describe("usage tracking", () => {
  let ctx: TestServer;
  let project: any;
  beforeEach(async () => {
    ctx = await setupServer();
    project = await createProject(ctx.server, ctx.repo);
  });
  afterEach(async () => {
    await ctx.close();
  });

  it("reports an empty usage list before any agent prints usage", async () => {
    const response = await get(ctx.server, "/api/usage");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ items: [] });
  });

  it("stores usage only from lines the agent actually printed", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Usage", initialMessage: "[usage]" });
    const review = await waitForWorkspace(ctx.server, workspace.id, ["review"]);
    const response = await get(ctx.server, "/api/usage");
    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(2);
    const tokens = response.body.items.find((row: any) => row.source === "berth:usage");
    const requests = response.body.items.find((row: any) => row.source === "usage-line");
    expect(tokens).toMatchObject({
      workspace_id: workspace.id,
      session_id: review.latest_session_id,
      agent: "Fake agent (demo)",
      metric: "tokens",
      used: 1200,
      limit_value: 5000,
      unit: "tokens",
      resets_at: "2030-01-01T00:00:00.000Z",
    });
    expect(requests).toMatchObject({ workspace_id: workspace.id, metric: "requests", used: 42, limit_value: 100, unit: "requests", source: "usage-line" });
    expect(requests.resets_at).toBe("2030-01-01T00:00:00.000Z");
    expect(requests.created_at).toBeTruthy();
  });

  it("leaves usage empty for an agent that prints nothing about limits", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "No usage", initialMessage: "[nochange]" });
    await waitForWorkspace(ctx.server, workspace.id, ["idle"]);
    expect((await get(ctx.server, "/api/usage")).body.items).toEqual([]);
  });

  it("keeps only the latest snapshot per workspace, agent and metric", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Usage twice", initialMessage: "[usage]" });
    await waitForWorkspace(ctx.server, workspace.id, ["review"]);
    const second = await post(ctx.server, `/api/workspaces/${workspace.id}/messages`, { content: "Again [usage]" });
    expect(second.status).toBe(201);
    await waitFor(async () => (await get(ctx.server, `/api/workspaces/${workspace.id}`)).body, (body) => body.workspace.state === "review" && body.sessions.length === 1, {
      label: "second usage run",
    });
    const rows = (await get(ctx.server, "/api/usage")).body.items;
    expect(rows).toHaveLength(2);
    expect(rows.every((row: any) => row.session_id === second.body.session.id)).toBe(true);
  });
});

describe("machines, plugins and themes", () => {
  let ctx: TestServer;
  beforeEach(async () => {
    ctx = await setupServer();
  });
  afterEach(async () => {
    await ctx.close();
  });

  it("lists the local machine and starts with no remotes", async () => {
    const response = await get(ctx.server, "/api/machines");
    expect(response.status).toBe(200);
    expect(response.body.current).toMatchObject({ name: "local", kind: "local", online: true });
    expect(typeof response.body.current.hostname).toBe("string");
    expect(response.body.remotes).toEqual([]);
  });

  it("adds URL and SSH machines, hides their tokens and removes them", async () => {
    const url = await post(ctx.server, "/api/machines", { name: "work", target: "https://work.example.com/berth/", token: "tok-1" });
    expect(url.status).toBe(201);
    expect(url.body.machine).toMatchObject({ name: "work", kind: "url", target: "https://work.example.com/berth", configured: true });
    expect(url.body.machine).not.toHaveProperty("token");
    const ssh = await post(ctx.server, "/api/machines", { name: "build", target: "ssh://deploy@build.example.com:2222", remotePort: 4317 });
    expect(ssh.status).toBe(201);
    expect(ssh.body.machine).toMatchObject({ name: "build", kind: "ssh", target: "deploy@build.example.com", port: 2222, remotePort: 4317, configured: false });
    const list = await get(ctx.server, "/api/machines");
    expect(list.body.remotes.map((machine: any) => machine.name)).toEqual(["work", "build"]);
    expect(list.raw).not.toContain("tok-1");
    expect((await del(ctx.server, "/api/machines/work")).status).toBe(200);
    expect((await del(ctx.server, "/api/machines/work")).status).toBe(404);
    expect((await get(ctx.server, "/api/machines")).body.remotes.map((machine: any) => machine.name)).toEqual(["build"]);
  });

  it("rejects invalid machine targets and reserved names", async () => {
    const reserved = await post(ctx.server, "/api/machines", { name: "local", target: "https://x.example.com" });
    expect(reserved.status).toBe(400);
    expect(reserved.body.error).toMatch(/reserved/);
    expect((await post(ctx.server, "/api/machines", { name: "work", target: "ftp://example.com" })).status).toBe(400);
    expect((await post(ctx.server, "/api/machines", { name: "x", target: "https://example.com" })).status).toBe(400);
    expect((await post(ctx.server, "/api/machines", {})).status).toBe(400);
    for (const badPort of [0, 70000, -1, 12.5]) {
      expect((await post(ctx.server, "/api/machines", { name: "badport", target: "ssh://deploy@build.example.com", remotePort: badPort })).status).toBe(400);
    }
  });

  it("serves installed plugin manifests and themes, reporting invalid folders", async () => {
    const pluginsDir = ctx.server.config.pluginsDir;
    const good = path.join(pluginsDir, "midnight-theme");
    fs.mkdirSync(good, { recursive: true });
    fs.writeFileSync(
      path.join(good, "manifest.json"),
      JSON.stringify({ id: "midnight-theme", name: "Midnight", version: "1.0.0", description: "Dark blue", type: "theme", theme: { name: "Midnight", colors: { bg: "#06121a", accent: "#ff8a65" } } }),
    );
    const agentDir = path.join(pluginsDir, "helper-agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "manifest.json"), JSON.stringify({ id: "helper-agent", name: "Helper", version: "0.2.0", type: "agent", agent: { name: "Helper", command: "helper {prompt}" } }));
    const broken = path.join(pluginsDir, "broken");
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(path.join(broken, "manifest.json"), "{not json");

    const plugins = await get(ctx.server, "/api/plugins");
    expect(plugins.status).toBe(200);
    expect(plugins.body.plugins.map((plugin: any) => plugin.id)).toEqual(["helper-agent", "midnight-theme"]);
    expect(plugins.body.errors).toHaveLength(1);
    expect(plugins.body.errors[0].folder).toBe("broken");
    const themes = await get(ctx.server, "/api/themes");
    expect(themes.status).toBe(200);
    expect(themes.body.themes).toEqual([{ id: "midnight-theme", name: "Midnight", colors: { bg: "#06121a", accent: "#ff8a65" } }]);
  });

  it("returns empty plugin and theme lists when none are installed", async () => {
    expect((await get(ctx.server, "/api/plugins")).body).toEqual({ plugins: [], errors: [] });
    expect((await get(ctx.server, "/api/themes")).body).toEqual({ themes: [] });
  });

  it("registers agent plugins as runnable agent commands and resolves {pluginDir}", async () => {
    const pluginDir = path.join(ctx.server.config.pluginsDir, "copy-agent");
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.copyFileSync(path.join(ctx.server.config.repoRoot, "examples/agents/fake-agent.mjs"), path.join(pluginDir, "agent.mjs"));
    fs.writeFileSync(
      path.join(pluginDir, "manifest.json"),
      JSON.stringify({ id: "copy-agent", name: "Copy agent plugin", version: "1.0.0", type: "agent", agent: { name: "Plugin copy agent", command: 'node "{pluginDir}/agent.mjs" {prompt}' } }),
    );
    const project = await createProject(ctx.server, ctx.repo);
    const agents = await get(ctx.server, "/api/agents");
    const pluginAgent = agents.body.agents.find((agent: any) => agent.id === "plugin:copy-agent");
    expect(pluginAgent).toMatchObject({ name: "Plugin copy agent", builtin: 1 });
    expect(pluginAgent.command).toContain(path.join(pluginDir, "agent.mjs").replace(/\\/g, "/"));
    expect(pluginAgent.command).not.toContain("{pluginDir}");
    expect((await patch(ctx.server, "/api/agents/plugin:copy-agent", { name: "Renamed" })).status).toBe(400);
    expect((await del(ctx.server, "/api/agents/plugin:copy-agent")).status).toBe(400);
    const workspace = await createWorkspace(ctx.server, project.id, {
      title: "Plugin agent run",
      agentConfigId: "plugin:copy-agent",
      initialMessage: "[file=from-plugin.txt] [content=hello from plugin]",
    });
    const settled = await waitForWorkspace(ctx.server, workspace.id, ["review"]);
    expect(settled.state).toBe("review");
    expect(fs.readFileSync(path.join(workspace.path, "from-plugin.txt"), "utf8")).toContain("hello from plugin");
  });
});

describe("doctor and cleanup", () => {
  let ctx: TestServer;
  let project: any;
  beforeEach(async () => {
    ctx = await setupServer();
    project = await createProject(ctx.server, ctx.repo);
  });
  afterEach(async () => {
    await ctx.close();
  });

  it("reports a healthy installation", async () => {
    const response = await get(ctx.server, "/api/doctor");
    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.stale_worktrees).toEqual([]);
    const names = response.body.checks.map((check: any) => check.name);
    expect(names).toEqual(expect.arrayContaining(["git", "data folder", "projects", "worktrees", "sessions", "port", "plugins"]));
    const git = response.body.checks.find((check: any) => check.name === "git");
    expect(git).toMatchObject({ status: "ok" });
    expect(git.detail).toContain("git version");
    expect(response.body.checks.find((check: any) => check.name === "plugins")).toMatchObject({ status: "ok", detail: "0 loaded, 0 invalid" });
  });

  it("finds orphan and leftover merge worktrees, then cleans them up without touching active workspaces", async () => {
    const active = await createWorkspace(ctx.server, project.id, { title: "Active workspace" });
    const orphan = await createWorktree({ repo: ctx.repo, worktreesRoot: ctx.worktreesRoot, id: "orphan-one" });
    const leftoverPath = path.join(fs.realpathSync(ctx.worktreesRoot), ".merge-leftover");
    gitSync(ctx.repo, ["worktree", "add", "-b", "berth/leftover-merge", leftoverPath]);

    const report = await get(ctx.server, "/api/doctor");
    expect(report.body.ok).toBe(false);
    const paths = report.body.stale_worktrees.map((entry: any) => entry.path);
    expect(paths).toContain(orphan.path);
    expect(paths).toContain(leftoverPath);
    expect(report.body.stale_worktrees.find((entry: any) => entry.path === leftoverPath).reason).toBe("leftover merge worktree");
    expect(paths).not.toContain(active.path);
    expect(report.body.checks.find((check: any) => check.name === "worktrees").status).toBe("warn");

    const cleanup = await post(ctx.server, "/api/doctor/cleanup", {});
    expect(cleanup.status).toBe(200);
    expect(cleanup.body.cleaned.some((line: string) => line.includes("orphan-one"))).toBe(true);
    expect(cleanup.body.cleaned.some((line: string) => line.includes(".merge-leftover"))).toBe(true);
    expect(fs.existsSync(orphan.path)).toBe(false);
    expect(fs.existsSync(leftoverPath)).toBe(false);
    expect(fs.existsSync(active.path)).toBe(true);
    const after = await get(ctx.server, "/api/doctor");
    expect(after.body.stale_worktrees).toEqual([]);
    expect(after.body.ok).toBe(true);
  });

  it("warns about sessions left marked as running", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Orphan session" });
    const now = new Date().toISOString();
    ctx.server.store.createSession({
      id: "sess_orphan",
      workspace_id: workspace.id,
      title: "Orphan",
      kind: "agent",
      agent_config_id: "fake-agent",
      status: "running",
      needs_reason: null,
      exit_code: null,
      created_at: now,
      started_at: now,
      ended_at: null,
    });
    const report = await get(ctx.server, "/api/doctor");
    const sessions = report.body.checks.find((check: any) => check.name === "sessions");
    expect(sessions.status).toBe("warn");
    expect(sessions.detail).toContain("still marked running");
    expect(report.body.ok).toBe(true);
  });

  it("reports a missing active worktree folder as stale", async () => {
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Missing folder" });
    fs.rmSync(workspace.path, { recursive: true, force: true });
    const report = await get(ctx.server, "/api/doctor");
    expect(report.body.ok).toBe(false);
    expect(report.body.stale_worktrees.some((entry: any) => entry.path === workspace.path)).toBe(true);
  });
});

describe("browser preview proxy and static web", () => {
  let mock: http.Server;
  let mockBase: string;
  let ctx: TestServer;

  beforeEach(async () => {
    mock = http.createServer((req, res) => {
      if (req.url === "/page") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><head><title>Demo</title></head><body><h1>Demo page</h1></body></html>");
        return;
      }
      if (req.url === "/json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("nope");
    });
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", resolve));
    const address = mock.address();
    if (!address || typeof address === "string") throw new Error("Mock did not bind");
    mockBase = `http://127.0.0.1:${address.port}`;
    ctx = await setupServer();
  });
  afterEach(async () => {
    await ctx.close();
    await new Promise<void>((resolve) => mock.close(() => resolve()));
  });

  it("proxies an HTML page, injects a base tag and the design-mode script", async () => {
    const response = await get(ctx.server, `/api/browser/preview?url=${encodeURIComponent(`${mockBase}/page`)}`);
    expect(response.status).toBe(200);
    expect(response.body.url).toBe(`${mockBase}/page`);
    expect(response.body.html).toContain(`<base href="${mockBase}/page">`);
    expect(response.body.html).toContain("/design-mode.js");
    expect(response.body.html).toMatch(/<head>\n<base href="[^"]+">/);
    expect(response.body.token).toMatch(/^[a-f0-9]{32}$/);
    expect(response.body.html).toMatch(new RegExp(`<script src="http://[^"]+/design-mode\\.js" data-berth-token="${response.body.token}"></script>\\n</body>`));
    expect(response.body.html).toContain("<h1>Demo page</h1>");
  });

  it("adds the base tag at the top when a page has no head element", async () => {
    const second = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<div>fragment page</div>");
    });
    await new Promise<void>((resolve) => second.listen(0, "127.0.0.1", resolve));
    const address = second.address();
    if (!address || typeof address === "string") throw new Error("Mock did not bind");
    try {
      const response = await get(ctx.server, `/api/browser/preview?url=${encodeURIComponent(`http://127.0.0.1:${address.port}/`)}`);
      expect(response.status).toBe(200);
      expect(response.body.html.startsWith(`<base href="http://127.0.0.1:${address.port}/">`)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => second.close(() => resolve()));
    }
  });

  it("rejects invalid URLs, non-http schemes and non-HTML responses", async () => {
    expect((await get(ctx.server, "/api/browser/preview")).status).toBe(400);
    expect((await get(ctx.server, "/api/browser/preview?url=not-a-url")).status).toBe(400);
    expect((await get(ctx.server, `/api/browser/preview?url=${encodeURIComponent("file:///etc/passwd")}`)).status).toBe(400);
    const json = await get(ctx.server, `/api/browser/preview?url=${encodeURIComponent(`${mockBase}/json`)}`);
    expect(json.status).toBe(400);
    expect(json.body.error).toMatch(/must return an HTML page/);
    const missing = await get(ctx.server, `/api/browser/preview?url=${encodeURIComponent(`${mockBase}/missing`)}`);
    expect(missing.status).toBe(502);
    expect(missing.body.error).toContain("HTTP 404");
  });

  it("refuses public, link-local and credentialed preview targets, including redirects", async () => {
    const linkLocal = await get(ctx.server, `/api/browser/preview?url=${encodeURIComponent("http://169.254.169.254/latest/meta-data/")}`);
    expect(linkLocal.status).toBe(400);
    expect(linkLocal.body.error).toMatch(/local or private-network/);
    const publicIp = await get(ctx.server, `/api/browser/preview?url=${encodeURIComponent("http://8.8.8.8/")}`);
    expect(publicIp.status).toBe(400);
    const lookupFailure = await get(ctx.server, `/api/browser/preview?url=${encodeURIComponent("http://does-not-exist.invalid/")}`);
    expect(lookupFailure.status).toBe(400);
    const localTld = await get(ctx.server, `/api/browser/preview?url=${encodeURIComponent("http://does-not-exist.local/")}`);
    expect(localTld.status).toBe(400);
    const creds = await get(ctx.server, `/api/browser/preview?url=${encodeURIComponent(`${mockBase.replace("http://", "http://user:pass@")}/page`)}`);
    expect(creds.status).toBe(400);
    expect(creds.body.error).toMatch(/credentials/);
    const redirect = await get(ctx.server, `/api/browser/preview?url=${encodeURIComponent(`${mockBase}/redirect`)}`);
    expect(redirect.status).toBe(400);
    expect(redirect.body.error).toMatch(/local or private-network/);
  });

  it("reports a 502 when the preview target is unreachable", async () => {
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    if (!address || typeof address === "string") throw new Error("Probe did not bind");
    const closedPort = address.port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const response = await get(ctx.server, `/api/browser/preview?url=${encodeURIComponent(`http://127.0.0.1:${closedPort}/`)}`);
    expect(response.status).toBe(502);
    expect(response.body.error).toContain("Preview request failed");
  });

  it("serves the design-mode helper script", async () => {
    const response = await get(ctx.server, "/design-mode.js");
    expect(response.status).toBe(200);
    expect(String(response.headers["content-type"])).toContain("text/javascript");
    expect(response.raw.length).toBeGreaterThan(50);
    expect(response.raw).toContain("berth");
  });
});

describe("embedded web UI static serving", () => {
  it("serves the built web app with SPA fallback and does not expose missing assets as HTML", async () => {
    const webDir = fs.mkdtempSync(path.join(os.tmpdir(), "berth-web-"));
    fs.mkdirSync(path.join(webDir, "assets"));
    fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>Berth</title><div id=\"root\"></div>");
    fs.writeFileSync(path.join(webDir, "assets", "app.js"), "console.log('berth');");
    fs.writeFileSync(path.join(webDir, "manifest.webmanifest"), "{\"name\":\"Berth\"}");
    const ctx = await setupServer({ overrides: { webDist: webDir } });
    try {
      const root = await get(ctx.server, "/");
      expect(root.status).toBe(200);
      expect(String(root.headers["content-type"])).toContain("text/html");
      expect(root.raw).toContain("<div id=\"root\"></div>");
      expect(root.headers["cache-control"]).toBe("no-cache");
      expect(root.headers["x-content-type-options"]).toBe("nosniff");

      const asset = await get(ctx.server, "/assets/app.js");
      expect(asset.status).toBe(200);
      expect(String(asset.headers["content-type"])).toContain("text/javascript");
      expect(asset.headers["cache-control"]).toContain("immutable");
      expect(asset.raw).toContain("console.log");

      const manifest = await get(ctx.server, "/manifest.webmanifest");
      expect(manifest.status).toBe(200);
      expect(String(manifest.headers["content-type"])).toContain("application/manifest+json");

      const spa = await get(ctx.server, "/workspace/some-deep-route");
      expect(spa.status).toBe(200);
      expect(spa.raw).toContain("<div id=\"root\"></div>");

      const missingAsset = await get(ctx.server, "/assets/missing.js");
      expect(missingAsset.status).toBe(404);
      const missingApi = await get(ctx.server, "/api/unknown");
      expect(missingApi.status).toBe(404);
      expect(missingApi.body).toEqual({ error: "Not found" });
      const traversal = await get(ctx.server, "/..%2f..%2fetc%2fpasswd");
      expect([400, 404]).toContain(traversal.status);
    } finally {
      await ctx.close();
      fs.rmSync(webDir, { recursive: true, force: true });
    }
  });

  it("explains how to build the web UI when the dist folder is missing", async () => {
    const webDir = path.join(os.tmpdir(), `berth-web-missing-${process.pid}-${Date.now()}`);
    const ctx = await setupServer({ overrides: { webDist: webDir } });
    try {
      const response = await get(ctx.server, "/");
      expect(response.status).toBe(200);
      expect(response.raw).toContain("The web UI is not built");
    } finally {
      await ctx.close();
    }
  });
});

function parseSseFrames(buffer: string): any[] {
  const events: any[] = [];
  for (const block of buffer.split("\n\n")) {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6))
      .join("\n");
    if (!data) continue;
    try {
      events.push(JSON.parse(data));
    } catch {
      // A frame may be partially received; the caller only inspects complete ones.
    }
  }
  return events;
}

async function readSseUntil(reader: ReadableStreamDefaultReader<Uint8Array>, predicate: (buffer: string) => boolean, timeout = 6000): Promise<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeout;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`SSE read timed out. Buffer: ${buffer.slice(0, 400)}`);
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`SSE read timed out. Buffer: ${buffer.slice(0, 400)}`)), remaining);
    });
    const result = await Promise.race([reader.read(), timeoutPromise]);
    if (timer) clearTimeout(timer);
    if (result.done) break;
    buffer += decoder.decode(result.value, { stream: true });
    if (predicate(buffer)) return buffer;
  }
  throw new Error(`SSE stream ended early. Buffer: ${buffer.slice(0, 400)}`);
}

describe("SSE and WebSocket streams", () => {
  let ctx: TestServer;
  let base: string;
  const token = "stream-token";
  let project: any;

  beforeEach(async () => {
    ctx = await setupServer({ overrides: { token } });
    await ctx.server.app.listen({ port: 0, host: "127.0.0.1" });
    const address = ctx.server.app.server.address();
    if (!address || typeof address === "string") throw new Error("Server did not bind");
    base = `http://127.0.0.1:${address.port}`;
    const created = await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ path: ctx.repo }),
    });
    if (created.status !== 201) throw new Error(`stream project setup failed: ${created.status} ${await created.text()}`);
    project = (await created.json()).project;
  });

  afterEach(async () => {
    await ctx.close();
  });

  function wsUrl(sessionId: string, tokenValue: string | null = token): string {
    const query = new URLSearchParams({ sessionId });
    if (tokenValue !== null) query.set("token", tokenValue);
    return `ws://127.0.0.1:${new URL(base).port}/ws?${query.toString()}`;
  }

  it("requires a bearer header for SSE and does not accept a query token for API routes", async () => {
    const sse = await fetch(`${base}/api/events`);
    expect(sse.status).toBe(401);
    const viaQuery = await fetch(`${base}/api/workspaces?token=${token}`);
    expect(viaQuery.status).toBe(401);
  });

  it("streams hello and workspace events over SSE to an authenticated client", async () => {
    const controller = new AbortController();
    const response = await fetch(`${base}/api/events`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
    expect(response.status).toBe(200);
    expect(String(response.headers.get("content-type"))).toContain("text/event-stream");
    const reader = response.body!.getReader();
    try {
      const helloBuffer = await readSseUntil(reader, (buffer) => parseSseFrames(buffer).some((event) => event.type === "hello"));
      const hello = parseSseFrames(helloBuffer).find((event) => event.type === "hello");
      expect(hello).toMatchObject({ type: "hello", version: "0.1.0" });
      const created = await fetch(`${base}/api/workspaces`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ projectId: project.id, title: "SSE workspace" }),
      });
      expect(created.status).toBe(201);
      const workspace = (await created.json()).workspace;
      const updateBuffer = await readSseUntil(reader, (buffer) =>
        parseSseFrames(buffer).some((event) => event.type === "workspace" && event.workspace?.id === workspace.id),
      );
      const update = parseSseFrames(updateBuffer).find((event) => event.type === "workspace" && event.workspace?.id === workspace.id);
      expect(update.workspace).toMatchObject({ id: workspace.id, title: "SSE workspace", state: "idle" });
    } finally {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    }
  });

  it("closes WebSocket connections with bad tokens or unknown sessions", async () => {
    const WebSocketImpl = (globalThis as any).WebSocket;
    const closeInfo = (url: string): Promise<{ code: number; reason: string }> =>
      new Promise((resolve, reject) => {
        const socket = new WebSocketImpl(url);
        const timer = setTimeout(() => {
          try {
            socket.close();
          } catch {
            // ignore
          }
          reject(new Error("WebSocket close timed out"));
        }, 4000);
        socket.addEventListener("close", (event: any) => {
          clearTimeout(timer);
          resolve({ code: event.code, reason: event.reason });
        });
        socket.addEventListener("error", () => undefined);
      });
    const wrongToken = await closeInfo(wsUrl("sess_any", "wrong"));
    expect(wrongToken.code).toBe(1008);
    const missingToken = await closeInfo(wsUrl("sess_any", null));
    expect(missingToken.code).toBe(1008);
    const unknownSession = await closeInfo(wsUrl("sess_missing", token));
    expect(unknownSession.code).toBe(1008);
    expect(unknownSession.reason).toContain("Session not found");
  });

  it("replays output, streams live output, answers ping and forwards terminal input over WebSocket", async () => {
    ctx.server.config.idleTimeoutMs = 30_000;
    const auth = { authorization: `Bearer ${token}` };
    const createdWorkspace = await post(ctx.server, "/api/workspaces", { projectId: project.id, title: "WS terminal", initialMessage: "Begin [interactive] [file=ws.txt] [content=start]" }, auth);
    expect(createdWorkspace.status).toBe(201);
    const workspace = createdWorkspace.body.workspace;
    const detail = await waitFor(
      async () => (await get(ctx.server, `/api/workspaces/${workspace.id}`, auth)).body,
      (body) => Boolean(body.sessions[0]) && body.workspace.state === "working",
      { label: "workspace session for ws" },
    );
    const sessionId = detail.sessions[0].id as string;
    // Wait until the agent has emitted its prompt so the echo can be asserted.
    await waitFor(async () => (await get(ctx.server, `/api/sessions/${sessionId}`, auth)).body, (body) => body.output.includes("Interactive session ready"), {
      label: "interactive prompt before ws",
    });

    const WebSocketImpl = (globalThis as any).WebSocket;
    const socket = new WebSocketImpl(wsUrl(sessionId));
    const messages: any[] = [];
    const waiters: (() => void)[] = [];
    socket.addEventListener("message", (event: any) => {
      try {
        messages.push(JSON.parse(String(event.data)));
      } catch {
        // ignore
      }
      for (const notify of waiters.splice(0)) notify();
    });
    const waitForMessage = (predicate: (message: any) => boolean, timeout = 6000): Promise<void> =>
      new Promise((resolve, reject) => {
        const check = (): void => {
          if (messages.some(predicate)) {
            clearTimeout(timer);
            resolve();
          }
        };
        const timer = setTimeout(() => reject(new Error(`WS message timed out. Got: ${JSON.stringify(messages).slice(0, 400)}`)), timeout);
        waiters.push(check);
        check();
      });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS open timed out")), 4000);
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("WS connection failed"));
      });
    });
    try {
      await waitForMessage((message) => message.type === "replay");
      await waitForMessage((message) => message.type === "status");
      const replay = messages.find((message) => message.type === "replay");
      expect(replay.data).toContain("Interactive session ready");
      expect(messages.find((message) => message.type === "status").running).toBe(true);

      socket.send(JSON.stringify({ type: "ping" }));
      await waitForMessage((message) => message.type === "pong");

      socket.send(JSON.stringify({ type: "input", data: "hello from ws\n" }));
      await waitForMessage((message) => message.type === "output" && String(message.data).includes("Follow-up applied: hello from ws"));
      const session = (await get(ctx.server, `/api/sessions/${sessionId}`, auth)).body;
      expect(session.running).toBe(true);
    } finally {
      socket.close();
    }
    // Closing the terminal stream does not kill the agent; it keeps running until stopped or done.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await get(ctx.server, `/api/sessions/${sessionId}`, auth)).body.running).toBe(true);
    await post(ctx.server, `/api/workspaces/${workspace.id}/stop`, {}, auth);
    await waitFor(async () => (await get(ctx.server, `/api/sessions/${sessionId}`, auth)).body, (body) => body.running === false, { timeout: 8000, label: "ws session stop" });
  });

  it("keeps webhooks exempt from bearer auth when a token is configured", async () => {
    const body = JSON.stringify({ task: "x" });
    const response = await request(ctx.server, "POST", "/api/webhooks/generic/missing-bot", body, {
      "content-type": "application/json",
      "x-berth-signature": hmacHex("secret", body),
    });
    expect(response.status).toBe(404);
    expect(response.body.error).toMatch(/Bot not found/);
    await fetch(`${base}/api/health`).then((health) => expect(health.status).toBe(200));
  });
});
