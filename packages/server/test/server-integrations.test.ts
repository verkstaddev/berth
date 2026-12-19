import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createProject,
  createWorkspace,
  get,
  gitSync,
  initRepo,
  post,
  put,
  setupServer,
  waitForWorkspace,
  type TestServer,
} from "./helpers.js";

type MockMode = "ok" | "githubError" | "linearError" | "emptyChecks" | "emptyComments" | "badPr";

interface MockRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface MockApi {
  baseUrl: string;
  requests: MockRequest[];
  setMode: (mode: MockMode) => void;
  close: () => Promise<void>;
}

async function startMock(): Promise<MockApi> {
  const requests: MockRequest[] = [];
  let mode: MockMode = "ok";
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: request.method ?? "GET", path: url.pathname + url.search, headers: request.headers, body });
      const send = (status: number, data: unknown): void => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(data));
      };
      const pathname = url.pathname;
      if (pathname === "/graphql") {
        if (mode === "linearError") {
          send(200, { errors: [{ message: "bad token" }] });
          return;
        }
        send(200, {
          data: {
            issues: {
              nodes: [
                { id: "iss-1", identifier: "ENG-101", title: "Fix login loop", description: "Redirects forever.", url: "https://linear.app/acme/issue/ENG-101", updatedAt: "2026-01-02T10:00:00.000Z", state: { name: "Todo" } },
              ],
            },
          },
        });
        return;
      }
      if (pathname.startsWith("/repos/acme/broken/")) {
        send(403, { message: "Resource not accessible by integration" });
        return;
      }
      if (request.method === "GET" && (pathname === "/repos/acme/demo/issues" || pathname === "/repos/acme/demo/pulls")) {
        if (mode === "githubError") {
          send(500, { message: "boom" });
          return;
        }
        if (pathname === "/repos/acme/demo/issues") {
          send(200, [
            { number: 12, title: "Login fails on Safari", body: "Steps to reproduce.", html_url: "https://github.com/acme/demo/issues/12", labels: [{ name: "bug" }, "help wanted"], user: { login: "alice" }, updated_at: "2026-01-03T00:00:00Z" },
            { number: 13, title: "A pull request in the issues feed", body: "", html_url: "https://github.com/acme/demo/pull/13", labels: [], user: { login: "bob" }, updated_at: "2026-01-04T00:00:00Z", pull_request: { url: "https://api.github.com/repos/acme/demo/pulls/13" } },
          ]);
          return;
        }
        send(200, [
          { number: 7, title: "Add search", html_url: "https://github.com/acme/demo/pull/7", user: { login: "carol" }, head: { ref: "feature/search" }, base: { ref: "main" }, draft: false },
          { number: 8, title: "Draft refactor", html_url: "https://github.com/acme/demo/pull/8", user: { login: "dave" }, head: { ref: "refactor" }, base: { ref: "main" }, draft: true },
        ]);
        return;
      }
      if (pathname.startsWith("/repos/")) {
        if (mode === "githubError") {
          send(500, { message: "boom" });
          return;
        }
        if (pathname === "/repos/acme/demo/pulls" && request.method === "POST") {
          if (mode === "badPr") send(201, {});
          else send(201, { html_url: "https://github.com/acme/demo/pull/9", number: 9 });
          return;
        }
        if (pathname === "/repos/acme/demo/pulls/9") {
          send(500, { message: "simulated failure" });
          return;
        }
        if (/^\/repos\/acme\/demo\/commits\/[0-9a-f]+\/check-runs$/.test(pathname)) {
          if (mode === "emptyChecks") {
            send(200, { check_runs: [{ name: "build", conclusion: "success" }] });
            return;
          }
          send(200, {
            check_runs: [
              { name: "build", conclusion: "failure", details_url: "https://github.com/acme/demo/runs/1", output: { title: "Build failed", summary: "Tests failed on Linux." } },
              { name: "lint", conclusion: "success" },
              { name: "e2e", conclusion: "timed_out", output: { text: "Timed out after 10m." } },
            ],
          });
          return;
        }
        if (pathname === "/repos/acme/demo/pulls/7/comments") {
          if (mode === "emptyComments") {
            send(200, []);
            return;
          }
          send(200, [{ user: { login: "alice" }, path: "src/app.ts", line: 12, body: "Please rename this variable." }]);
          return;
        }
        if (pathname === "/repos/acme/demo/issues/7/comments") {
          if (mode === "emptyComments") {
            send(200, []);
            return;
          }
          send(200, [{ user: { login: "bob" }, body: "Looks good, fix the lint error." }]);
          return;
        }
      }
      send(404, { message: `No mock route for ${request.method} ${pathname}` });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Mock server did not bind");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    setMode: (next) => {
      mode = next;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("settings and token handling", () => {
  let mock: MockApi;
  let ctx: TestServer;
  beforeEach(async () => {
    mock = await startMock();
    ctx = await setupServer({ overrides: { githubApiBase: mock.baseUrl, linearApiBase: `${mock.baseUrl}/graphql` } });
  });
  afterEach(async () => {
    await ctx.close();
    await mock.close();
  });

  it("starts with no tokens configured and never exposes tokens", async () => {
    const response = await get(ctx.server, "/api/settings");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      github: { configured: false },
      linear: { configured: false },
      home: path.resolve(ctx.home),
      idleTimeoutSec: 1,
      version: "0.1.0",
    });
    expect(response.raw).not.toContain("github_token");
    expect(response.raw).not.toContain("linear_token");
    expect((await get(ctx.server, "/api/integrations/status")).body).toEqual({ github: { configured: false }, linear: { configured: false } });
  });

  it("stores and clears GitHub and Linear tokens without returning them", async () => {
    const saved = await put(ctx.server, "/api/settings", { githubToken: "ghp_super_secret", linearToken: "lin_super_secret" });
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ github: { configured: true }, linear: { configured: true } });
    expect(saved.raw).not.toContain("ghp_super_secret");
    expect(saved.raw).not.toContain("lin_super_secret");
    const read = await get(ctx.server, "/api/settings");
    expect(read.body.github.configured).toBe(true);
    expect(read.raw).not.toContain("ghp_super_secret");
    expect(ctx.server.store.getSetting("github_token")).toBe("ghp_super_secret");
    const cleared = await put(ctx.server, "/api/settings", { githubToken: "" });
    expect(cleared.body).toEqual({ github: { configured: false }, linear: { configured: true } });
    expect(ctx.server.store.getSetting("github_token")).toBeUndefined();
    expect(mock.requests).toHaveLength(0);
  });

  it("validates settings inputs", async () => {
    const ignored = await put(ctx.server, "/api/settings", { githubToken: 42 });
    expect(ignored.status).toBe(200);
    expect(ignored.body.github.configured).toBe(false);
    expect((await put(ctx.server, "/api/settings", { githubToken: "x".repeat(501) })).status).toBe(400);
    expect((await put(ctx.server, "/api/settings", { linearToken: "y".repeat(501) })).status).toBe(400);
    expect((await get(ctx.server, "/api/settings")).body.github.configured).toBe(false);
  });
});

