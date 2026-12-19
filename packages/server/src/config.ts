import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ServerConfig {
  home: string;
  dbPath: string;
  worktreesRoot: string;
  botsDir: string;
  pluginsDir: string;
  attachmentsDir: string;
  machinesFile: string;
  port: number;
  host: string;
  token: string;
  /** Extra browser origins allowed to call the API (same-origin is always allowed). */
  corsOrigins: string[];
  /** Extra hostnames (without port) allowed in the Host header for API and WebSocket requests. */
  allowedHosts: string[];
  /** Trust X-Forwarded-Proto from a TLS-terminating reverse proxy when checking same-origin requests. */
  trustProxy: boolean;
  idleTimeoutMs: number;
  webDist: string;
  repoRoot: string;
  fakeAgentPath: string;
  githubApiBase: string;
  linearApiBase: string;
  schedulerIntervalMs: number;
  maxOrchestrationWorkers: number;
}

export type ServerConfigOverrides = Partial<ServerConfig>;

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(here, "../../..");

function envNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

export function resolveConfig(overrides: ServerConfigOverrides = {}): ServerConfig {
  const home = path.resolve(overrides.home ?? process.env.BERTH_HOME ?? path.join(os.homedir(), ".berth"));
  const repoRoot = path.resolve(overrides.repoRoot ?? defaultRepoRoot);
  const idleSeconds = envNumber("BERTH_IDLE_TIMEOUT_SEC");
  const config: ServerConfig = {
    home,
    dbPath: path.join(home, "berth.db"),
    worktreesRoot: path.join(home, "worktrees"),
    botsDir: path.join(home, "bots"),
    pluginsDir: path.join(home, "plugins"),
    attachmentsDir: path.join(home, "attachments"),
    machinesFile: path.join(home, "machines.json"),
    port: envNumber("BERTH_PORT") ?? 4317,
    host: process.env.BERTH_HOST ?? "127.0.0.1",
    token: process.env.BERTH_TOKEN ?? "",
    corsOrigins: (process.env.BERTH_CORS_ORIGINS ?? "")
      .split(",")
      .map((value) => value.trim().replace(/\/+$/, ""))
      .filter(Boolean),
    allowedHosts: (process.env.BERTH_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
    trustProxy: ["1", "true", "yes"].includes((process.env.BERTH_TRUST_PROXY ?? "").toLowerCase()),
    idleTimeoutMs: idleSeconds !== undefined ? Math.max(0, idleSeconds * 1000) : 120_000,
    webDist: path.join(repoRoot, "apps/web/dist"),
    repoRoot,
    fakeAgentPath: path.join(repoRoot, "examples/agents/fake-agent.mjs"),
    githubApiBase: process.env.BERTH_GITHUB_API_URL ?? "https://api.github.com",
    linearApiBase: process.env.BERTH_LINEAR_API_URL ?? "https://api.linear.app/graphql",
    schedulerIntervalMs: 15_000,
    maxOrchestrationWorkers: 4,
    ...overrides,
  };
  // Overrides are applied last, but derived paths must follow an overridden home.
  if (overrides.home && !overrides.dbPath) config.dbPath = path.join(config.home, "berth.db");
  if (overrides.home && !overrides.worktreesRoot) config.worktreesRoot = path.join(config.home, "worktrees");
  if (overrides.home && !overrides.botsDir) config.botsDir = path.join(config.home, "bots");
  if (overrides.home && !overrides.pluginsDir) config.pluginsDir = path.join(config.home, "plugins");
  if (overrides.home && !overrides.attachmentsDir) config.attachmentsDir = path.join(config.home, "attachments");
  if (overrides.home && !overrides.machinesFile) config.machinesFile = path.join(config.home, "machines.json");
  if (overrides.repoRoot && !overrides.fakeAgentPath) config.fakeAgentPath = path.join(config.repoRoot, "examples/agents/fake-agent.mjs");
  if (overrides.repoRoot && !overrides.webDist) config.webDist = path.join(config.repoRoot, "apps/web/dist");
  fs.mkdirSync(config.home, { recursive: true });
  fs.mkdirSync(config.worktreesRoot, { recursive: true });
  fs.mkdirSync(config.botsDir, { recursive: true });
  fs.mkdirSync(config.pluginsDir, { recursive: true });
  fs.mkdirSync(config.attachmentsDir, { recursive: true });
    try {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.chmodSync(home, 0o700);
  } catch {
    // Best effort: some filesystems do not support chmod.
  }
  return config;
}

export const DEFAULT_PORT = 4317;
