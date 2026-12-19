import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBerthServer, type BerthServer, type ServerConfigOverrides } from "@berth/server";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const fakeAgentPath = path.join(repoRoot, "examples/agents/fake-agent.mjs");

export function gitSync(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...env },
  });
}

export interface RepoOptions {
  identity?: boolean;
  remote?: string;
  branch?: string;
}

export function initRepo(dir: string, options: RepoOptions = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  gitSync(dir, ["init", "-q", "-b", options.branch ?? "main"]);
  if (options.identity !== false) {
    gitSync(dir, ["config", "user.name", "Test User"]);
    gitSync(dir, ["config", "user.email", "test@example.com"]);
  }
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\n\nHello berth.\n");
  const env = options.identity === false ? { GIT_AUTHOR_NAME: "Seed", GIT_AUTHOR_EMAIL: "seed@example.com", GIT_COMMITTER_NAME: "Seed", GIT_COMMITTER_EMAIL: "seed@example.com" } : {};
  gitSync(dir, ["add", "."], env);
  gitSync(dir, ["commit", "-q", "-m", "Initial commit"], env);
  if (options.remote) gitSync(dir, ["remote", "add", "origin", options.remote]);
  return dir;
}

export interface TestServer {
  server: BerthServer;
  root: string;
  home: string;
  repo: string;
  worktreesRoot: string;
  close: () => Promise<void>;
}

export interface SetupOptions {
  overrides?: Partial<ServerConfigOverrides>;
  repo?: boolean | RepoOptions;
  idleTimeoutMs?: number;
}

export async function setupServer(options: SetupOptions = {}): Promise<TestServer> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "berth-server-test-"));
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  if (options.repo !== false) initRepo(repo, typeof options.repo === "object" ? options.repo : {});
  const server = await createBerthServer({
    home,
    port: 0,
    schedulerIntervalMs: 0,
    idleTimeoutMs: options.idleTimeoutMs ?? 500,
    maxOrchestrationWorkers: 3,
    ...options.overrides,
  });
  let closed = false;
  return {
    server,
    root,
    home,
    repo,
    worktreesRoot: path.join(home, "worktrees"),
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await server.app.close();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

export interface ApiResponse<T = any> {
  status: number;
  body: T;
  raw: string;
  headers: Record<string, unknown>;
}

export async function request<T = any>(
  server: BerthServer,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS",
  url: string,
  payload?: unknown,
  headers: Record<string, string> = {},
): Promise<ApiResponse<T>> {
  const requestHeaders: Record<string, string> = { ...headers };
  const injectOptions: { method: string; url: string; headers: Record<string, string>; payload?: string } = { method, url, headers: requestHeaders };
  if (payload !== undefined) {
    if (typeof payload === "string") {
      injectOptions.payload = payload;
    } else {
      injectOptions.payload = JSON.stringify(payload);
      if (!Object.keys(requestHeaders).some((key) => key.toLowerCase() === "content-type")) requestHeaders["content-type"] = "application/json";
    }
  }
  const response = await server.app.inject(injectOptions);
  let body: unknown = null;
  try {
    body = response.body ? (JSON.parse(response.body) as unknown) : null;
  } catch {
    body = response.body;
  }
  return { status: response.statusCode, body: body as T, raw: response.body, headers: response.headers as Record<string, unknown> };
}

export const get = <T = any>(server: BerthServer, url: string, headers?: Record<string, string>): Promise<ApiResponse<T>> => request<T>(server, "GET", url, undefined, headers);
export const post = <T = any>(server: BerthServer, url: string, payload: unknown = {}, headers?: Record<string, string>): Promise<ApiResponse<T>> =>
  request<T>(server, "POST", url, payload, headers);
export const put = <T = any>(server: BerthServer, url: string, payload: unknown = {}, headers?: Record<string, string>): Promise<ApiResponse<T>> =>
  request<T>(server, "PUT", url, payload, headers);
export const patch = <T = any>(server: BerthServer, url: string, payload: unknown = {}, headers?: Record<string, string>): Promise<ApiResponse<T>> =>
  request<T>(server, "PATCH", url, payload, headers);
export const del = <T = any>(server: BerthServer, url: string, headers?: Record<string, string>): Promise<ApiResponse<T>> => request<T>(server, "DELETE", url, undefined, headers);

export interface WaitOptions {
  timeout?: number;
  interval?: number;
  label?: string;
}

export async function waitFor<T>(fn: () => Promise<T> | T, predicate: (value: T) => boolean, options: WaitOptions = {}): Promise<T> {
  const timeout = options.timeout ?? 15_000;
  const interval = options.interval ?? 25;
  const deadline = Date.now() + timeout;
  let last: T;
  for (;;) {
    last = await fn();
    if (predicate(last)) return last;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${options.label ?? "condition"}; last value: ${JSON.stringify(last).slice(0, 600)}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, interval));
  }
}

export async function createProject(server: BerthServer, repoPath: string, name?: string): Promise<any> {
  const response = await post(server, "/api/projects", { path: repoPath, name });
  if (response.status !== 201) throw new Error(`createProject failed: ${response.status} ${response.raw}`);
  return response.body.project;
}

export async function createWorkspace(server: BerthServer, projectId: string, input: Record<string, unknown> = {}): Promise<any> {
  const response = await post(server, "/api/workspaces", { projectId, ...input });
  if (response.status !== 201) throw new Error(`createWorkspace failed: ${response.status} ${response.raw}`);
  return response.body.workspace;
}

export async function workspaceState(server: BerthServer, workspaceId: string): Promise<any> {
  const response = await get(server, `/api/workspaces/${workspaceId}`);
  if (response.status !== 200) throw new Error(`workspace detail failed: ${response.status} ${response.raw}`);
  return response.body.workspace;
}

export async function waitForWorkspace(server: BerthServer, workspaceId: string, states: string[], timeout = 15_000): Promise<any> {
  return waitFor(() => workspaceState(server, workspaceId), (workspace) => states.includes(workspace.state), {
    timeout,
    label: `workspace ${workspaceId} in ${states.join("/")}`,
  });
}

export async function waitForSessionEnd(server: BerthServer, workspaceId: string, timeout = 15_000): Promise<any> {
  return waitFor(
    async () => {
      const detail = await get(server, `/api/workspaces/${workspaceId}`);
      const sessions = detail.body.sessions as any[];
      const latest = sessions[sessions.length - 1];
      if (!latest) return { latest: null, detail: detail.body };
      const session = await get(server, `/api/sessions/${latest.id}`);
      return { latest, session: session.body };
    },
    (value) => Boolean(value.latest) && value.session.running === false,
    { timeout, label: `session end for ${workspaceId}` },
  );
}

export function hmacHex(secret: string, body: string | Buffer): string {
  return crypto.createHmac("sha256", secret).update(body).digest("hex");
}

export function githubSignature(secret: string, body: string | Buffer): string {
  return `sha256=${hmacHex(secret, body)}`;
}

export function slackSignature(secret: string, timestamp: string, body: string): string {
  return `v0=${hmacHex(secret, `v0:${timestamp}:${body}`)}`;
}

/** Write a small executable Node script and return a shell command template for it. */
export function scriptCommand(root: string, name: string, source: string): string {
  const file = path.join(root, name);
  fs.writeFileSync(file, source, "utf8");
  const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
  return `${quote(process.execPath)} ${quote(file)} {prompt}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