describe("GitHub and Linear panels", () => {
  let mock: MockApi;
  let ctx: TestServer;
  beforeEach(async () => {
    mock = await startMock();
    ctx = await setupServer({ repo: { remote: "https://github.com/acme/demo.git" }, overrides: { githubApiBase: mock.baseUrl, linearApiBase: `${mock.baseUrl}/graphql` } });
  });
  afterEach(async () => {
    await ctx.close();
    await mock.close();
  });

  it("returns graceful empty states without tokens and makes no network requests", async () => {
    for (const url of ["/api/integrations/github/issues", "/api/integrations/github/pulls", "/api/integrations/linear/issues"]) {
      const response = await get(ctx.server, url);
      expect(response.status, url).toBe(200);
      expect(response.body, url).toMatchObject({ configured: false, items: [] });
    }
    expect(mock.requests).toHaveLength(0);
  });

  it("lists issues for projects with a GitHub remote, filters out pull requests and sends auth headers", async () => {
    await put(ctx.server, "/api/settings", { githubToken: "ghp_test" });
    const project = await createProject(ctx.server, ctx.repo);
    const response = await get(ctx.server, "/api/integrations/github/issues");
    expect(response.status).toBe(200);
    expect(response.body.configured).toBe(true);
    expect(response.body.repositories).toEqual(["acme/demo"]);
    expect(response.body.items).toEqual([
      {
        number: 12,
        title: "Login fails on Safari",
        body: "Steps to reproduce.",
        url: "https://github.com/acme/demo/issues/12",
        labels: ["bug", "help wanted"],
        author: "alice",
        updatedAt: "2026-01-03T00:00:00Z",
        repository: "acme/demo",
        projectId: project.id,
      },
    ]);
    expect(mock.requests).toHaveLength(1);
    const request = mock.requests[0]!;
    expect(request.path).toBe("/repos/acme/demo/issues?state=open&per_page=50&sort=updated");
    expect(request.headers.authorization).toBe("Bearer ghp_test");
    expect(request.headers["x-github-api-version"]).toBe("2022-11-28");
    expect(request.headers["user-agent"]).toBe("berth");
  });

  it("lists GitHub pull requests from the repository endpoint and scopes them to the project", async () => {
    await put(ctx.server, "/api/settings", { githubToken: "ghp_test" });
    const project = await createProject(ctx.server, ctx.repo);
    const response = await get(ctx.server, "/api/integrations/github/pulls");
    expect(response.status).toBe(200);
    expect(response.body.configured).toBe(true);
    expect(response.body.items).toEqual([
      { number: 7, title: "Add search", url: "https://github.com/acme/demo/pull/7", author: "carol", head: "feature/search", base: "main", draft: false, repository: "acme/demo", projectId: project.id },
      { number: 8, title: "Draft refactor", url: "https://github.com/acme/demo/pull/8", author: "dave", head: "refactor", base: "main", draft: true, repository: "acme/demo", projectId: project.id },
    ]);
    expect(mock.requests[0]!.path).toBe("/repos/acme/demo/pulls?state=open&per_page=50&sort=updated");
  });

  it("keeps loading other repositories when one repository fails", async () => {
    await put(ctx.server, "/api/settings", { githubToken: "ghp_test" });
    await createProject(ctx.server, ctx.repo);
    const second = initRepo(path.join(ctx.root, "second-repo"), { remote: "https://github.com/acme/broken.git" });
    await createProject(ctx.server, second);
    const issues = await get(ctx.server, "/api/integrations/github/issues");
    expect(issues.status).toBe(200);
    expect(issues.body.repositories).toEqual(["acme/demo", "acme/broken"]);
    expect(issues.body.items.map((item: any) => item.number)).toEqual([12]);
    expect(issues.body.errors).toHaveLength(1);
    expect(issues.body.errors[0]).toContain("acme/broken");
    expect(issues.body.errors[0]).toContain("403");
    const pulls = await get(ctx.server, "/api/integrations/github/pulls");
    expect(pulls.status).toBe(200);
    expect(pulls.body.items.map((item: any) => item.number)).toEqual([7, 8]);
    expect(pulls.body.errors).toHaveLength(1);
    expect(pulls.body.errors[0]).toContain("acme/broken");
  });

  it("returns no GitHub items when no project has a GitHub remote", async () => {
    await put(ctx.server, "/api/settings", { githubToken: "ghp_test" });
    for (const url of ["/api/integrations/github/issues", "/api/integrations/github/pulls"]) {
      const response = await get(ctx.server, url);
      expect(response.status, url).toBe(200);
      expect(response.body).toEqual({ configured: true, items: [], repositories: [], errors: [] });
    }
    expect(mock.requests).toHaveLength(0);
  });

  it("queries Linear issues with the raw token and maps nodes", async () => {
    await put(ctx.server, "/api/settings", { linearToken: "lin_api_test" });
    const response = await get(ctx.server, "/api/integrations/linear/issues");
    expect(response.status).toBe(200);
    expect(response.body.configured).toBe(true);
    expect(response.body.items).toEqual([
      {
        id: "iss-1",
        identifier: "ENG-101",
        title: "Fix login loop",
        description: "Redirects forever.",
        url: "https://linear.app/acme/issue/ENG-101",
        state: "Todo",
        updatedAt: "2026-01-02T10:00:00.000Z",
      },
    ]);
    const request = mock.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.path).toBe("/graphql");
    expect(request.headers.authorization).toBe("lin_api_test");
    expect(JSON.parse(request.body).query).toContain("issues(first: 50");
  });

  it("reports upstream GitHub and Linear errors as 502 responses", async () => {
    await put(ctx.server, "/api/settings", { githubToken: "ghp_test", linearToken: "lin_api_test" });
    await createProject(ctx.server, ctx.repo);
    mock.setMode("githubError");
    const issues = await get(ctx.server, "/api/integrations/github/issues");
    expect(issues.status).toBe(502);
    expect(issues.body.error).toContain("GitHub issues returned HTTP 500: boom");
    const pulls = await get(ctx.server, "/api/integrations/github/pulls");
    expect(pulls.status).toBe(502);
    mock.setMode("linearError");
    const linear = await get(ctx.server, "/api/integrations/linear/issues");
    expect(linear.status).toBe(502);
    expect(linear.body.error).toContain("Linear returned an error: bad token");
  });

  it("sends failing checks and PR comments back to the agent", async () => {
    await put(ctx.server, "/api/settings", { githubToken: "ghp_test" });
    const project = await createProject(ctx.server, ctx.repo);
    const workspace = await createWorkspace(ctx.server, project.id, { title: "PR workspace", initialMessage: "[file=change.txt] [content=changed]" });
    await waitForWorkspace(ctx.server, workspace.id, ["review"]);
    ctx.server.store.updateWorkspace(workspace.id, { pr_url: "https://github.com/acme/demo/pull/7", pr_number: 7 });

    const checks = await post(ctx.server, `/api/workspaces/${workspace.id}/review/feedback`, { kind: "checks" });
    expect(checks.status).toBe(200);
    expect(checks.body).toMatchObject({ sent: true, kind: "checks" });
    expect(checks.body.sessionId).toBeTruthy();
    const session = await get(ctx.server, `/api/sessions/${checks.body.sessionId}`);
    const checksMessage = session.body.messages.filter((message: any) => message.role === "user").pop();
    expect(checksMessage.content).toContain("Failing checks were reported on your pull request.");
    expect(checksMessage.content).toContain("- build: failure — Tests failed on Linux. (https://github.com/acme/demo/runs/1)");
    expect(checksMessage.content).toContain("- e2e: timed_out — Timed out after 10m.");
    expect(checksMessage.content).not.toContain("lint:");
    expect(mock.requests.some((request) => /\/repos\/acme\/demo\/commits\/[0-9a-f]+\/check-runs\?per_page=100$/.test(request.path))).toBe(true);
    await waitForWorkspace(ctx.server, workspace.id, ["review", "idle", "needs_input"]);

    const comments = await post(ctx.server, `/api/workspaces/${workspace.id}/review/feedback`, { kind: "comments" });
    expect(comments.status).toBe(200);
    expect(comments.body).toMatchObject({ sent: true, kind: "comments" });
    const after = await get(ctx.server, `/api/sessions/${comments.body.sessionId}`);
    const commentMessage = after.body.messages.filter((message: any) => message.role === "user").pop();
    expect(commentMessage.content).toContain("Review comments were left on your pull request.");
    expect(commentMessage.content).toContain("Review comment by alice on src/app.ts:12:\nPlease rename this variable.");
    expect(commentMessage.content).toContain("PR comment by bob:\nLooks good, fix the lint error.");
    expect(mock.requests.filter((request) => /\/pulls\/7\/comments|\/issues\/7\/comments/.test(request.path))).toHaveLength(2);
  });

  it("reports when there are no failing checks or PR comments to send", async () => {
    await put(ctx.server, "/api/settings", { githubToken: "ghp_test" });
    const project = await createProject(ctx.server, ctx.repo);
    const workspace = await createWorkspace(ctx.server, project.id, { title: "Clean PR", initialMessage: "[nochange]" });
    await waitForWorkspace(ctx.server, workspace.id, ["idle"]);
    ctx.server.store.updateWorkspace(workspace.id, { pr_url: "https://github.com/acme/demo/pull/7", pr_number: 7 });
    mock.setMode("emptyChecks");
    const noChecks = await post(ctx.server, `/api/workspaces/${workspace.id}/review/feedback`, { kind: "checks" });
    expect(noChecks.status).toBe(400);
    expect(noChecks.body.error).toMatch(/No failing checks/);
    mock.setMode("emptyComments");
    const noComments = await post(ctx.server, `/api/workspaces/${workspace.id}/review/feedback`, { kind: "comments" });
    expect(noComments.status).toBe(400);
    expect(noComments.body.error).toMatch(/No PR comments/);
  });

  it("validates PR feedback preconditions directly on the integration service", async () => {
    const project = await createProject(ctx.server, ctx.repo);
    const workspace = await createWorkspace(ctx.server, project.id, { title: "No PR yet" });
    const row = ctx.server.store.getWorkspace(workspace.id)!;
    await expect(ctx.server.integrations.failingChecks(row)).rejects.toMatchObject({ statusCode: 400 });
    await expect(ctx.server.integrations.pullRequestComments(row)).rejects.toMatchObject({ statusCode: 400 });
    ctx.server.store.updateWorkspace(row.id, { pr_url: "https://github.com/acme/demo/pull/7", pr_number: 7 });
    await expect(ctx.server.integrations.failingChecks({ ...row, pr_url: "https://github.com/acme/demo/pull/7", pr_number: 7 })).rejects.toThrow(/GitHub token/);
    await put(ctx.server, "/api/settings", { githubToken: "ghp_test" });
    gitSync(ctx.repo, ["remote", "remove", "origin"]);
    await expect(ctx.server.integrations.failingChecks({ ...row, pr_url: "https://github.com/acme/demo/pull/7", pr_number: 7 })).rejects.toThrow(/no GitHub origin remote/);
  });
});

