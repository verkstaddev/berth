import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import {
  installPlugin,
  isLoopbackHost,
  parseMachineTarget,
  publicMachine,
  readMachines,
  readPlugins,
  removeMachine,
  upsertMachine,
  type MachineConfig,
} from "@berth/core";
import { createBerthServer } from "@berth/server";

export const CLI_VERSION = "0.1.0";

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
}

const defaultIO: CliIO = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
};

class CliError extends Error {}

interface ApiResponseError {
  error?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function berthHome(env: NodeJS.ProcessEnv): string {
  return path.resolve(env.BERTH_HOME ?? path.join(os.homedir(), ".berth"));
}

function localUrl(env: NodeJS.ProcessEnv): string {
  return (env.BERTH_URL ?? `http://127.0.0.1:${env.BERTH_PORT ?? "4317"}`).replace(/\/+$/, "");
}

function formatTable(rows: string[][]): string {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, cell.length);
    });
  }
  return `${rows.map((row) => row.map((cell, index) => (index === row.length - 1 ? cell : cell.padEnd(widths[index] ?? 0))).join("  ")).join("\n")}\n`;
}

function short(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function waitForPort(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = (): void => {
      const socket = net.connect({ host: "127.0.0.1", port });
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() > deadline) reject(new CliError(`SSH tunnel did not open local port ${port} in time`));
        else setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

class ApiClient {
  constructor(
    readonly base: string,
    readonly token: string,
  ) {}

  async request<T = any>(method: string, pathname: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let response: Response;
    try {
      response = await fetch(`${this.base}${pathname}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new CliError(`Cannot reach Berth at ${this.base}. Start it with \`berth serve\` or \`berth up\`. (${errorText(error)})`);
    }
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const record = (data ?? {}) as ApiResponseError;
      throw new CliError(`${record.error ?? (text.trim() || response.statusText)} (HTTP ${response.status})`);
    }
    return data as T;
  }

  get<T = any>(pathname: string): Promise<T> {
    return this.request<T>("GET", pathname);
  }

  post<T = any>(pathname: string, body: unknown = {}): Promise<T> {
    return this.request<T>("POST", pathname, body);
  }

  put<T = any>(pathname: string, body: unknown): Promise<T> {
    return this.request<T>("PUT", pathname, body);
  }

  patch<T = any>(pathname: string, body: unknown): Promise<T> {
    return this.request<T>("PATCH", pathname, body);
  }

  del<T = any>(pathname: string): Promise<T> {
    return this.request<T>("DELETE", pathname);
  }
}

interface ResolvedClient {
  client: ApiClient;
  close: () => void;
}

export async function runCli(argv: string[], io: Partial<CliIO> = {}): Promise<number> {
  const context: CliIO = { ...defaultIO, ...io, env: io.env ?? process.env };
  const out = context.stdout;
  const err = context.stderr;
  const program = new Command();

  program
    .name("berth")
    .description("Local-first workspace for running a fleet of coding agents in git worktrees.")
    .version(CLI_VERSION, "-v, --version")
    .option("--json", "Print machine-readable JSON")
    .option("--machine <name>", "Use a paired remote machine")
    .option("--url <url>", "Berth server URL (overrides BERTH_URL, pairing and local discovery)")
    .exitOverride()
    .configureOutput({ writeOut: out, writeErr: err });

  const json = (): boolean => Boolean(program.opts().json);
  const emit = (value: unknown, text: string): void => {
    out(json() ? `${JSON.stringify(value, null, 2)}\n` : text);
  };

  const resolveClient = async (): Promise<ResolvedClient> => {
    const options = program.opts<{ machine?: string; url?: string }>();
    const machineName = options.machine ?? context.env.BERTH_MACHINE;
    if (options.url) {
      return { client: new ApiClient(options.url.replace(/\/+$/, ""), context.env.BERTH_TOKEN ?? ""), close: () => undefined };
    }
    if (!machineName) {
      const base = localUrl(context.env);
      return { client: new ApiClient(base, context.env.BERTH_TOKEN ?? ""), close: () => undefined };
    }
    const machine = readMachines(path.join(berthHome(context.env), "machines.json")).machines.find((entry) => entry.name === machineName);
    if (!machine) throw new CliError(`Machine "${machineName}" is not paired. Run \`berth pair ${machineName} <url|ssh://user@host>\`.`);
    const token = machine.token ?? context.env.BERTH_TOKEN ?? "";
    if (machine.kind === "url") {
      return { client: new ApiClient(machine.target.replace(/\/+$/, ""), token), close: () => undefined };
    }
    const localPort = await freePort();
    const remotePort = machine.remotePort ?? 4317;
    const args = ["-N", "-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`, "-o", "ExitOnForwardFailure=yes", "-o", "BatchMode=yes"];
    if (machine.port) args.push("-p", String(machine.port));
    // End of options: a machine target can never be interpreted as an ssh option.
    args.push("--", machine.target);
    const ssh = spawn("ssh", args, { stdio: "ignore", env: context.env });
    ssh.on("error", () => undefined);
    try {
      await waitForPort(localPort, 12_000);
    } catch (error) {
      ssh.kill();
      throw new CliError(`Could not open an SSH tunnel to ${machine.target}: ${errorText(error)}`);
    }
    return {
      client: new ApiClient(`http://127.0.0.1:${localPort}`, token),
      close: () => {
        try {
          ssh.kill();
        } catch {
          // Already closed.
        }
      },
    };
  };

  const withClient = async <T>(work: (client: ApiClient, resolved: ResolvedClient) => Promise<T>): Promise<T> => {
    const resolved = await resolveClient();
    try {
      return await work(resolved.client, resolved);
    } finally {
      resolved.close();
    }
  };

  const workspaceLine = (workspace: any): string[] => [
    String(workspace.id),
    String(workspace.state),
    workspace.needs_reason ? short(String(workspace.needs_reason), 34) : "-",
    short(String(workspace.project_name ?? ""), 16),
    short(String(workspace.title ?? ""), 46),
    String(workspace.branch ?? ""),
  ];

  const workspaceTable = (workspaces: any[]): string =>
    formatTable([["ID", "STATE", "NEEDS YOU", "PROJECT", "TITLE", "BRANCH"], ...workspaces.map(workspaceLine)]);

  const ensureProject = async (client: ApiClient, repo: string): Promise<any> => {
    const result = await client.post("/api/projects", { path: path.resolve(repo) });
    return result.project;
  };

  const waitWorkspace = async (client: ApiClient, workspaceId: string, timeoutMs: number): Promise<any> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const detail = await client.get(`/api/workspaces/${workspaceId}`);
      const workspace = detail.workspace;
      if (workspace.state !== "working" || Date.now() > deadline) return workspace;
      await sleep(150);
    }
  };

  // serve --------------------------------------------------------------------
  program
    .command("serve")
    .description("Run the Berth server and web app in the foreground")
    .option("--port <port>", "Port to listen on")
    .option("--host <host>", "Host to bind")
    .option("--token <token>", "Bearer token (prefer BERTH_TOKEN)")
    .action(async (options: { port?: string; host?: string; token?: string }) => {
      const port = Number(options.port ?? context.env.BERTH_PORT ?? 4317);
      const host = options.host ?? context.env.BERTH_HOST ?? "127.0.0.1";
      const token = options.token ?? context.env.BERTH_TOKEN ?? "";
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new CliError("Port must be between 0 and 65535");
      if (!isLoopbackHost(host) && !token) {
        throw new CliError("Refusing to bind a non-loopback host without a bearer token. Set BERTH_TOKEN or pass --token.");
      }
      const server = await createBerthServer({
        port,
        host,
        token,
        home: context.env.BERTH_HOME ? berthHome(context.env) : undefined,
      });
      try {
        await server.app.listen({ port, host });
      } catch (error) {
        throw new CliError(`Could not listen on ${host}:${port}: ${errorText(error)}`);
      }
      const shownHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
      const address = server.app.server.address();
      const boundPort = address && typeof address === "object" ? address.port : port;
      out(`Berth ${CLI_VERSION} is running at http://${shownHost}:${boundPort}\n`);
      out(`Data folder: ${server.config.home}\n`);
      out(token ? "Bearer token: required (from BERTH_TOKEN or --token).\n" : "Bearer token: not set (loopback only).\n");
      const closed = new Promise<void>((resolve) => {
        server.app.server.once("close", () => resolve());
      });
      let shuttingDown = false;
      const shutdown = (): void => {
        if (shuttingDown) {
          out("Forcing exit.\n");
          process.exit(1);
        }
        shuttingDown = true;
        out("Shutting down…\n");
        const raw = server.app.server as unknown as { closeIdleConnections?: () => void; closeAllConnections?: () => void };
        raw.closeIdleConnections?.();
        const closing = server.app.close();
        // Open SSE and WebSocket streams would otherwise keep app.close() waiting forever.
        raw.closeAllConnections?.();
        void closing;
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      await closed;
      process.removeListener("SIGINT", shutdown);
      process.removeListener("SIGTERM", shutdown);
    });

  // up -----------------------------------------------------------------------
  program
    .command("up")
    .description("Start the Berth server in the background and wait until it answers")
    .option("--port <port>", "Port to listen on")
    .option("--host <host>", "Host to bind")
    .action(async (options: { port?: string; host?: string }) => {
      const port = Number(options.port ?? context.env.BERTH_PORT ?? 4317);
      const host = options.host ?? context.env.BERTH_HOST ?? "127.0.0.1";
      const token = context.env.BERTH_TOKEN ?? "";
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new CliError("Port must be between 1 and 65535 for `berth up`.");
      if (!isLoopbackHost(host) && !token) throw new CliError("Refusing to bind a non-loopback host without BERTH_TOKEN.");
      const shownHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
      const url = `http://${shownHost}:${port}`;
      const healthy = async (): Promise<boolean> => {
        try {
          const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
          return response.ok;
        } catch {
          return false;
        }
      };
      if (await healthy()) {
        out(`Berth is already running at ${url}\n`);
        return;
      }
      const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), "bin.js");
      if (!fs.existsSync(bin)) throw new CliError(`Cannot find ${bin}; build the CLI with \`pnpm build\` first.`);
      const logPath = path.join(berthHome(context.env), "berth.log");
      let logFd: number | null = null;
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        logFd = fs.openSync(logPath, "a");
      } catch {
        logFd = null;
      }
      const child = spawn(process.execPath, [bin, "serve", "--port", String(port), "--host", host], {
        detached: true,
        stdio: ["ignore", logFd ?? "ignore", logFd ?? "ignore"],
        env: { ...context.env, BERTH_HOME: berthHome(context.env) },
      });
      if (logFd !== null) fs.closeSync(logFd);
      child.unref();
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (await healthy()) {
          out(`Berth is running at ${url} (pid ${child.pid ?? "unknown"})\n`);
          return;
        }
        await sleep(150);
      }
      throw new CliError(`Berth did not become healthy at ${url}. Run \`berth serve\` in the foreground to see the error.`);
    });

  // status -------------------------------------------------------------------
  program
    .command("status")
    .description("List workspaces and their states")
    .action(async () => {
      await withClient(async (client) => {
        const { workspaces } = await client.get<{ workspaces: any[] }>("/api/workspaces");
        const needs = workspaces.filter((workspace) => workspace.state === "needs_input").length;
        const working = workspaces.filter((workspace) => workspace.state === "working").length;
        const review = workspaces.filter((workspace) => workspace.state === "review").length;
        if (workspaces.length === 0) {
          emit({ workspaces }, "No workspaces yet. Create one with `berth workspace create --repo <path> --title <title> --start`.\n");
          return;
        }
        emit({ workspaces }, `${workspaceTable(workspaces)}\n${workspaces.length} workspace(s): ${needs} need you, ${working} working, ${review} ready for review.\n`);
      });
    });

  // workspace -----------------------------------------------------------------
  const workspace = program.command("workspace").description("Create, review and finish workspaces");

  workspace
    .command("create")
    .description("Create a workspace from a git repository")
    .requiredOption("--repo <path>", "Path to a git repository")
    .option("--title <title>", "Workspace title")
    .option("--task <task>", "Task description")
    .option("--agent <id>", "Agent config id")
    .option("--base <branch>", "Base branch")
    .option("--start", "Start the agent on the task right away")
    .action(async (options: { repo: string; title?: string; task?: string; agent?: string; base?: string; start?: boolean }) => {
      await withClient(async (client) => {
        const project = await ensureProject(client, options.repo);
        const result = await client.post("/api/workspaces", {
          projectId: project.id,
          title: options.title,
          task: options.task,
          agentConfigId: options.agent,
          baseBranch: options.base,
          start: Boolean(options.start),
        });
        const ws = result.workspace;
        emit(result, `Created workspace ${ws.id}\n  title:  ${ws.title}\n  branch: ${ws.branch}\n  path:   ${ws.path}\n  state:  ${ws.state}\n`);
      });
    });

  workspace
    .command("list")
    .description("List workspaces")
    .action(async () => {
      await withClient(async (client) => {
        const result = await client.get<{ workspaces: any[] }>("/api/workspaces");
        if (result.workspaces.length === 0) {
          emit(result, "No workspaces yet.\n");
          return;
        }
        emit(result, workspaceTable(result.workspaces));
      });
    });

  workspace
    .command("show <id>")
    .description("Show one workspace")
    .action(async (id: string) => {
      await withClient(async (client) => {
        const detail = await client.get(`/api/workspaces/${id}`);
        const ws = detail.workspace;
        const lines = [
          `Workspace ${ws.id}`,
          `  title:   ${ws.title}`,
          `  project: ${ws.project_name} (${detail.project.repo_path})`,
          `  branch:  ${ws.branch} into ${ws.base_branch}`,
          `  path:    ${ws.path}`,
          `  machine: ${ws.machine}`,
          `  state:   ${ws.state}${ws.needs_reason ? ` — ${ws.needs_reason}` : ""}`,
          ws.pr_url ? `  PR:      ${ws.pr_url}` : "",
          `  sessions: ${detail.sessions.length}`,
        ].filter(Boolean);
        emit(detail, `${lines.join("\n")}\n`);
      });
    });

  workspace
    .command("run <id>")
    .description("Send a message to the workspace agent")
    .requiredOption("-m, --message <text>", "Message or task for the agent")
    .option("--agent <id>", "Agent config id")
    .option("--new-session", "Start a new session even if one exists")
    .action(async (id: string, options: { message: string; agent?: string; newSession?: boolean }) => {
      await withClient(async (client) => {
        const result = await client.post(`/api/workspaces/${id}/messages`, {
          content: options.message,
          agentConfigId: options.agent,
          newSession: Boolean(options.newSession),
        });
        emit(result, `Sent to ${id} (session ${result.session.id}).\n`);
      });
    });

  workspace
    .command("diff <id>")
    .description("Show the workspace diff against its base commit")
    .action(async (id: string) => {
      await withClient(async (client) => {
        const diff = await client.get(`/api/workspaces/${id}/diff`);
        emit(diff, diff.patch || "No changes.\n");
      });
    });

  workspace
    .command("keep <id>")
    .description("Commit pending work, then merge and remove the workspace (or keep its branch)")
    .option("--branch", "Keep the branch without merging")
    .option("--message <message>", "Commit message for pending changes")
    .action(async (id: string, options: { branch?: boolean; message?: string }) => {
      await withClient(async (client) => {
        const result = await client.post(`/api/workspaces/${id}/keep`, {
          mode: options.branch ? "branch" : "merge",
          commitMessage: options.message,
        });
        emit(result, `Workspace ${id} kept.\n  ${result.result.note}\n  branch: ${result.result.branch}\n  commit: ${result.result.sha}\n`);
      });
    });

  workspace
    .command("drop <id>")
    .description("Remove the worktree and delete its branch (discards uncommitted work)")
    .option("-y, --yes", "Confirm the destructive action")
    .action(async (id: string, options: { yes?: boolean }) => {
      if (!options.yes) throw new CliError("Drop deletes the worktree and branch. Pass --yes to confirm.");
      await withClient(async (client) => {
        const result = await client.post(`/api/workspaces/${id}/drop`, {});
        emit(result, `Workspace ${id} dropped. Worktree and branch {{branch}} were removed.\n`.replace("{{branch}}", result.workspace.branch));
      });
    });

  workspace
    .command("stop <id>")
    .description("Stop the running agent in a workspace")
    .action(async (id: string) => {
      await withClient(async (client) => {
        const result = await client.post(`/api/workspaces/${id}/stop`, {});
        emit(result, `Stopped the agent in ${id}. State: ${result.workspace.state}.\n`);
      });
    });

  // review -------------------------------------------------------------------
  workspace
    .command("notes <id>")
    .description("List review notes on a workspace")
    .action(async (id: string) => {
      await withClient(async (client) => {
        const result = await client.get(`/api/workspaces/${id}/notes`);
        emit(result, result.notes.length === 0 ? "No review notes.\n" : result.notes.map((note: any) => `${note.id} ${note.file_path}:${note.line} (${note.side}) [${note.status}] ${note.body}`).join("\n") + "\n");
      });
    });

  workspace
    .command("note <id>")
    .description("Add a review note to a diff line")
    .requiredOption("--file <path>", "File path in the workspace")
    .requiredOption("--line <line>", "Line number in the file")
    .requiredOption("--body <text>", "Note text")
    .option("--side <side>", "old or new", "new")
    .action(async (id: string, options: { file: string; line: string; body: string; side: string }) => {
      await withClient(async (client) => {
        const result = await client.post(`/api/workspaces/${id}/notes`, { filePath: options.file, line: Number(options.line), body: options.body, side: options.side });
        emit(result, `Note ${result.note.id} added to ${options.file}:${options.line}.\n`);
      });
    });

  workspace
    .command("send-notes <id>")
    .description("Send open review notes to the agent as a follow-up")
    .action(async (id: string) => {
      await withClient(async (client) => {
        const result = await client.post(`/api/workspaces/${id}/notes/send`, {});
        emit(result, `Sent review notes for ${id}.\n`);
      });
    });

  workspace
    .command("drafts <id>")
    .description("Show drafted commit message and pull request text")
    .action(async (id: string) => {
      await withClient(async (client) => {
        const result = await client.get(`/api/workspaces/${id}/review/drafts`);
        emit(result, `Commit: ${result.commitMessage}\n\nPR title: ${result.prTitle}\n\n${result.prBody}\n`);
      });
    });

  workspace
    .command("feedback <id>")
    .description("Send failing checks or PR comments back to the agent")
    .requiredOption("--kind <kind>", "checks or comments")
    .action(async (id: string, options: { kind: string }) => {
      await withClient(async (client) => {
        const result = await client.post(`/api/workspaces/${id}/review/feedback`, { kind: options.kind });
        emit(result, `Sent ${options.kind} feedback for ${id}.\n`);
      });
    });

  workspace
    .command("pr <id>")
    .description("Commit, push and open a pull request for a workspace")
    .option("--title <title>", "PR title")
    .option("--body <body>", "PR description")
    .option("--message <message>", "Commit message for pending changes")
    .action(async (id: string, options: { title?: string; body?: string; message?: string }) => {
      await withClient(async (client) => {
        const result = await client.post(`/api/workspaces/${id}/pr`, { title: options.title, body: options.body, commitMessage: options.message });
        emit(result, `Pull request opened: ${result.workspace.pr_url ?? result.pr_url ?? "(no URL)"}\n`);
      });
    });

  // worker -------------------------------------------------------------------
  const worker = program.command("worker").description("Start and steer worker agents");
  worker
    .command("start <workspaceId>")
    .description("Start an agent worker in an existing workspace")
    .requiredOption("-m, --message <text>", "Task for the worker")
    .option("--agent <id>", "Agent config id")
    .option("--new-session", "Start a new session")
    .action(async (workspaceId: string, options: { message: string; agent?: string; newSession?: boolean }) => {
      await withClient(async (client) => {
        const result = await client.post(`/api/workspaces/${workspaceId}/messages`, {
          content: options.message,
          agentConfigId: options.agent,
          newSession: Boolean(options.newSession),
        });
        emit(result, `Worker started in ${workspaceId} (session ${result.session.id}).\n`);
      });
    });

  // orchestrate --------------------------------------------------------------
  program
    .command("orchestrate")
    .description("Let a coordinator split a task and start workers in their own worktrees")
    .requiredOption("--repo <path>", "Path to a git repository")
    .requiredOption("--task <task>", "Task for the coordinator")
    .option("--title <title>", "Orchestration title")
    .option("--workers <count>", "Maximum number of workers", "3")
    .option("--agent <id>", "Agent config id")
    .option("--wait", "Wait until the orchestration finishes")
    .option("--timeout <ms>", "Wait timeout in milliseconds", "120000")
    .action(async (options: { repo: string; task: string; title?: string; workers: string; agent?: string; wait?: boolean; timeout: string }) => {
      await withClient(async (client) => {
        const project = await ensureProject(client, options.repo);
        const started = await client.post("/api/orchestrations", {
          projectId: project.id,
          task: options.task,
          title: options.title,
          agentConfigId: options.agent,
          maxWorkers: Number(options.workers),
        });
        let orchestration = started.orchestration;
        if (options.wait) {
          const deadline = Date.now() + Number(options.timeout);
          for (;;) {
            const detail = await client.get(`/api/orchestrations/${orchestration.id}`);
            orchestration = detail.orchestration;
            if ((orchestration.status !== "planning" && orchestration.status !== "running") || Date.now() > deadline) {
              const workers = detail.workers.map((entry: any) => `  - ${entry.title}: ${entry.status}${entry.workspace_id ? ` (${entry.workspace_id})` : ""}${entry.summary ? ` — ${short(entry.summary, 100)}` : ""}`);
              emit(detail, `Orchestration ${orchestration.id}: ${orchestration.status}\n${workers.join("\n")}\n${orchestration.error ? `Error: ${orchestration.error}\n` : ""}${orchestration.result ? `\n${orchestration.result}\n` : ""}`);
              return;
            }
            await sleep(200);
          }
        }
        emit(started, `Orchestration ${orchestration.id} started (${orchestration.status}). Check the dashboard or GET /api/orchestrations/${orchestration.id} for the report, or pass --wait next time.\n`);
      });
    });

  // bot ----------------------------------------------------------------------
  const bot = program.command("bot").description("Create and run bots");

  bot
    .command("list")
    .description("List bots")
    .action(async () => {
      await withClient(async (client) => {
        const result = await client.get("/api/bots");
        if (result.bots.length === 0) {
          emit(result, "No bots yet.\n");
          return;
        }
        const rows = result.bots.map((entry: any) => [entry.id, entry.name, entry.provider, entry.enabled ? "yes" : "no", entry.has_webhook_secret ? "set" : "none"]);
        emit(result, formatTable([["ID", "NAME", "PROVIDER", "ENABLED", "SECRET"], ...rows]));
      });
    });

  bot
    .command("pause <id>")
    .description("Pause a bot: scheduled and webhook runs are refused until it is resumed")
    .action(async (id: string) => {
      await withClient(async (client) => {
        const result = await client.patch(`/api/bots/${id}`, { enabled: false });
        emit(result, `Bot ${id} paused.\n`);
      });
    });

  bot
    .command("resume <id>")
    .description("Resume a paused bot")
    .action(async (id: string) => {
      await withClient(async (client) => {
        const result = await client.patch(`/api/bots/${id}`, { enabled: true });
        emit(result, `Bot ${id} resumed.\n`);
      });
    });

  bot
    .command("delete <id>")
    .description("Delete a bot, its runs and its automations")
    .action(async (id: string) => {
      await withClient(async (client) => {
        await client.del(`/api/bots/${id}`);
        emit({ ok: true }, `Deleted bot ${id}.\n`);
      });
    });

  bot
    .command("create")
    .description("Create a bot")
    .requiredOption("--name <name>", "Bot name")
    .requiredOption("--repo <path>", "Repository the bot works in")
    .option("--provider <provider>", "slack, linear, github or generic", "generic")
    .option("--agent <id>", "Agent config id")
    .option("--secret <secret>", "Webhook signing secret (generated when omitted)")
    .option("--no-auto-pr", "Do not open a pull request automatically")
    .action(async (options: { name: string; repo: string; provider: string; agent?: string; secret?: string; autoPr?: boolean }) => {
      await withClient(async (client) => {
        const project = await ensureProject(client, options.repo);
        const result = await client.post("/api/bots", {
          name: options.name,
          projectId: project.id,
          agentConfigId: options.agent,
          provider: options.provider,
          webhookSecret: options.secret,
          autoPr: options.autoPr !== false,
        });
        emit(
          result,
          `Bot ${result.bot.id} created.\n  webhook: ${client.base}${result.bot.webhook_url}\n  signing secret (shown once): ${result.webhookSecret}\n`,
        );
      });
    });

  bot
    .command("run <id>")
    .description("Run a bot on a task now")
    .requiredOption("--task <task>", "Task for the bot")
    .option("--wait", "Wait for the run to finish")
    .option("--timeout <ms>", "Wait timeout in milliseconds", "120000")
    .action(async (id: string, options: { task: string; wait?: boolean; timeout: string }) => {
      await withClient(async (client) => {
        const started = await client.post(`/api/bots/${id}/run`, { task: options.task });
        let run = started.run;
        if (options.wait) {
          const deadline = Date.now() + Number(options.timeout);
          for (;;) {
            const { runs } = await client.get<{ runs: any[] }>(`/api/bots/${id}/runs`);
            run = runs.find((entry) => entry.id === started.run.id) ?? run;
            if (run.status !== "running" || Date.now() > deadline) {
              emit({ run, workspace_id: started.workspace_id }, `Bot run ${run.id}: ${run.status}${run.note ? ` — ${run.note}` : ""}${run.pr_url ? `\n  PR: ${run.pr_url}` : ""}${run.error ? `\n  Error: ${run.error}` : ""}\n`);
              return;
            }
            await sleep(150);
          }
        }
        emit(started, `Bot run ${run.id} started (workspace ${started.workspace_id ?? "pending"}).\n`);
      });
    });

  bot
    .command("files <id>")
    .description("Show the bot's SOUL.md and MEMORY.md files")
    .action(async (id: string) => {
      await withClient(async (client) => {
        const result = await client.get(`/api/bots/${id}/files`);
        emit(result, result.files.map((file: any) => `===== ${file.name} =====\n${file.content}`).join("\n"));
      });
    });

  bot
    .command("write <id>")
    .description("Replace a bot Markdown file")
    .requiredOption("--file <name>", "SOUL.md or MEMORY.md")
    .option("--content <text>", "New content")
    .option("--from-file <path>", "Read new content from a local file")
    .action(async (id: string, options: { file: string; content?: string; fromFile?: string }) => {
      let content = options.content;
      if (options.fromFile) content = fs.readFileSync(path.resolve(options.fromFile), "utf8");
      if (content === undefined) throw new CliError("Pass --content or --from-file");
      await withClient(async (client) => {
        const result = await client.put(`/api/bots/${id}/files/${encodeURIComponent(options.file)}`, { content });
        emit(result, `Updated ${result.name} for bot ${id}.\n`);
      });
    });

  // schedule and trigger -----------------------------------------------------
  const schedule = program.command("schedule").description("Run bot prompts on a cron schedule");

  schedule
    .command("add")
    .description("Add a scheduled bot run")
    .requiredOption("--name <name>", "Schedule name")
    .requiredOption("--bot <id>", "Bot id")
    .requiredOption("--prompt <prompt>", "Prompt for each run")
    .option("--cron <expr>", "Five-field cron expression")
    .option("--weekdays-at <hour>", "Shorthand for 0 <hour> * * 1-5")
    .action(async (options: { name: string; bot: string; prompt: string; cron?: string; weekdaysAt?: string }) => {
      let cron = options.cron;
      if (options.weekdaysAt !== undefined) {
        const hour = Number(options.weekdaysAt);
        if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new CliError("--weekdays-at must be an hour from 0 to 23");
        cron = `0 ${hour} * * 1-5`;
      }
      if (!cron) throw new CliError("Pass --cron or --weekdays-at");
      await withClient(async (client) => {
        const result = await client.post("/api/automations", { name: options.name, botId: options.bot, kind: "schedule", cron, prompt: options.prompt });
        emit(result, `Schedule ${result.automation.id} created (${cron}).\n`);
      });
    });

  schedule
    .command("list")
    .description("List schedules and their recent runs")
    .action(async () => {
      await withClient(async (client) => {
        const result = await client.get("/api/automations");
        const rows = result.automations
          .filter((entry: any) => entry.kind === "schedule")
          .map((entry: any) => [entry.id, entry.name, entry.cron, entry.enabled ? "yes" : "no", entry.last_run_at ?? "never"]);
        emit(result, rows.length === 0 ? "No schedules yet.\n" : formatTable([["ID", "NAME", "CRON", "ENABLED", "LAST RUN"], ...rows]));
      });
    });

  const trigger = program.command("trigger").description("Run bot prompts on events");
  trigger
    .command("add")
    .description("Add a trigger (pr_opened, check_failed or webhook)")
    .requiredOption("--name <name>", "Trigger name")
    .requiredOption("--bot <id>", "Bot id")
    .requiredOption("--on <event>", "pr_opened, check_failed or webhook")
    .requiredOption("--prompt <prompt>", "Prompt template; {{payload}}, {{event}} and {{summary}} are replaced")
    .option("--secret <secret>", "Signing secret for webhook triggers (generated when omitted)")
    .action(async (options: { name: string; bot: string; on: string; prompt: string; secret?: string }) => {
      await withClient(async (client) => {
        const result = await client.post("/api/automations", {
          name: options.name,
          botId: options.bot,
          kind: "trigger",
          event: options.on,
          prompt: options.prompt,
          webhookSecret: options.secret,
        });
        emit(result, `Trigger ${result.automation.id} created for ${options.on}.${result.webhookSecret ? `\n  signing secret (shown once): ${result.webhookSecret}` : ""}\n`);
      });
    });
  trigger
    .command("list")
    .description("List triggers")
    .action(async () => {
      await withClient(async (client) => {
        const result = await client.get("/api/automations");
        const rows = result.automations
          .filter((entry: any) => entry.kind === "trigger")
          .map((entry: any) => [entry.id, entry.name, entry.event, entry.enabled ? "yes" : "no", entry.last_run_at ?? "never"]);
        emit(result, rows.length === 0 ? "No triggers yet.\n" : formatTable([["ID", "NAME", "EVENT", "ENABLED", "LAST RUN"], ...rows]));
      });
    });

  const automation = program.command("automation").description("Run or remove automations");
  automation
    .command("run <id>")
    .description("Run an automation now")
    .option("--wait", "Wait for its workspace to settle")
    .option("--timeout <ms>", "Wait timeout in milliseconds", "120000")
    .action(async (id: string, options: { wait?: boolean; timeout: string }) => {
      await withClient(async (client) => {
        const result = await client.post(`/api/automations/${id}/run`, { summary: "Manual run from the CLI." });
        let workspace = null;
        if (options.wait && result.run.workspace_id) workspace = await waitWorkspace(client, result.run.workspace_id, Number(options.timeout));
        emit({ ...result, workspace }, `Automation ${id} ran (${result.run.id})${result.run.workspace_id ? `, workspace ${result.run.workspace_id}` : ""}${workspace ? `, state ${workspace.state}` : ""}.\n`);
      });
    });
  automation
    .command("remove <id>")
    .description("Remove an automation")
    .action(async (id: string) => {
      await withClient(async (client) => {
        await client.del(`/api/automations/${id}`);
        emit({ ok: true }, `Removed automation ${id}.\n`);
      });
    });

  // doctor, cleanup ----------------------------------------------------------
  program
    .command("doctor")
    .description("Check git, worktrees, stale entries, plugins and the server")
    .option("--cleanup", "Clean stale worktrees before reporting")
    .action(async (options: { cleanup?: boolean }) => {
      await withClient(async (client) => {
        let cleanupResult: any = null;
        if (options.cleanup) cleanupResult = await client.post("/api/doctor/cleanup", {});
        const report = await client.get("/api/doctor");
        const lines = report.checks.map((check: any) => `[${check.status}] ${check.name}: ${check.detail}`);
        for (const stale of report.stale_worktrees) lines.push(`  stale: ${stale.path} — ${stale.reason}`);
        if (cleanupResult) {
          lines.push("", `Cleanup: removed ${cleanupResult.cleaned.length}, skipped ${cleanupResult.skipped.length}.`);
          for (const line of cleanupResult.cleaned) lines.push(`  cleaned: ${line}`);
          for (const line of cleanupResult.skipped) lines.push(`  skipped: ${line}`);
        }
        emit({ ...report, cleanup: cleanupResult }, `${lines.join("\n")}\n`);
        if (!report.ok) throw new CliError("Doctor found problems. Fix the failed or stale items above.");
      });
    });

  program
    .command("cleanup")
    .description("Prune stale worktrees and leftover merge folders")
    .action(async () => {
      await withClient(async (client) => {
        const result = await client.post("/api/doctor/cleanup", {});
        emit(result, `Cleaned ${result.cleaned.length}, skipped ${result.skipped.length}.\n${[...result.cleaned, ...result.skipped].map((line: string) => `  ${line}`).join("\n")}${result.cleaned.length + result.skipped.length > 0 ? "\n" : ""}`);
      });
    });

  // open ---------------------------------------------------------------------
  program
    .command("open [workspaceId]")
    .description("Open the dashboard in your browser")
    .option("--print-url", "Print the URL instead of opening a browser")
    .action(async (workspaceId: string | undefined, options: { printUrl?: boolean }) => {
      const optionsGlobal = program.opts<{ machine?: string; url?: string }>();
      let url: string;
      const machineName = optionsGlobal.machine ?? context.env.BERTH_MACHINE;
      if (optionsGlobal.url) {
        url = optionsGlobal.url.replace(/\/+$/, "");
      } else if (machineName) {
        const machine = readMachines(path.join(berthHome(context.env), "machines.json")).machines.find((entry) => entry.name === machineName);
        if (!machine) throw new CliError(`Machine "${machineName}" is not paired`);
        if (machine.kind === "ssh") {
          const port = machine.remotePort ?? 4317;
          throw new CliError(`Machine "${machineName}" is an SSH machine; \`berth open\` does not keep an SSH tunnel alive. Start one with: ssh -N -L ${port}:127.0.0.1:${port} ${machine.target} and open http://127.0.0.1:${port}/`);
        }
        url = machine.target;
      } else {
        url = localUrl(context.env);
      }
      url += `/${workspaceId ? `#/w/${encodeURIComponent(workspaceId)}` : ""}`;
      if (options.printUrl) {
        out(`${url}\n`);
        return;
      }
      const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
      const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
      const child = spawn(command, args, { stdio: "ignore", detached: true });
      child.on("error", () => out(`Open this URL in a browser: ${url}\n`));
      child.unref();
      out(`Opening ${url}\n`);
    });

  // machines -----------------------------------------------------------------
  program
    .command("pair <name> <target>")
    .description("Pair a remote Berth server by URL or ssh://user@host[:port]")
    .option("--token <token>", "Bearer token for the remote server")
    .option("--remote-port <port>", "Port the remote server listens on (SSH only)", "4317")
    .action((name: string, target: string, options: { token?: string; remotePort: string }) => {
      let machine: MachineConfig;
      try {
        machine = parseMachineTarget({ name, target, token: options.token });
      } catch (error) {
        throw new CliError(errorText(error));
      }
      if (machine.kind === "ssh") {
        const rawPort = options.remotePort.trim();
        const port = Number(rawPort);
        if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
          throw new CliError("--remote-port must be an integer between 1 and 65535");
        }
        machine.remotePort = port;
      }
      upsertMachine(path.join(berthHome(context.env), "machines.json"), machine);
      emit(publicMachine(machine), `Paired ${machine.name} (${machine.kind}: ${machine.target})${machine.token ? "" : " — no token stored; set BERTH_TOKEN when you use it"}.\n`);
    });

  program
    .command("unpair <name>")
    .description("Remove a paired machine")
    .action((name: string) => {
      if (!removeMachine(path.join(berthHome(context.env), "machines.json"), name)) throw new CliError(`Machine "${name}" is not paired`);
      emit({ ok: true }, `Unpaired ${name}.\n`);
    });

  program
    .command("machines")
    .description("List paired machines and check URL machines")
    .action(async () => {
      const local = { name: "local", kind: "local", target: os.hostname(), status: "this server" };
      const machines = readMachines(path.join(berthHome(context.env), "machines.json")).machines;
      const rows: string[][] = [[local.name, local.kind, local.target, local.status]];
      const payload: any[] = [local];
      for (const machine of machines) {
        let status = "configured (ssh)";
        if (machine.kind === "url") {
          try {
            const response = await fetch(`${machine.target.replace(/\/+$/, "")}/api/health`, { signal: AbortSignal.timeout(2000) });
            status = response.ok ? "online" : `offline (HTTP ${response.status})`;
          } catch {
            status = "offline";
          }
        }
        rows.push([machine.name, machine.kind, machine.target, status]);
        payload.push({ ...publicMachine(machine), status });
      }
      emit({ machines: payload }, formatTable([["NAME", "KIND", "TARGET", "STATUS"], ...rows]));
    });

  // settings and usage --------------------------------------------------------
  const settings = program.command("settings").description("Show settings or update integration tokens");

  settings
    .command("show")
    .description("Show public settings and integration status")
    .action(async () => {
      await withClient(async (client) => {
        const result = await client.get("/api/settings");
        emit(result, `Home: ${result.home}\nVersion: ${result.version}\nGitHub token: ${result.github?.configured ? "set" : "not set"}\nLinear token: ${result.linear?.configured ? "set" : "not set"}\nIdle timeout: ${result.idleTimeoutSec}s\n`);
      });
    });

  settings
    .command("tokens")
    .description("Set or clear GitHub and Linear tokens (stored on the server)")
    .option("--github-token <token>", "GitHub token; pass an empty string to clear")
    .option("--linear-token <token>", "Linear API token; pass an empty string to clear")
    .action(async (options: { githubToken?: string; linearToken?: string }) => {
      if (options.githubToken === undefined && options.linearToken === undefined) throw new CliError("Pass --github-token and/or --linear-token");
      await withClient(async (client) => {
        const result = await client.put("/api/settings", {
          githubToken: options.githubToken,
          linearToken: options.linearToken,
        });
        emit(result, `Settings saved. GitHub token: ${result.github?.configured ? "set" : "not set"}; Linear token: ${result.linear?.configured ? "set" : "not set"}.\n`);
      });
    });

  program
    .command("usage")
    .description("Show the latest usage snapshots reported by agents")
    .action(async () => {
      await withClient(async (client) => {
        const result = await client.get("/api/usage");
        if (result.items.length === 0) {
          emit(result, "No usage reported yet. Usage is shown only from real agent output; otherwise it is unknown.\n");
          return;
        }
        const rows = result.items.map((entry: any) => [entry.agent, entry.metric, String(entry.used), entry.limit_value === null ? "-" : String(entry.limit_value), entry.source]);
        emit(result, formatTable([["AGENT", "METRIC", "USED", "LIMIT", "SOURCE"], ...rows]));
      });
    });

  // plugins, themes ----------------------------------------------------------
  const plugins = program.command("plugins").description("Manage local plugins");
  plugins
    .command("list")
    .description("List installed plugins")
    .action(() => {
      const loaded = readPlugins(path.join(berthHome(context.env), "plugins"));
      const rows = loaded.plugins.map((plugin) => [plugin.id, plugin.name, plugin.version, plugin.type, plugin.description]);
      const errorsText = loaded.errors.map((entry) => `invalid plugin ${entry.folder}: ${entry.error}\n`).join("");
      const successText = rows.length === 0 ? "No plugins installed. Try: berth plugins install examples/plugins/north-star-theme\n" : formatTable([["ID", "NAME", "VERSION", "TYPE", "DESCRIPTION"], ...rows]);
      emit(loaded, `${successText}${errorsText}`);
    });
  plugins
    .command("install <source>")
    .description("Install a plugin folder into the local plugins directory")
    .action((source: string) => {
      try {
        const plugin = installPlugin(path.resolve(source), path.join(berthHome(context.env), "plugins"));
        emit(plugin, `Installed ${plugin.name} ${plugin.version} (${plugin.type}) as ${plugin.id}.\n`);
      } catch (error) {
        throw new CliError(errorText(error));
      }
    });

  program
    .command("themes")
    .description("List built-in and installed themes")
    .action(() => {
      const loaded = readPlugins(path.join(berthHome(context.env), "plugins"));
      const builtin = [
        { id: "harbor", name: "Harbor (dark)" },
        { id: "daylight", name: "Daylight (light)" },
      ];
      const pluginThemes = loaded.plugins.filter((plugin) => plugin.theme).map((plugin) => ({ id: plugin.theme!.id, name: plugin.theme!.name, plugin: plugin.id }));
      emit({ themes: [...builtin, ...pluginThemes] }, [...builtin.map((theme) => `  ${theme.id} — ${theme.name}`), ...pluginThemes.map((theme) => `  ${theme.id} — ${theme.name} (plugin ${theme.plugin})`)].join("\n") + "\n");
    });

  try {
    await program.parseAsync(argv, { from: "user" });
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode === 0 ? 0 : error.exitCode || 1;
    }
    if (error instanceof CliError) {
      err(`Error: ${error.message}\n`);
      return 1;
    }
    err(`Error: ${errorText(error)}\n`);
    return 1;
  }
}
