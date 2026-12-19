import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test as base, expect } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "../..");
export const docsDir = path.join(repoRoot, "docs");
export const screenshotsDir = path.join(docsDir, "screenshots");

export interface TestApp {
  root: string;
  home: string;
  repo: string;
  baseUrl: string;
  port: number;
  close: () => Promise<void>;
}

export interface StartOptions {
  token?: string;
  idleTimeoutMs?: number;
  emptyRepo?: boolean;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
}

function minimalPdf(text: string): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${text.length + 28} >>\nstream\nBT /F1 18 Tf 20 70 Td (${text}) Tj ET\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  objects.forEach((object, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index < offsets.length; index += 1) pdf += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

export function initDemoRepo(repo: string): void {
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
  fs.mkdirSync(path.join(repo, "assets"), { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Berth Demo"]);
  git(repo, ["config", "user.email", "demo@example.com"]);
  fs.writeFileSync(path.join(repo, "README.md"), "# Harbor Demo\n\nA tiny demo repository for Berth end-to-end tests.\n\n## Features\n\n- A tiny web app\n- Documentation\n");
  fs.writeFileSync(path.join(repo, "src/app.js"), "export function greet(name) {\n  return `Hello, ${name}!`;\n}\n\nexport const version = '1.0.0';\n");
  fs.writeFileSync(path.join(repo, "docs/guide.md"), "# Guide\n\nThis **guide** explains how to use the demo app.\n\n```js\nimport { greet } from '../src/app.js';\nconsole.log(greet('sailor'));\n```\n\n> Notes live in the Markdown.\n");
  fs.writeFileSync(path.join(repo, "spec.pdf"), minimalPdf("Berth demo PDF preview"));
  fs.copyFileSync(path.join(repoRoot, "apps/web/public/icons/icon-192.png"), path.join(repo, "assets/logo.png"));
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "Initial commit"]);
}

export async function startTestApp(options: StartOptions = {}): Promise<TestApp> {
  const { createBerthServer } = await import(path.join(repoRoot, "packages/server/dist/index.js"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "berth-e2e-"));
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  if (options.emptyRepo) {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.name", "Berth Demo"]);
    git(repo, ["config", "user.email", "demo@example.com"]);
    fs.writeFileSync(path.join(repo, "README.md"), "# Empty\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "Initial commit"]);
  } else {
    initDemoRepo(repo);
  }
  const server = await createBerthServer({
    home,
    port: 0,
    schedulerIntervalMs: 0,
    idleTimeoutMs: options.idleTimeoutMs ?? 1500,
    maxOrchestrationWorkers: 3,
    token: options.token ?? "",
  });
  await server.app.listen({ port: 0, host: "127.0.0.1" });
  const address = server.app.server.address();
  if (!address || typeof address === "string") throw new Error("Could not resolve the test server port");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    root,
    home,
    repo,
    baseUrl,
    port: address.port,
    close: async () => {
      try {
        // Open SSE and WebSocket streams from a browser page keep HTTP connections
        // alive, so drop them before asking Fastify to close.
        const raw = server.app.server as unknown as { closeAllConnections?: () => void; closeIdleConnections?: () => void };
        raw.closeAllConnections?.();
        raw.closeIdleConnections?.();
        await Promise.race([
          server.app.close(),
          new Promise<void>((resolve) => setTimeout(resolve, 4000)),
        ]);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

export async function api<T = any>(
  app: TestApp,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  route: string,
  body?: unknown,
  token?: string,
): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${app.baseUrl}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!response.ok) throw new Error(`${method} ${route} failed: ${response.status} ${text}`);
  return data as T;
}

export async function addProject(app: TestApp): Promise<{ id: string; name: string; repo_path: string }> {
  const result = await api<{ project: { id: string; name: string; repo_path: string } }>(app, "POST", "/api/projects", { path: app.repo });
  return result.project;
}

export interface WorkspaceLike {
  id: string;
  title: string;
  state: string;
  needs_reason: string | null;
  branch: string;
  parent_id: string | null;
  child_count: number;
  summary: { changed: boolean; files: number; additions: number; deletions: number } | null;
}

export async function createWorkspace(
  app: TestApp,
  projectId: string,
  input: { title: string; task: string; start?: boolean; initialMessage?: string; agentConfigId?: string },
): Promise<WorkspaceLike> {
  const result = await api<{ workspace: WorkspaceLike }>(app, "POST", "/api/workspaces", {
    projectId,
    title: input.title,
    task: input.task,
    initialMessage: input.start === false ? undefined : (input.initialMessage ?? input.task),
    agentConfigId: input.agentConfigId ?? "fake-agent",
  });
  return result.workspace;
}

export async function waitForWorkspace(
  app: TestApp,
  workspaceId: string,
  predicate: (workspace: any) => boolean,
  timeoutMs = 20_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const result = await api<{ workspace: any }>(app, "GET", `/api/workspaces/${workspaceId}`);
    last = result.workspace;
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`Timed out waiting for workspace ${workspaceId}. Last state: ${JSON.stringify(last && { state: last.state, needs_reason: last.needs_reason })}`);
}

export async function waitForWorkspaceByTitle(
  app: TestApp,
  title: string,
  predicate: (workspace: any) => boolean,
  timeoutMs = 20_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const result = await api<{ workspaces: any[] }>(app, "GET", "/api/workspaces");
    last = result.workspaces.find((workspace) => workspace.title === title) ?? null;
    if (last && predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`Timed out waiting for workspace titled "${title}". Last: ${JSON.stringify(last && { state: last.state, needs_reason: last.needs_reason })}`);
}

export async function openWorkspace(page: import("@playwright/test").Page, app: TestApp, workspaceId: string): Promise<void> {
  await page.goto(`${app.baseUrl}/#/w/${workspaceId}`, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".workspace-view")).toBeVisible();
}

export const test = base.extend<{ berth: TestApp }>({
  berth: async ({}, use) => {
    const app = await startTestApp();
    try {
      await use(app);
    } finally {
      await app.close();
    }
  },
});

export { expect };