describe("GitHub client methods and PR flow", () => {
  let mock: MockApi;
  let ctx: TestServer;
  beforeEach(async () => {
    mock = await startMock();
    ctx = await setupServer({ repo: { remote: "https://github.com/acme/demo.git" }, overrides: { githubApiBase: mock.baseUrl, linearApiBase: `${mock.baseUrl}/graphql` } });
  });
  afterEach(async () => {
    await ctx.close();
    await mock.close();
  });

  it("refuses to push branch names that are not berth workspace branches", async () => {
    const integrations = ctx.server.integrations;
    await expect(integrations.pushBranch(ctx.repo, "main", "tok")).rejects.toThrow(/Refusing to push/);
    await expect(integrations.pushBranch(ctx.repo, "feature/x", "tok")).rejects.toThrow(/Refusing to push/);
    await expect(integrations.pushBranch(ctx.repo, "berth/../evil", "tok")).rejects.toThrow(/Refusing to push/);
    expect(mock.requests).toHaveLength(0);
  });

  it("creates a pull request through the GitHub API and surfaces API errors", async () => {
    const integrations = ctx.server.integrations;
    const created = await integrations.openPullRequest({ owner: "acme", repo: "demo", head: "berth/x", base: "main", title: "Title", body: "Body", token: "ghp_test" });
    expect(created).toEqual({ url: "https://github.com/acme/demo/pull/9", number: 9 });
    const request = mock.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.path).toBe("/repos/acme/demo/pulls");
    expect(request.headers.authorization).toBe("Bearer ghp_test");
    expect(JSON.parse(request.body)).toEqual({ title: "Title", body: "Body", head: "berth/x", base: "main" });
    mock.setMode("badPr");
    await expect(integrations.openPullRequest({ owner: "acme", repo: "demo", head: "berth/x", base: "main", title: "Title", body: "Body", token: "ghp_test" })).rejects.toThrow(/did not return a pull request URL/);
    mock.setMode("githubError");
    await expect(integrations.openPullRequest({ owner: "acme", repo: "demo", head: "berth/x", base: "main", title: "Title", body: "Body", token: "ghp_test" })).rejects.toMatchObject({ statusCode: 502 });
  });

  it("commits pending work, pushes and opens a PR through the workspace endpoint", async () => {
    await put(ctx.server, "/api/settings", { githubToken: "ghp_test_token" });
    const project = await createProject(ctx.server, ctx.repo);
    const workspace = await createWorkspace(ctx.server, project.id, { title: "PR flow", initialMessage: "[file=feature.txt] [content=feature work]" });
    const review = await waitForWorkspace(ctx.server, workspace.id, ["review"]);
    const real = ctx.server.workspaces.integrations!;
    const pushes: any[] = [];
    ctx.server.workspaces.integrations = {
      getSetting: (key) => real.getSetting(key),
      pushBranch: async (repoPath, branch, token) => {
        pushes.push({ repoPath, branch, token });
      },
      openPullRequest: async () => ({ url: "https://github.com/acme/demo/pull/9", number: 9 }),
      failingChecks: (row) => real.failingChecks(row),
      pullRequestComments: (row) => real.pullRequestComments(row),
    };
    const response = await post(ctx.server, `/api/workspaces/${workspace.id}/pr`, { title: "Add feature file", body: "Adds the feature.", commitMessage: "Add feature file" });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ url: "https://github.com/acme/demo/pull/9", number: 9 });
    expect(response.body.workspace.pr_url).toBe("https://github.com/acme/demo/pull/9");
    expect(response.body.workspace.pr_number).toBe(9);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ repoPath: fs.realpathSync(ctx.repo), branch: review.branch, token: "ghp_test_token" });
    const commit = gitSync(review.path, ["log", "-1", "--format=%s"]).trim();
    expect(commit).toBe("Add feature file");
    expect(gitSync(review.path, ["status", "--porcelain"]).trim()).toBe("");
    expect(gitSync(ctx.repo, ["branch", "--list", review.branch])).toContain(review.branch);
  });
});

