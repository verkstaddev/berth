import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBerthServer, type BerthServer } from "@berth/server";
import { runCli } from "../src/main.js";

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  json: any;
}

let tmp: string;
let repo: string;
let home: string;
let server: BerthServer;
let base: string;
let env: NodeJS.ProcessEnv;
let projectId: string;

function git(args: string[], cwd = repo): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function cli(args: string[], envOverrides: Partial<NodeJS.ProcessEnv> = {}): Promise<CliResult> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(args, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    env: { ...env, ...envOverrides },
  });
  let json: any = null;
  try {
    json = stdout.trim() ? JSON.parse(stdout) : null;
  } catch {
    json = null;
  }
  return { code, stdout, stderr, json };
}

async function api<T = any>(method: string, pathname: string, body?: unknown, target = base, token = ""): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${target}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${method} ${pathname}: ${response.status} ${text}`);
  return data as T;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForWorkspace(id: string, wants: string[], timeoutMs = 15_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  for (;;) {
    const detail = await api<{ workspace: any }>("GET", `/api/workspaces/${id}`);
    last = detail.workspace;
    if (wants.includes(last.state)) return last;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${id} to be one of ${wants.join(",")}; last state ${last.state}`);
    await sleep(80);
  }
}

async function createViaApi(title: string, task: string, start = true): Promise<any> {
  const body: Record<string, unknown> = { projectId, title, task };
  if (start) {
    body.initialMessage = task;
    body.start = false;
  }
  const result = await api<{ workspace: any }>("POST", "/api/workspaces", body);
  return result.workspace;
}

async function createBotViaApi(name: string): Promise<{ bot: any; webhookSecret: string }> {
  return api("POST", "/api/bots", { name, projectId, provider: "generic", agentConfigId: "fake-agent", webhookSecret: "bot-secret" });
}

function freshHome(label: string): string {
  const dir = path.join(tmp, `home-${label}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "berth-cli-"));
  repo = path.join(tmp, "repo");
  home = path.join(tmp, "home");
  fs.mkdirSync(repo, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "CLI Test"]);
  git(["config", "user.email", "cli-test@example.com"]);
  fs.writeFileSync(path.join(repo, "README.md"), "# CLI test repo\n\nHello from the test suite.\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "Initial commit"]);

  server = await createBerthServer({ home, schedulerIntervalMs: 0, maxOrchestrationWorkers: 3 });
  await server.app.listen({ port: 0, host: "127.0.0.1" });
  const address = server.app.server.address();
  if (!address || typeof address === "string") throw new Error("Server did not expose a port");
  base = `http://127.0.0.1:${address.port}`;
  env = {
    PATH: process.env.PATH,
    HOME: tmp,
    BERTH_HOME: home,
    BERTH_URL: base,
    BERTH_TOKEN: "",
  };
  const project = await api<{ project: { id: string } }>("POST", "/api/projects", { path: repo });
  projectId = project.project.id;
});

afterAll(async () => {
  await server.app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("help, version and connection errors", () => {
  it("prints help and lists the main command groups", async () => {
    const result = await cli(["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: berth");
    for (const word of ["serve", "workspace", "orchestrate", "bot", "schedule", "trigger", "doctor", "cleanup", "pair", "machines", "plugins", "themes", "open", "worker", "automation"]) {
      expect(result.stdout).toContain(word);
    }
    expect(result.stderr).toBe("");
  });

  it("prints the CLI version", async () => {
    const result = await cli(["--version"]);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("0.1.0");
  });

  it("fails with a clear message when the server is unreachable", async () => {
    const result = await cli(["status"], { BERTH_URL: "http://127.0.0.1:1" });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Cannot reach Berth");
    expect(result.stderr).toContain("http://127.0.0.1:1");
  });

  it("reports API errors for unknown workspaces", async () => {
    const result = await cli(["workspace", "show", "no-such-workspace"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Workspace not found");
    expect(result.stderr).toContain("404");
  });

  it("reports API errors for an unknown agent on create", async () => {
    const result = await cli(["workspace", "create", "--repo", repo, "--title", "Bad agent", "--agent", "nope"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/agent/i);
  });

  it("returns a non-zero exit for missing required options", async () => {
    const result = await cli(["bot", "create", "--name", "Missing repo"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/required option/i);
  });
});

describe("status, workspace create, list, show, run, diff", () => {
  it("status reports an empty fleet in text and JSON", async () => {
    // This is the first test that talks to the shared fleet, so it is still empty.
    const localEnv = { BERTH_HOME: freshHome("empty") };
    const text = await cli(["status"], localEnv);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("No workspaces yet");
    const json = await cli(["--json", "status"], localEnv);
    expect(json.code).toBe(0);
    expect(json.json.workspaces).toEqual([]);
  });

  it("creates a workspace from a repo, starts the fake agent, and shows live state", async () => {
    const task = "Create a greeting file for the CLI [file=cli-hello.txt] [content=hello from the CLI]";
    const created = await cli(["workspace", "create", "--repo", repo, "--title", "CLI hello", "--task", task, "--agent", "fake-agent", "--start", "--json"]);
    expect(created.code).toBe(0);
    expect(created.json.workspace.title).toBe("CLI hello");
    expect(created.json.workspace.branch.startsWith("berth/")).toBe(true);
    expect(created.json.workspace.state).toBe("working");
    const id = created.json.workspace.id as string;
    const settled = await waitForWorkspace(id, ["review", "needs_input", "idle"]);
    expect(settled.state).toBe("review");
    expect(fs.existsSync(path.join(settled.path, "cli-hello.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(settled.path, "cli-hello.txt"), "utf8")).toContain("hello from the CLI");
    expect(git(["branch", "--list", settled.branch])).not.toBe("");
    expect(git(["worktree", "list", "--porcelain"])).toContain(settled.path);
  });

  it("creates a workspace in text mode with id, branch and path in the output", async () => {
    const result = await cli(["workspace", "create", "--repo", repo, "--title", "Text create", "--task", "Idle task"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Created workspace");
    expect(result.stdout).toContain("Text create");
    expect(result.stdout).toContain("branch:");
    expect(result.stdout).toContain("state:  idle");
    expect(result.stdout).toMatch(/berth\/text-create-[0-9a-f]+/);
  });

  it("lists workspaces as a table and as JSON", async () => {
    const ws = await createViaApi("Listed workspace", "Show me in the list", false);
    const text = await cli(["workspace", "list"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("ID");
    expect(text.stdout).toContain("STATE");
    expect(text.stdout).toContain(ws.id);
    expect(text.stdout).toContain("Listed workspace");
    const json = await cli(["workspace", "list", "--json"]);
    expect(json.code).toBe(0);
    expect(Array.isArray(json.json.workspaces)).toBe(true);
    const entry = json.json.workspaces.find((item: any) => item.id === ws.id);
    expect(entry.title).toBe("Listed workspace");
    expect(entry.project_name).toBeTruthy();
    expect(entry.summary).toBeTruthy();
  });

  it("shows one workspace in text and JSON forms", async () => {
    const ws = await createViaApi("Shown workspace", "Show details", false);
    const text = await cli(["workspace", "show", ws.id]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain(`Workspace ${ws.id}`);
    expect(text.stdout).toContain("title:   Shown workspace");
    expect(text.stdout).toContain(`branch:  ${ws.branch} into main`);
    expect(text.stdout).toContain("sessions: 0");
    const json = await cli(["workspace", "show", ws.id, "--json"]);
    expect(json.code).toBe(0);
    expect(json.json.workspace.id).toBe(ws.id);
    expect(json.json.project.repo_path).toBe(fs.realpathSync(repo));
    expect(json.json.sessions).toEqual([]);
  });

  it("runs a workspace agent, sends follow-ups to the same session, and prints the diff", async () => {
    const ws = await createViaApi("Run workspace", "Create a diff for the CLI [file=cli-diff.txt] [content=first version]", false);
    const first = await cli(["workspace", "run", ws.id, "-m", "Create a diff for the CLI [file=cli-diff.txt] [content=first version]", "--json"]);
    expect(first.code).toBe(0);
    expect(first.json.running).toBe(true);
    const sessionId = first.json.session.id as string;
    const settled = await waitForWorkspace(ws.id, ["review", "needs_input", "idle"]);
    expect(settled.state).toBe("review");

    const diff = await cli(["workspace", "diff", ws.id]);
    expect(diff.code).toBe(0);
    expect(diff.stdout).toContain("diff --git a/cli-diff.txt b/cli-diff.txt");
    expect(diff.stdout).toContain("+first version");

    const jsonDiff = await cli(["workspace", "diff", ws.id, "--json"]);
    expect(jsonDiff.code).toBe(0);
    expect(jsonDiff.json.files.some((file: any) => file.path === "cli-diff.txt")).toBe(true);
    expect(jsonDiff.json.stats.files).toBeGreaterThanOrEqual(1);

    const second = await cli(["workspace", "run", ws.id, "-m", "Second message with no changes [nochange]", "--json"]);
    expect(second.code).toBe(0);
    expect(second.json.session.id).toBe(sessionId);
    await waitForWorkspace(ws.id, ["review", "needs_input", "idle"]);

    const detail = await api<{ sessions: any[] }>("GET", `/api/workspaces/${ws.id}`);
    expect(detail.sessions).toHaveLength(1);
    const text = await cli(["workspace", "run", ws.id, "-m", "Text mode message [nochange]"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain(`Sent to ${ws.id} (session ${sessionId})`);
  });

  it("starts a worker in an existing idle workspace", async () => {
    const ws = await createViaApi("Worker workspace", "Idle until a worker starts", false);
    const result = await cli(["worker", "start", ws.id, "-m", "Worker task [nochange]", "--json"]);
    expect(result.code).toBe(0);
    expect(result.json.session.id).toMatch(/^sess/);
    expect(result.json.running).toBe(true);
    const settled = await waitForWorkspace(ws.id, ["idle", "review", "needs_input"]);
    expect(settled.state).toBe("idle");
    const detail = await api<{ sessions: any[] }>("GET", `/api/workspaces/${ws.id}`);
    expect(detail.sessions.some((session) => session.id === result.json.session.id && session.kind !== undefined)).toBe(true);
    const text = await cli(["worker", "start", ws.id, "-m", "Another worker [nochange]"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("Worker started in");
    await waitForWorkspace(ws.id, ["idle", "review", "needs_input"]);
  });

  it("stops a live interactive agent and marks the workspace as needing input", async () => {
    const ws = await createViaApi("Stop workspace", "Interactive task [interactive] [file=cli-stop.txt] [content=x]", true);
    const running = await waitForWorkspace(ws.id, ["working", "needs_input"], 8000);
    expect(running.state).toBe("working");
    const result = await cli(["workspace", "stop", ws.id, "--json"]);
    expect(result.code).toBe(0);
    expect(result.json.workspace.state).toBe("needs_input");
    expect(result.json.workspace.needs_reason).toBe("Stopped by you.");
    const detail = await api<{ sessions: any[] }>("GET", `/api/workspaces/${ws.id}`);
    expect(detail.sessions.every((session) => session.status !== "running")).toBe(true);
    const text = await cli(["workspace", "stop", ws.id]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("Stopped the agent");
  });
});

describe("keep and drop", () => {
  it("keeps a branch without merging and removes the worktree", async () => {
    const ws = await createViaApi("Keep branch workspace", "Create a branch file [file=cli-branch.txt] [content=branch only]", true);
    const settled = await waitForWorkspace(ws.id, ["review", "needs_input", "idle"]);
    expect(settled.state).toBe("review");
    const result = await cli(["workspace", "keep", ws.id, "--branch", "--message", "Keep this branch", "--json"]);
    expect(result.code).toBe(0);
    expect(result.json.workspace.state).toBe("kept");
    expect(result.json.result.mode).toBe("branch");
    expect(git(["branch", "--list", ws.branch])).not.toBe("");
    expect(fs.existsSync(ws.path)).toBe(false);
    expect(fs.existsSync(path.join(repo, "cli-branch.txt"))).toBe(false);
    const log = git(["log", "-1", "--format=%s", ws.branch]);
    expect(log).toBe("Keep this branch");
    const text = await cli(["workspace", "keep", ws.id]);
    expect(text.code).toBe(1);
    expect(text.stderr).toContain("already kept");
  });

  it("keeps and merges changes into the base branch", async () => {
    const ws = await createViaApi("Keep merge workspace", "Create a merged file [file=cli-merged.txt] [content=merged content]", true);
    const settled = await waitForWorkspace(ws.id, ["review", "needs_input", "idle"]);
    expect(settled.state).toBe("review");
    const result = await cli(["workspace", "keep", ws.id]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Workspace ${ws.id} kept.`);
    expect(result.stdout).toMatch(/Merged berth\/keep-merge-workspace-.* into main/);
    expect(fs.readFileSync(path.join(repo, "cli-merged.txt"), "utf8")).toContain("merged content");
    expect(fs.existsSync(ws.path)).toBe(false);
    const after = await api<{ workspace: any }>("GET", `/api/workspaces/${ws.id}`);
    expect(after.workspace.state).toBe("kept");
  });

  it("refuses to drop without --yes, then drops the worktree and branch", async () => {
    const ws = await createViaApi("Drop workspace", "Create a file to discard [file=cli-drop.txt] [content=discard me]", true);
    const settled = await waitForWorkspace(ws.id, ["review", "needs_input", "idle"]);
    expect(settled.state).toBe("review");
    expect(git(["branch", "--list", ws.branch])).not.toBe("");
    expect(fs.existsSync(ws.path)).toBe(true);

    const refused = await cli(["workspace", "drop", ws.id]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("--yes");
    const stillThere = await api<{ workspace: any }>("GET", `/api/workspaces/${ws.id}`);
    expect(stillThere.workspace.state).toBe("review");
    expect(fs.existsSync(ws.path)).toBe(true);

    const dropped = await cli(["workspace", "drop", ws.id, "--yes", "--json"]);
    expect(dropped.code).toBe(0);
    expect(dropped.json.workspace.state).toBe("dropped");
    expect(fs.existsSync(ws.path)).toBe(false);
    expect(git(["branch", "--list", ws.branch])).toBe("");
    const text = await cli(["workspace", "drop", ws.id, "-y"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("dropped");
  });

  it("rejects drop for unknown workspaces", async () => {
    const result = await cli(["workspace", "drop", "does-not-exist", "--yes"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Workspace not found");
  });
});

describe("orchestration", () => {
  it("runs a coordinator with two workers and prints the final report", async () => {
    const task = "[workers=2] Add worker result files for the CLI orchestration test";
    const result = await cli(["orchestrate", "--repo", repo, "--task", task, "--workers", "2", "--wait", "--timeout", "25000", "--json"]);
    expect(result.code).toBe(0);
    expect(result.json.orchestration.status).toBe("needs_review");
    expect(result.json.workers).toHaveLength(2);
    for (const worker of result.json.workers) {
      expect(worker.status).toBe("done");
      expect(worker.workspace_id).toBeTruthy();
      expect(worker.workspace?.state).toBe("review");
      expect(worker.workspace?.parent_id).toBe(result.json.orchestration.coordinator_workspace_id);
    }
    expect(result.json.orchestration.coordinator_workspace_id).toBeTruthy();
    const coordinator = await api<{ workspace: any }>("GET", `/api/workspaces/${result.json.orchestration.coordinator_workspace_id}`);
    expect(coordinator.workspace.child_count).toBe(2);
    expect(result.stdout).toContain("needs_review");
  }, 45_000);

  it("starts an orchestration without waiting and lists it via the API", async () => {
    const result = await cli(["orchestrate", "--repo", repo, "--task", "[workers=1] Start only", "--workers", "1", "--json"]);
    expect(result.code).toBe(0);
    expect(result.json.orchestration.id).toMatch(/^orch/);
    expect(["planning", "running"]).toContain(result.json.orchestration.status);
    const listed = await api<{ orchestrations: any[] }>("GET", "/api/orchestrations");
    expect(listed.orchestrations.some((entry) => entry.id === result.json.orchestration.id)).toBe(true);
    const text = await cli(["orchestrate", "--repo", repo, "--task", "[workers=1] Text mode", "--workers", "1"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("Orchestration");
    expect(text.stdout).toContain("started");
    // Let the background workers for both starts settle before other tests run.
    await sleep(1200);
  }, 30_000);
});

describe("bots and bot files", () => {
  it("creates a bot with a supplied secret and lists it in text and JSON", async () => {
    const created = await cli([
      "bot", "create",
      "--name", "CLI Bot",
      "--repo", repo,
      "--provider", "generic",
      "--secret", "cli-secret-value",
      "--no-auto-pr",
      "--json",
    ]);
    expect(created.code).toBe(0);
    expect(created.json.bot.name).toBe("CLI Bot");
    expect(created.json.bot.provider).toBe("generic");
    expect(created.json.bot.auto_pr).toBe(0);
    expect(created.json.bot.has_webhook_secret).toBe(true);
    expect(created.json.webhookSecret).toBe("cli-secret-value");
    expect(created.json.bot.webhook_url).toBe(`/api/webhooks/generic/${created.json.bot.id}`);

    const listJson = await cli(["bot", "list", "--json"]);
    expect(listJson.code).toBe(0);
    expect(listJson.json.bots.some((bot: any) => bot.id === created.json.bot.id)).toBe(true);
    expect(listJson.json.bots.every((bot: any) => !("webhook_secret" in bot))).toBe(true);

    const listText = await cli(["bot", "list"]);
    expect(listText.code).toBe(0);
    expect(listText.stdout).toContain("PROVIDER");
    expect(listText.stdout).toContain("CLI Bot");
    expect(listText.stdout).not.toContain("cli-secret-value");

    const textCreated = await cli(["bot", "create", "--name", "Text Bot", "--repo", repo, "--provider", "slack", "--secret", "s2"]);
    expect(textCreated.code).toBe(0);
    expect(textCreated.stdout).toContain("Bot ");
    expect(textCreated.stdout).toContain("created.");
    expect(textCreated.stdout).toContain("signing secret (shown once): s2");
  });

  it("reads SOUL.md and MEMORY.md and writes them with --content and --from-file", async () => {
    const bot = await createBotViaApi("Files Bot");
    const files = await cli(["bot", "files", bot.bot.id, "--json"]);
    expect(files.code).toBe(0);
    expect(files.json.files.map((file: any) => file.name)).toEqual(["SOUL.md", "MEMORY.md"]);
    expect(files.json.files[0].content.length).toBeGreaterThan(10);

    const written = await cli(["bot", "write", bot.bot.id, "--file", "SOUL.md", "--content", "# Soul\n\nBe brief.\n", "--json"]);
    expect(written.code).toBe(0);
    expect(written.json.name).toBe("SOUL.md");
    expect(written.json.content).toContain("Be brief.");

    const source = path.join(tmp, "memory-input.md");
    fs.writeFileSync(source, "# Memory\n\n- Learned from the CLI test\n");
    const fromFile = await cli(["bot", "write", bot.bot.id, "--file", "MEMORY.md", "--from-file", source]);
    expect(fromFile.code).toBe(0);
    expect(fromFile.stdout).toContain("Updated MEMORY.md");

    const after = await cli(["bot", "files", bot.bot.id, "--json"]);
    const soul = after.json.files.find((file: any) => file.name === "SOUL.md");
    const memory = after.json.files.find((file: any) => file.name === "MEMORY.md");
    expect(soul.content).toBe("# Soul\n\nBe brief.\n");
    expect(memory.content).toContain("Learned from the CLI test");

    const textFiles = await cli(["bot", "files", bot.bot.id]);
    expect(textFiles.code).toBe(0);
    expect(textFiles.stdout).toContain("===== SOUL.md =====");
    expect(textFiles.stdout).toContain("===== MEMORY.md =====");
  });

  it("rejects bot write without content and with a bad file name", async () => {
    const bot = await createBotViaApi("Bad File Bot");
    const missing = await cli(["bot", "write", bot.bot.id, "--file", "SOUL.md"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("--content or --from-file");
    const bad = await cli(["bot", "write", bot.bot.id, "--file", "OTHER.md", "--content", "x"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toMatch(/SOUL\.md or MEMORY\.md/);
  });

  it("runs a bot now and waits for the run to finish", async () => {
    const bot = await createBotViaApi("Run Bot");
    const started = await cli(["bot", "run", bot.bot.id, "--task", "Do nothing, just report [nochange]", "--wait", "--timeout", "20000", "--json"]);
    expect(started.code).toBe(0);
    expect(started.json.run.status).toBe("completed");
    expect(started.json.run.note).toContain("no file changes");
    expect(started.json.workspace_id).toBeTruthy();
    const workspace = await api<{ workspace: any }>("GET", `/api/workspaces/${started.json.workspace_id}`);
    expect(workspace.workspace.source).toBe("bot");
    expect(workspace.workspace.source_ref).toBe("generic:manual");

    const text = await cli(["bot", "run", bot.bot.id, "--task", "Quick no-op [nochange]"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("Bot run ");
    expect(text.stdout).toContain("started");
    await sleep(800);
  }, 30_000);

  it("pauses, resumes and deletes a bot through the CLI", async () => {
    const { bot } = await createBotViaApi("CLI Pause Bot");
    const paused = await cli(["bot", "pause", bot.id, "--json"]);
    expect(paused.code).toBe(0);
    expect(paused.json.bot.enabled).toBe(0);
    const resumed = await cli(["bot", "resume", bot.id, "--json"]);
    expect(resumed.code).toBe(0);
    expect(resumed.json.bot.enabled).toBe(1);
    const removed = await cli(["bot", "delete", bot.id]);
    expect(removed.code).toBe(0);
    expect(removed.stdout).toContain("Deleted bot");
    const listed = await cli(["bot", "list", "--json"]);
    expect(listed.json.bots.some((entry: any) => entry.id === bot.id)).toBe(false);
  });

  it("lists bots and runs for a newly created bot through the API", async () => {
    const bot = await createBotViaApi("API Listing Bot");
    const listing = await api<{ bots: any[]; runs: any[] }>("GET", "/api/bots");
    expect(listing.bots.some((entry) => entry.id === bot.bot.id)).toBe(true);
    expect(Array.isArray(listing.runs)).toBe(true);
  });
});

describe("schedules, triggers and automation commands", () => {
  it("adds a weekday schedule using --weekdays-at and lists it", async () => {
    const bot = await createBotViaApi("Schedule Bot");
    const added = await cli(["schedule", "add", "--name", "Weekday nine", "--bot", bot.bot.id, "--prompt", "Check the repo", "--weekdays-at", "9", "--json"]);
    expect(added.code).toBe(0);
    expect(added.json.automation.kind).toBe("schedule");
    expect(added.json.automation.cron).toBe("0 9 * * 1-5");
    expect(added.json.automation.name).toBe("Weekday nine");

    const listJson = await cli(["schedule", "list", "--json"]);
    expect(listJson.code).toBe(0);
    expect(listJson.json.automations.some((entry: any) => entry.id === added.json.automation.id)).toBe(true);
    const listText = await cli(["schedule", "list"]);
    expect(listText.code).toBe(0);
    expect(listText.stdout).toContain("CRON");
    expect(listText.stdout).toContain("0 9 * * 1-5");
    expect(listText.stdout).toContain("Weekday nine");

    const custom = await cli(["schedule", "add", "--name", "Custom cron", "--bot", bot.bot.id, "--prompt", "Check", "--cron", "30 7 * * *"]);
    expect(custom.code).toBe(0);
    expect(custom.stdout).toContain("Schedule");
    expect(custom.stdout).toContain("30 7 * * *");
  });

  it("rejects bad schedule input", async () => {
    const bot = await createBotViaApi("Bad Schedule Bot");
    const missing = await cli(["schedule", "add", "--name", "No cron", "--bot", bot.bot.id, "--prompt", "x"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("--cron or --weekdays-at");
    const badHour = await cli(["schedule", "add", "--name", "Bad hour", "--bot", bot.bot.id, "--prompt", "x", "--weekdays-at", "24"]);
    expect(badHour.code).toBe(1);
    expect(badHour.stderr).toContain("0 to 23");
    const badCron = await cli(["schedule", "add", "--name", "Bad cron", "--bot", bot.bot.id, "--prompt", "x", "--cron", "not a cron"]);
    expect(badCron.code).toBe(1);
    expect(badCron.stderr).toMatch(/cron/i);
  });

  it("adds triggers for GitHub events and webhooks and lists them", async () => {
    const bot = await createBotViaApi("Trigger Bot");
    const pr = await cli(["trigger", "add", "--name", "On PR", "--bot", bot.bot.id, "--on", "pr_opened", "--prompt", "Review {{summary}}", "--json"]);
    expect(pr.code).toBe(0);
    expect(pr.json.automation.kind).toBe("trigger");
    expect(pr.json.automation.event).toBe("pr_opened");
    expect(pr.json.webhookSecret).toBeNull();

    const hook = await cli(["trigger", "add", "--name", "On hook", "--bot", bot.bot.id, "--on", "webhook", "--prompt", "Handle {{payload}}", "--secret", "hook-secret", "--json"]);
    expect(hook.code).toBe(0);
    expect(hook.json.automation.event).toBe("webhook");
    expect(hook.json.webhookSecret).toBe("hook-secret");
    expect(hook.json.automation.has_webhook_secret).toBe(true);

    const text = await cli(["trigger", "add", "--name", "Checks failed", "--bot", bot.bot.id, "--on", "check_failed", "--prompt", "Fix checks"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("Trigger");
    expect(text.stdout).toContain("check_failed");

    const listJson = await cli(["trigger", "list", "--json"]);
    expect(listJson.code).toBe(0);
    expect(listJson.json.automations.filter((entry: any) => entry.bot_id === bot.bot.id)).toHaveLength(3);
    expect(listJson.json.automations.some((entry: any) => entry.kind === "schedule")).toBe(true);
    const listText = await cli(["trigger", "list"]);
    expect(listText.code).toBe(0);
    expect(listText.stdout).toContain("EVENT");
    expect(listText.stdout).toContain("pr_opened");
    expect(listText.stdout).toContain("On hook");
  });

  it("rejects unknown trigger events", async () => {
    const bot = await createBotViaApi("Bad Trigger Bot");
    const result = await cli(["trigger", "add", "--name", "Bad", "--bot", bot.bot.id, "--on", "push", "--prompt", "x"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/event/i);
  });

  it("runs an automation now, waits for its workspace, and removes it", async () => {
    const bot = await createBotViaApi("Automation Bot");
    const created = await cli(["schedule", "add", "--name", "Run now", "--bot", bot.bot.id, "--prompt", "Do the scheduled work [nochange]", "--cron", "0 3 * * *", "--json"]);
    expect(created.code).toBe(0);
    const automationId = created.json.automation.id as string;

    const run = await cli(["automation", "run", automationId, "--wait", "--timeout", "20000", "--json"]);
    expect(run.code).toBe(0);
    // The fake agent can finish before --wait returns, so either settled status is valid.
    expect(["running", "completed"]).toContain(run.json.run.status);
    expect(run.json.run.workspace_id).toBeTruthy();
    expect(run.json.workspace).toBeTruthy();
    expect(run.json.workspace.state).not.toBe("working");
    expect(["idle", "review", "needs_input"]).toContain(run.json.workspace.state);

    const textRun = await cli(["automation", "run", automationId]);
    expect(textRun.code).toBe(0);
    expect(textRun.stdout).toContain(`Automation ${automationId} ran`);
    await sleep(800);

    const removed = await cli(["automation", "remove", automationId]);
    expect(removed.code).toBe(0);
    expect(removed.stdout).toContain(`Removed automation ${automationId}`);
    const after = await cli(["schedule", "list", "--json"]);
    expect(after.json.automations.some((entry: any) => entry.id === automationId)).toBe(false);

    const missing = await cli(["automation", "remove", automationId]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Automation not found");
  }, 35_000);
});

describe("doctor and cleanup", () => {
  it("doctor --json reports healthy checks on a clean fleet", async () => {
    const result = await cli(["doctor", "--json"]);
    expect(result.code).toBe(0);
    expect(result.json.ok).toBe(true);
    expect(result.json.cleanup).toBeNull();
    const names = result.json.checks.map((check: any) => check.name);
    for (const name of ["git", "data folder", "projects", "worktrees", "sessions", "plugins"]) expect(names).toContain(name);
    expect(result.json.checks.find((check: any) => check.name === "worktrees").status).toBe("ok");
    expect(result.json.checks.find((check: any) => check.name === "sessions").status).toBe("ok");
  });

  it("doctor prints readable check lines in text mode", async () => {
    const result = await cli(["doctor"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("[ok] git:");
    expect(result.stdout).toContain("[ok] data folder:");
    expect(result.stdout).toContain("[ok] worktrees: no stale worktrees");
  });

  it("doctor --cleanup runs cleanup before reporting", async () => {
    const result = await cli(["doctor", "--cleanup", "--json"]);
    expect(result.code).toBe(0);
    expect(result.json.ok).toBe(true);
    expect(result.json.cleanup).toHaveProperty("cleaned");
    expect(result.json.cleanup).toHaveProperty("skipped");
    const text = await cli(["doctor", "--cleanup"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("Cleanup: removed");
  });

  it("cleanup reports counts and accepts no stale worktrees", async () => {
    const result = await cli(["cleanup", "--json"]);
    expect(result.code).toBe(0);
    expect(Array.isArray(result.json.cleaned)).toBe(true);
    expect(Array.isArray(result.json.skipped)).toBe(true);
    const text = await cli(["cleanup"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toMatch(/^Cleaned \d+, skipped \d+\./);
  });
});

describe("pairing, machines and open", () => {
  it("pairs a URL machine, lists it online, uses it with --machine, and unpairs it", async () => {
    const localHome = freshHome("machines");
    const envLocal = { BERTH_HOME: localHome };
    const paired = await cli(["pair", "work", base, "--token", "remote-token", "--json"], envLocal);
    expect(paired.code).toBe(0);
    expect(paired.json.kind).toBe("url");
    expect(paired.json.target).toBe(base);
    expect(paired.json.name).toBe("work");
    expect(JSON.stringify(paired.json)).not.toContain("remote-token");
    const stored = JSON.parse(fs.readFileSync(path.join(localHome, "machines.json"), "utf8"));
    expect(stored.machines[0].token).toBe("remote-token");

    const machines = await cli(["machines", "--json"], envLocal);
    expect(machines.code).toBe(0);
    expect(machines.json.machines[0]).toMatchObject({ name: "local", kind: "local", status: "this server" });
    expect(machines.json.machines[1]).toMatchObject({ name: "work", kind: "url", target: base, status: "online" });
    const text = await cli(["machines"], envLocal);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("STATUS");
    expect(text.stdout).toContain("online");
    expect(text.stdout).not.toContain("remote-token");

    const remoteStatus = await cli(["--machine", "work", "--json", "status"], envLocal);
    expect(remoteStatus.code).toBe(0);
    expect(Array.isArray(remoteStatus.json.workspaces)).toBe(true);

    const unknownMachine = await cli(["--machine", "missing", "status"], envLocal);
    expect(unknownMachine.code).toBe(1);
    expect(unknownMachine.stderr).toContain("is not paired");

    const openLocal = await cli(["open", "--print-url"], { BERTH_URL: base });
    expect(openLocal.code).toBe(0);
    expect(openLocal.stdout.trim()).toBe(`${base}/`);
    const openWorkspace = await cli(["open", "my-ws", "--print-url"], { BERTH_URL: base });
    expect(openWorkspace.stdout.trim()).toBe(`${base}/#/w/my-ws`);
    const openRemote = await cli(["--machine", "work", "open", "my-ws", "--print-url"], envLocal);
    expect(openRemote.code).toBe(0);
    expect(openRemote.stdout.trim()).toBe(`${base}/#/w/my-ws`);

    const unpaired = await cli(["unpair", "work", "--json"], envLocal);
    expect(unpaired.code).toBe(0);
    expect(unpaired.json.ok).toBe(true);
    const again = await cli(["unpair", "work"], envLocal);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("is not paired");
  });

  it("pairs SSH machines without connecting and records the remote port", async () => {
    const localHome = freshHome("ssh");
    const envLocal = { BERTH_HOME: localHome };
    const paired = await cli(["pair", "gpu-box", "ssh://dev@example.com:2222", "--remote-port", "5000", "--json"], envLocal);
    expect(paired.code).toBe(0);
    expect(paired.json.kind).toBe("ssh");
    expect(paired.json.target).toBe("dev@example.com");
    expect(paired.json.port).toBe(2222);
    expect(paired.json.remotePort).toBe(5000);
    const machines = await cli(["machines"], envLocal);
    expect(machines.code).toBe(0);
    expect(machines.stdout).toContain("configured (ssh)");
    const text = await cli(["pair", "box2", "ssh://dev@example.com"], envLocal);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("Paired box2");
    const openRemote = await cli(["--machine", "gpu-box", "open", "--print-url"], envLocal);
    expect(openRemote.code).toBe(1);
    expect(openRemote.stderr).toContain("SSH tunnel");
    for (const port of ["0", "70000", "-1", "12.5", "abc"]) {
      const badPort = await cli(["pair", "box3", "ssh://dev@example.com", "--remote-port", port], envLocal);
      expect(badPort.code).toBe(1);
      expect(badPort.stderr).toContain("--remote-port");
    }
    const injection = await cli(["pair", "box4", "ssh://-oProxyCommand=sh%20-c%20id@host"], envLocal);
    expect(injection.code).toBe(1);
    expect(injection.stderr.length).toBeGreaterThan(0);
    const viaUrl = await cli(["--url", base, "status", "--json"], { BERTH_HOME: freshHome("urlflag") });
    expect(viaUrl.code).toBe(0);
    expect(Array.isArray(viaUrl.json.workspaces)).toBe(true);
  });

  it("shows and updates settings and reports usage", async () => {
    const localHome = freshHome("settings");
    const envLocal = { BERTH_HOME: localHome };
    const initial = await cli(["--url", base, "settings", "show", "--json"], envLocal);
    expect(initial.code).toBe(0);
    expect(initial.json.github.configured).toBe(false);
    const saved = await cli(["--url", base, "settings", "tokens", "--github-token", "ghp_cli_test", "--json"], envLocal);
    expect(saved.code).toBe(0);
    expect(saved.json.github.configured).toBe(true);
    const shown = await cli(["--url", base, "settings", "show"], envLocal);
    expect(shown.stdout).toContain("GitHub token: set");
    const cleared = await cli(["--url", base, "settings", "tokens", "--github-token", "", "--json"], envLocal);
    expect(cleared.json.github.configured).toBe(false);
    const usage = await cli(["--url", base, "usage", "--json"], envLocal);
    expect(usage.code).toBe(0);
    expect(Array.isArray(usage.json.items)).toBe(true);
  });

  it("rejects invalid pairing targets", async () => {
    const localHome = freshHome("badpair");
    for (const target of ["ftp://example.com", "not a url", "ssh://", "http://"]) {
      const result = await cli(["pair", "bad", target], { BERTH_HOME: localHome });
      expect(result.code).toBe(1);
      expect(result.stderr.length).toBeGreaterThan(0);
    }
  });
});

describe("plugins and themes", () => {
  it("starts with no plugins and installs a theme plugin into the local plugins folder", async () => {
    const localHome = freshHome("plugins");
    const envLocal = { BERTH_HOME: localHome };
    const empty = await cli(["plugins", "list", "--json"], envLocal);
    expect(empty.code).toBe(0);
    expect(empty.json.plugins).toEqual([]);
    expect(empty.json.errors).toEqual([]);
    const emptyText = await cli(["plugins", "list"], envLocal);
    expect(emptyText.code).toBe(0);
    expect(emptyText.stdout).toContain("No plugins installed");

    const source = path.join(tmp, "plugin-source");
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(
      path.join(source, "manifest.json"),
      JSON.stringify({
        id: "sunset-theme",
        name: "Sunset Theme",
        version: "1.2.0",
        description: "Warm colors for the fleet",
        type: "theme",
        theme: { id: "sunset", name: "Sunset", colors: { bg: "#1a1010", accent: "#ff8a5c" } },
      }),
    );
    fs.writeFileSync(path.join(source, "README.md"), "Example theme plugin\n");
    const installed = await cli(["plugins", "install", source, "--json"], envLocal);
    expect(installed.code).toBe(0);
    expect(installed.json).toMatchObject({ id: "sunset-theme", name: "Sunset Theme", version: "1.2.0", type: "theme" });
    expect(fs.existsSync(path.join(localHome, "plugins", "sunset-theme", "manifest.json"))).toBe(true);
    expect(fs.existsSync(path.join(localHome, "plugins", "sunset-theme", "README.md"))).toBe(true);

    const listed = await cli(["plugins", "list", "--json"], envLocal);
    expect(listed.json.plugins).toHaveLength(1);
    expect(listed.json.plugins[0].id).toBe("sunset-theme");
    const listedText = await cli(["plugins", "list"], envLocal);
    expect(listedText.stdout).toContain("VERSION");
    expect(listedText.stdout).toContain("Sunset Theme");

    const themesJson = await cli(["themes", "--json"], envLocal);
    expect(themesJson.code).toBe(0);
    const ids = themesJson.json.themes.map((theme: any) => theme.id);
    expect(ids).toEqual(["harbor", "daylight", "sunset"]);
    expect(themesJson.json.themes[2].plugin).toBe("sunset-theme");
    const themesText = await cli(["themes"], envLocal);
    expect(themesText.stdout).toContain("harbor — Harbor (dark)");
    expect(themesText.stdout).toContain("sunset — Sunset (plugin sunset-theme)");
  });

  it("lists built-in themes when no plugins are installed", async () => {
    const localHome = freshHome("themes");
    const result = await cli(["themes", "--json"], { BERTH_HOME: localHome });
    expect(result.code).toBe(0);
    expect(result.json.themes.map((theme: any) => theme.id)).toEqual(["harbor", "daylight"]);
  });

  it("reports invalid plugin folders without failing plugins list", async () => {
    const localHome = freshHome("badplugins");
    const pluginsDir = path.join(localHome, "plugins");
    fs.mkdirSync(path.join(pluginsDir, "broken-one"), { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, "broken-one", "manifest.json"), JSON.stringify({ id: "Bad Id", name: "Broken", version: "1", type: "theme" }));
    fs.mkdirSync(path.join(pluginsDir, "no-manifest"), { recursive: true });
    const result = await cli(["plugins", "list", "--json"], { BERTH_HOME: localHome });
    expect(result.code).toBe(0);
    expect(result.json.plugins).toEqual([]);
    expect(result.json.errors.map((entry: any) => entry.folder).sort()).toEqual(["broken-one", "no-manifest"]);
    const text = await cli(["plugins", "list"], { BERTH_HOME: localHome });
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("invalid plugin broken-one");
    expect(text.stdout).toContain("invalid plugin no-manifest");
  });

  it("rejects installing a folder without a valid manifest", async () => {
    const localHome = freshHome("badinstall");
    const badSource = path.join(tmp, "bad-plugin-source");
    fs.mkdirSync(badSource, { recursive: true });
    const result = await cli(["plugins", "install", badSource], { BERTH_HOME: localHome });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/manifest|ENOENT/i);
    const missing = await cli(["plugins", "install", path.join(tmp, "does-not-exist")], { BERTH_HOME: localHome });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("folder");
  });
});

describe("authentication", () => {
  it("requires the bearer token for protected routes when one is configured", async () => {
    const authHome = freshHome("auth");
    const authServer = await createBerthServer({ home: authHome, token: "cli-secret-token", schedulerIntervalMs: 0 });
    await authServer.app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const address = authServer.app.server.address();
      if (!address || typeof address === "string") throw new Error("Server did not expose a port");
      const authBase = `http://127.0.0.1:${address.port}`;
      const envAuth = { BERTH_HOME: authHome, BERTH_URL: authBase };

      const none = await cli(["status"], { ...envAuth, BERTH_TOKEN: "" });
      expect(none.code).toBe(1);
      expect(none.stderr).toContain("Unauthorized");
      expect(none.stderr).toContain("401");

      const wrong = await cli(["status"], { ...envAuth, BERTH_TOKEN: "wrong-token" });
      expect(wrong.code).toBe(1);
      expect(wrong.stderr).toContain("Unauthorized");

      const right = await cli(["status", "--json"], { ...envAuth, BERTH_TOKEN: "cli-secret-token" });
      expect(right.code).toBe(0);
      expect(right.json.workspaces).toEqual([]);

      const health = await fetch(`${authBase}/api/health`).then((response) => response.json());
      expect(health.ok).toBe(true);
    } finally {
      await authServer.app.close();
    }
  });
});
