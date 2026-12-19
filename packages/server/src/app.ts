import dns from "node:dns/promises";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";
import {
  bearerMatches,
  isPathInside,
  parseMachineTarget,
  publicMachine,
  readMachines,
  readPlugins,
  removeMachine,
  upsertMachine,
  type KeepMode,
} from "@berth/core";
import { AutomationService } from "./automations.js";
import { BotService } from "./bots.js";
import { resolveConfig, type ServerConfig, type ServerConfigOverrides } from "./config.js";
import { Store } from "./db.js";
import { DoctorService } from "./doctor.js";
import { EventBus } from "./events.js";
import { IntegrationsService } from "./integrations.js";
import { OrchestratorService } from "./orchestrator.js";
import { WorkspaceService, type CreateWorkspaceInput } from "./workspaces.js";
import { AppError, NotFoundError, asRecord } from "./util.js";

export const VERSION = "0.1.0";

/** True for loopback and private-network addresses only (never link-local or public addresses). */
export function isPrivatePreviewAddress(address: string): boolean {
  const raw = address.trim().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const version = net.isIP(raw);
  if (version === 4) {
    const parts = raw.split(".").map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    const [a, b] = parts as [number, number, number, number];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (version === 6) {
    const lower = raw.toLowerCase();
    if (lower === "::1") return true;
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivatePreviewAddress(mapped[1]!);
    return /^f[cd][0-9a-f]{0,2}:/.test(lower);
  }
  return false;
}

/** The browser preview only proxies local or private-network dev servers. */
interface PreviewAddress {
  address: string;
  family: number;
}

async function resolvePreviewTarget(url: URL): Promise<PreviewAddress[]> {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new AppError(400, "Only http and https preview URLs are supported");
  if (url.username || url.password) throw new AppError(400, "Preview URLs must not include credentials");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new AppError(400, "Preview URL needs a host");
  if (host === "localhost" || host.endsWith(".localhost")) return [{ address: "127.0.0.1", family: 4 }];
  const literal = net.isIP(host);
  if (literal) {
    if (!isPrivatePreviewAddress(host)) throw new AppError(400, "Preview URLs must point to a local or private-network address");
    return [{ address: host, family: literal }];
  }
  let addresses: { address: string; family: number }[];
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new AppError(400, "Preview URL host could not be resolved");
  }
  if (addresses.length === 0 || addresses.some((entry) => !isPrivatePreviewAddress(entry.address))) {
    throw new AppError(400, "Preview URLs must point to a local or private-network address");
  }
  return addresses.map((entry) => ({ address: entry.address, family: entry.family }));
}

/** Fetch one preview hop using the validated address, so DNS cannot be rebound between check and connect. */
function fetchPreview(url: URL, addresses: PreviewAddress[]): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const chosen = addresses[0]!;
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const request = transport.request(
      {
        protocol: url.protocol,
        hostname: host,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { Host: url.host, "User-Agent": "berth-preview", Accept: "text/html,application/xhtml+xml" },
        timeout: 15_000,
        lookup: ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
          if (options?.all) callback(null, addresses.map((entry) => ({ address: entry.address, family: entry.family })));
          else callback(null, chosen.address, chosen.family);
        }) as never,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 3_000_000) {
            response.destroy();
            fail(new AppError(413, "Preview page is larger than 3 MB"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) });
        });
        response.on("error", fail);
      },
    );
    request.on("timeout", () => request.destroy(new Error("Preview request timed out")));
    request.on("error", fail);
    request.end();
  });
}

function hostNameOf(header: string | undefined): string {
  const value = (header ?? "").trim().toLowerCase();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end > 0 ? value.slice(1, end) : "";
  }
  return value.split(":")[0] ?? "";
}

function isTrustedHost(header: string | undefined, allowedHosts: string[]): boolean {
  const host = hostNameOf(header);
  if (!host) return false;
  if (host === "localhost") return true;
  if (net.isIP(host) !== 0) return true;
  return allowedHosts.includes(host);
}

function requestProtocol(request: FastifyRequest, trustProxy: boolean): string {
  const forwardedProto = trustProxy ? String(request.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim().toLowerCase() : "";
  return forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : request.protocol;
}

interface RawRequest extends FastifyRequest {
  rawBody?: Buffer;
}

const WEB_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

function rawBodyOf(request: FastifyRequest): Buffer {
  return (request as RawRequest).rawBody ?? Buffer.alloc(0);
}

function paramsOf(request: FastifyRequest): Record<string, string> {
  return request.params as Record<string, string>;
}

function queryOf(request: FastifyRequest): Record<string, string | undefined> {
  const query = request.query as Record<string, unknown>;
  const output: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(query)) output[key] = Array.isArray(value) ? String(value[0]) : value === undefined ? undefined : String(value);
  return output;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const assetsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../assets");

export interface BerthServer {
  app: FastifyInstance;
  config: ServerConfig;
  store: Store;
  bus: EventBus;
  workspaces: WorkspaceService;
  integrations: IntegrationsService;
  bots: BotService;
  automations: AutomationService;
  orchestrator: OrchestratorService;
  doctor: DoctorService;
}

export async function createBerthServer(overrides: ServerConfigOverrides = {}): Promise<BerthServer> {
  const config = resolveConfig(overrides);
  const store = new Store(config.dbPath);
  const bus = new EventBus();
  const app = fastify({ logger: false, bodyLimit: 16 * 1024 * 1024, trustProxy: false });
  await app.register(websocket);

  const workspaces = new WorkspaceService(store, bus, config);
  const integrations = new IntegrationsService(store, config);
  workspaces.integrations = integrations;
  const bots = new BotService(store, bus, config, workspaces, integrations);
  const automations = new AutomationService(store, bus);
  bots.automations = automations;
  automations.attachBots(bots);
  const orchestrator = new OrchestratorService(store, bus, config, workspaces);
  const doctor = new DoctorService(store, config, workspaces);

  workspaces.sessions.reconcileOnStartup();
  orchestrator.reconcileOnStartup();
  bots.reconcileOnStartup();
  automations.reconcileOnStartup();
  automations.startScheduler(config.schedulerIntervalMs);

  const api: BerthServer = { app, config, store, bus, workspaces, integrations, bots, automations, orchestrator, doctor };

  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as RawRequest).rawBody = body as Buffer;
    const buffer = body as Buffer;
    if (buffer.length === 0) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(buffer.toString("utf8")) as unknown);
    } catch {
      done(new AppError(400, "Request body is not valid JSON"), undefined);
    }
  });

  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "buffer" }, (request, body, done) => {
    const buffer = body as Buffer;
    (request as RawRequest).rawBody = buffer;
    const form = new URLSearchParams(buffer.toString("utf8"));
    const output: Record<string, string> = {};
    form.forEach((value, key) => {
      output[key] = value;
    });
    if (typeof output.payload === "string") {
      try {
        done(null, JSON.parse(output.payload) as unknown);
        return;
      } catch {
        // Keep the raw form fields when payload is not JSON.
      }
    }
    done(null, output);
  });

  // Preserve the exact bytes of webhook payloads sent as text/plain or other non-JSON types.
  app.addContentTypeParser("text/plain", { parseAs: "buffer" }, (request, body, done) => {
    const buffer = body as Buffer;
    (request as RawRequest).rawBody = buffer;
    done(null, buffer.toString("utf8"));
  });
  app.addContentTypeParser("*", { parseAs: "buffer" }, (request, body, done) => {
    const buffer = body as Buffer;
    (request as RawRequest).rawBody = buffer;
    done(null, buffer);
  });

  const allowedOrigins = new Set(config.corsOrigins.map((origin) => origin.replace(/\/+$/, "")));
  const sseStreams = new Set<http.ServerResponse>();
  const wsSockets = new Set<{ close: (code?: number, reason?: string) => void }>();
  app.addHook("preClose", async () => {
    for (const stream of sseStreams) {
      try {
        stream.end();
        stream.socket?.destroy();
      } catch {
        // Stream already closed.
      }
    }
    sseStreams.clear();
    for (const socket of wsSockets) {
      try {
        socket.close(1001, "Server shutting down");
      } catch {
        // Socket already closed.
      }
    }
  });
  app.addHook("onRequest", async (request, reply) => {
    const pathname = request.url.split("?")[0] ?? "";
    const hostHeader = request.headers.host;
    // API requests must use localhost, an IP literal, or a configured hostname. This stops DNS-rebinding pages
    // whose hostname resolves to loopback from being treated as same-origin with the server.
    if (pathname.startsWith("/api/") && !isTrustedHost(hostHeader, config.allowedHosts)) {
      return reply.code(403).send({ error: "Host is not allowed. Add it to BERTH_ALLOWED_HOSTS on the server." });
    }
    const origin = request.headers.origin;
    if (origin) {
      // Same-origin requests and explicitly configured browser origins are allowed.
      // Everything else is refused so a random web page cannot drive a local server.
      const protocol = requestProtocol(request, config.trustProxy);
      const ownOrigin = `${protocol}://${hostHeader ?? ""}`;
      if ((origin !== ownOrigin || !isTrustedHost(hostHeader, config.allowedHosts)) && !allowedOrigins.has(origin)) {
        return reply.code(403).send({ error: "Cross-origin requests are not allowed. Add this origin to BERTH_CORS_ORIGINS on the server." });
      }
      reply.header("access-control-allow-origin", origin);
      reply.header("vary", "Origin");
      if (request.method === "OPTIONS") {
        reply.header("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
        reply.header("access-control-allow-headers", "Authorization,Content-Type,X-Berth-Signature");
        return reply.code(204).send();
      }
    } else if (request.method === "OPTIONS") {
      return reply.code(204).send();
    }
    if (
      config.token &&
      pathname.startsWith("/api/") &&
      pathname !== "/api/health" &&
      !pathname.startsWith("/api/webhooks/")
    ) {
      if (!bearerMatches(request.headers.authorization, config.token)) {
        return reply.code(401).send({ error: "Unauthorized. Send Authorization: Bearer <token>." });
      }
    }
    return undefined;
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({ error: error.message, details: error.details });
    }
    const failure = error as unknown as { statusCode?: unknown; message?: unknown };
    const status = typeof failure.statusCode === "number" ? failure.statusCode : 500;
    const message = typeof failure.message === "string" ? failure.message : "Request failed";
    if (status >= 400 && status < 500) return reply.code(status).send({ error: message });
    return reply.code(500).send({ error: "Internal server error" });
  });

  // Health -------------------------------------------------------------------
  app.get("/api/health", async () => ({ ok: true, name: "berth", version: VERSION, time: new Date().toISOString() }));

  // Agents -------------------------------------------------------------------
  app.get("/api/agents", async () => ({ agents: workspaces.listAgents() }));
  app.post("/api/agents", async (request, reply) => {
    const body = asRecord(request.body);
    const agent = workspaces.createAgent({
      name: body.name as string,
      command: body.command as string,
      description: body.description as string | undefined,
    });
    return reply.code(201).send({ agent });
  });
  app.patch("/api/agents/:id", async (request) => {
    const body = asRecord(request.body);
    return {
      agent: workspaces.updateAgent(paramsOf(request).id!, {
        name: body.name as string | undefined,
        command: body.command as string | undefined,
        description: body.description as string | undefined,
      }),
    };
  });
  app.delete("/api/agents/:id", async (request) => {
    workspaces.deleteAgent(paramsOf(request).id!);
    return { ok: true };
  });

  // Projects -----------------------------------------------------------------
  app.get("/api/projects", async () => ({ projects: workspaces.listProjects() }));
  app.post("/api/projects", async (request, reply) => {
    const body = asRecord(request.body);
    const project = await workspaces.createProject({ path: body.path as string, name: body.name as string | undefined });
    return reply.code(201).send({ project });
  });
  app.delete("/api/projects/:id", async (request) => {
    workspaces.deleteProject(paramsOf(request).id!);
    return { ok: true };
  });

  // Workspaces ---------------------------------------------------------------
  app.get("/api/workspaces", async () => ({ workspaces: await workspaces.listWorkspaces() }));
  app.post("/api/workspaces", async (request, reply) => {
    const workspace = await workspaces.createWorkspace(asRecord(request.body) as unknown as CreateWorkspaceInput);
    return reply.code(201).send({ workspace });
  });
  app.get("/api/workspaces/:id", async (request) => workspaces.detail(paramsOf(request).id!));
  app.post("/api/workspaces/:id/messages", async (request, reply) => {
    const body = asRecord(request.body);
    const result = workspaces.sendMessage(paramsOf(request).id!, {
      content: body.content as string,
      sessionId: body.sessionId as string | undefined,
      agentConfigId: body.agentConfigId as string | undefined,
      newSession: body.newSession === true,
      attachments: Array.isArray(body.attachments) ? (body.attachments.filter((value) => typeof value === "string") as string[]) : undefined,
    });
    return reply.code(201).send(result);
  });
  app.post("/api/workspaces/:id/stop", async (request) => ({ workspace: await workspaces.stopWorkspace(paramsOf(request).id!) }));
  app.post("/api/workspaces/:id/keep", async (request) => {
    const body = asRecord(request.body);
    const mode = body.mode === undefined || body.mode === "merge" ? "merge" : body.mode === "branch" ? "branch" : null;
    if (!mode) throw new AppError(400, "mode must be merge or branch");
    const result = await workspaces.keepWorkspace(paramsOf(request).id!, mode as KeepMode, body.commitMessage as string | undefined);
    return result;
  });
  app.post("/api/workspaces/:id/drop", async (request) => ({ workspace: await workspaces.dropWorkspace(paramsOf(request).id!) }));
  app.get("/api/workspaces/:id/diff", async (request) => workspaces.diff(paramsOf(request).id!));
  app.get("/api/workspaces/:id/files", async (request) => ({ files: workspaces.files(paramsOf(request).id!) }));
  app.get("/api/workspaces/:id/files/raw", async (request, reply) => {
    const file = workspaces.readFile(paramsOf(request).id!, queryOf(request).path ?? "");
    reply.header("Content-Type", file.mime);
    reply.header("Content-Disposition", "inline");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "no-store");
    reply.header("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    return reply.send(file.data);
  });
  app.post("/api/workspaces/:id/attachments", { bodyLimit: 16 * 1024 * 1024 }, async (request, reply) => {
    const body = asRecord(request.body);
    const attachment = workspaces.saveAttachment(paramsOf(request).id!, {
      name: body.name as string,
      dataBase64: body.dataBase64 as string,
    });
    return reply.code(201).send(attachment);
  });

  // Review notes -------------------------------------------------------------
  app.get("/api/workspaces/:id/notes", async (request) => ({ notes: workspaces.listNotes(paramsOf(request).id!) }));
  app.post("/api/workspaces/:id/notes", async (request, reply) => {
    const body = asRecord(request.body);
    const note = await workspaces.addNote(paramsOf(request).id!, {
      filePath: body.filePath as string,
      side: body.side as string | undefined,
      line: body.line as number,
      body: body.body as string,
    });
    return reply.code(201).send({ note });
  });
  app.patch("/api/notes/:id", async (request) => {
    const body = asRecord(request.body);
    return { note: workspaces.updateNote(paramsOf(request).id!, { body: body.body as string | undefined }) };
  });
  app.delete("/api/notes/:id", async (request) => {
    workspaces.deleteNote(paramsOf(request).id!);
    return { ok: true };
  });
  app.post("/api/workspaces/:id/notes/send", async (request) => workspaces.sendNotes(paramsOf(request).id!));
  app.get("/api/workspaces/:id/review/drafts", async (request) => workspaces.drafts(paramsOf(request).id!));
  app.post("/api/workspaces/:id/review/feedback", async (request) => {
    const body = asRecord(request.body);
    if (body.kind !== "checks" && body.kind !== "comments") throw new AppError(400, "kind must be checks or comments");
    return workspaces.sendFeedback(paramsOf(request).id!, body.kind);
  });
  app.post("/api/workspaces/:id/pr", async (request) => {
    const body = asRecord(request.body);
    return workspaces.openPullRequest(paramsOf(request).id!, {
      title: body.title as string | undefined,
      body: body.body as string | undefined,
      commitMessage: body.commitMessage as string | undefined,
    });
  });

  // Sessions -----------------------------------------------------------------
  app.get("/api/sessions/:id", async (request) => workspaces.sessionDetail(paramsOf(request).id!));
  app.get("/api/sessions/:id/output", async (request, reply) => {
    const session = store.getSession(paramsOf(request).id!);
    if (!session) throw new NotFoundError("Session not found");
    reply.header("Content-Type", "text/plain; charset=utf-8");
    reply.header("Cache-Control", "no-store");
    return reply.send(workspaces.sessionOutput(session.id));
  });

  // Orchestrations -----------------------------------------------------------
  app.get("/api/orchestrations", async () => ({ orchestrations: orchestrator.listOrchestrations() }));
  app.post("/api/orchestrations", async (request, reply) => {
    const body = asRecord(request.body);
    const orchestration = await orchestrator.start({
      projectId: body.projectId as string,
      task: body.task as string,
      title: body.title as string | undefined,
      agentConfigId: body.agentConfigId as string | undefined,
      maxWorkers: body.maxWorkers as number | undefined,
      baseBranch: body.baseBranch as string | undefined,
    });
    return reply.code(202).send({ orchestration });
  });
  app.get("/api/orchestrations/:id", async (request) => orchestrator.detail(paramsOf(request).id!));

  // Bots ---------------------------------------------------------------------
  app.get("/api/bots", async () => ({
    bots: bots.listBots().map((bot) => bots.publicBot(bot)),
    runs: store.listBotRuns(undefined, 40),
  }));
  app.post("/api/bots", async (request, reply) => {
    const body = asRecord(request.body);
    const created = bots.createBot({
      name: body.name as string,
      projectId: body.projectId as string,
      agentConfigId: body.agentConfigId as string | undefined,
      provider: body.provider as string | undefined,
      webhookSecret: body.webhookSecret as string | undefined,
      autoPr: body.autoPr as boolean | undefined,
      enabled: body.enabled as boolean | undefined,
    });
    return reply.code(201).send({ bot: bots.publicBot(created.bot), webhookSecret: created.webhookSecret });
  });
  app.patch("/api/bots/:id", async (request) => {
    const body = asRecord(request.body);
    const bot = bots.updateBot(paramsOf(request).id!, {
      name: body.name as string | undefined,
      agentConfigId: body.agentConfigId as string | undefined,
      projectId: body.projectId as string | undefined,
      webhookSecret: body.webhookSecret as string | undefined,
      autoPr: body.autoPr as boolean | undefined,
      enabled: body.enabled as boolean | undefined,
    });
    return { bot: bots.publicBot(bot) };
  });
  app.delete("/api/bots/:id", async (request) => {
    bots.deleteBot(paramsOf(request).id!);
    return { ok: true };
  });
  app.get("/api/bots/:id/files", async (request) => ({ files: bots.listFiles(paramsOf(request).id!) }));
  app.get("/api/bots/:id/files/:name", async (request) => {
    const name = paramsOf(request).name!;
    return { name, content: bots.readFile(paramsOf(request).id!, name) };
  });
  app.put("/api/bots/:id/files/:name", async (request) => {
    const body = asRecord(request.body);
    const name = paramsOf(request).name!;
    return { name, content: bots.writeFile(paramsOf(request).id!, name, body.content as string) };
  });
  app.post("/api/bots/:id/run", async (request, reply) => {
    const body = asRecord(request.body);
    const result = await bots.runBot(paramsOf(request).id!, { trigger: "manual", task: body.task as string });
    return reply.code(202).send({ run: result.run, workspace_id: result.workspace?.id ?? null });
  });
  app.get("/api/bots/:id/runs", async (request) => {
    bots.getBot(paramsOf(request).id!);
    return { runs: store.listBotRuns(paramsOf(request).id!, 50) };
  });

  // Webhooks -----------------------------------------------------------------
  app.post("/api/webhooks/:provider/:botId", { bodyLimit: 1_000_000 }, async (request, reply) => {
    const { provider, botId } = paramsOf(request);
    const headers = request.headers as Record<string, string | string[] | undefined>;
    const raw = rawBodyOf(request);
    let payload: Record<string, unknown>;
    if (typeof request.body === "string") {
      try {
        payload = asRecord(JSON.parse(request.body));
      } catch {
        payload = { text: request.body };
      }
    } else if (Buffer.isBuffer(request.body)) {
      const text = request.body.toString("utf8");
      try {
        payload = asRecord(JSON.parse(text));
      } catch {
        payload = { text };
      }
    } else {
      payload = asRecord(request.body);
    }
    let result;
    if (provider === "slack") result = await bots.handleSlackWebhook(botId!, headers, raw, payload);
    else if (provider === "linear") result = await bots.handleLinearWebhook(botId!, headers, raw, payload);
    else if (provider === "github") result = await bots.handleGitHubWebhook(botId!, headers, raw, payload);
    else if (provider === "generic") result = await bots.handleGenericWebhook(botId!, headers, raw, payload);
    else throw new NotFoundError("Unknown webhook provider");
    return reply.code(result.status).send(result.body);
  });

  // Automations --------------------------------------------------------------
  app.get("/api/automations", async () => ({
    automations: automations.listAutomations().map((automation) => automations.publicAutomation(automation)),
    runs: automations.listRuns(),
  }));
  app.post("/api/automations", async (request, reply) => {
    const body = asRecord(request.body);
    const created = automations.createAutomation({
      name: body.name as string,
      botId: body.botId as string,
      kind: body.kind as string,
      cron: body.cron as string | undefined,
      event: body.event as string | undefined,
      prompt: body.prompt as string,
      enabled: body.enabled as boolean | undefined,
      webhookSecret: body.webhookSecret as string | undefined,
    });
    return reply.code(201).send({ automation: automations.publicAutomation(created.automation), webhookSecret: created.webhookSecret });
  });
  app.patch("/api/automations/:id", async (request) => {
    const body = asRecord(request.body);
    const automation = automations.updateAutomation(paramsOf(request).id!, {
      name: body.name as string | undefined,
      enabled: body.enabled as boolean | undefined,
      prompt: body.prompt as string | undefined,
      cron: body.cron as string | undefined,
    });
    return { automation: automations.publicAutomation(automation) };
  });
  app.delete("/api/automations/:id", async (request) => {
    automations.deleteAutomation(paramsOf(request).id!);
    return { ok: true };
  });
  app.post("/api/automations/:id/run", async (request, reply) => {
    const body = asRecord(request.body);
    const result = await automations.runAutomation(paramsOf(request).id!, {
      payload: typeof body.payload === "string" ? body.payload : undefined,
      summary: typeof body.summary === "string" ? body.summary : undefined,
    });
    return reply.code(202).send({ automation: automations.publicAutomation(result.automation), run: result.run });
  });
  app.get("/api/automations/:id/runs", async (request) => {
    automations.getAutomation(paramsOf(request).id!);
    return { runs: automations.listRuns(paramsOf(request).id!) };
  });

  // Usage --------------------------------------------------------------------
  app.get("/api/usage", async () => ({ items: store.listLatestUsage() }));

  // Settings and integrations ------------------------------------------------
  app.get("/api/settings", async () => ({
    ...integrations.publicSettings(),
    home: config.home,
    idleTimeoutSec: Math.round(config.idleTimeoutMs / 1000),
    version: VERSION,
  }));
  app.put("/api/settings", async (request) => {
    const body = asRecord(request.body);
    return integrations.updateSettings({
      githubToken: typeof body.githubToken === "string" ? body.githubToken : undefined,
      linearToken: typeof body.linearToken === "string" ? body.linearToken : undefined,
    });
  });
  app.get("/api/integrations/status", async () => integrations.publicSettings());
  app.get("/api/integrations/github/issues", async () => integrations.githubIssues());
  app.get("/api/integrations/github/pulls", async () => integrations.githubPulls());
  app.get("/api/integrations/linear/issues", async () => integrations.linearIssues());

  // Machines -----------------------------------------------------------------
  app.get("/api/machines", async () => ({
    current: { name: "local", kind: "local", hostname: os.hostname(), online: true },
    remotes: readMachines(config.machinesFile).machines.map(publicMachine),
  }));
  app.post("/api/machines", async (request, reply) => {
    const body = asRecord(request.body);
    let machine;
    try {
      machine = parseMachineTarget({
        name: String(body.name ?? ""),
        target: String(body.target ?? ""),
        token: typeof body.token === "string" ? body.token : undefined,
      });
    } catch (error) {
      throw new AppError(400, error instanceof Error ? error.message : String(error));
    }
    if (body.remotePort !== undefined) {
      const port = Number(body.remotePort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new AppError(400, "remotePort must be an integer between 1 and 65535");
      machine.remotePort = port;
    }
    upsertMachine(config.machinesFile, machine);
    return reply.code(201).send({ machine: publicMachine(machine) });
  });
  app.delete("/api/machines/:name", async (request) => {
    const removed = removeMachine(config.machinesFile, paramsOf(request).name!);
    if (!removed) throw new NotFoundError("Machine not found");
    return { ok: true };
  });

  // Doctor and cleanup -------------------------------------------------------
  app.get("/api/doctor", async () => doctor.report());
  app.post("/api/doctor/cleanup", async () => doctor.cleanup());

  // Plugins and themes -------------------------------------------------------
  app.get("/api/plugins", async () => readPlugins(config.pluginsDir));
  app.get("/api/themes", async () => {
    const loaded = readPlugins(config.pluginsDir);
    return { themes: loaded.plugins.filter((plugin) => plugin.theme).map((plugin) => plugin.theme!) };
  });

  // Browser preview proxy ----------------------------------------------------
  app.get("/api/browser/preview", async (request) => {
    const target = queryOf(request).url ?? "";
    let targetUrl: URL;
    try {
      targetUrl = new URL(target);
    } catch {
      throw new AppError(400, "url must be a valid URL");
    }
    let currentUrl = targetUrl;
    let response: { status: number; headers: http.IncomingHttpHeaders; body: Buffer } | null = null;
    for (let hop = 0; hop <= 3; hop += 1) {
      const addresses = await resolvePreviewTarget(currentUrl);
      try {
        response = await fetchPreview(currentUrl, addresses);
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(502, "Preview request failed");
      }
      const locationHeader = response.headers.location;
      const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
      if ([301, 302, 303, 307, 308].includes(response.status) && location) {
        if (hop === 3) throw new AppError(400, "Preview URL redirected too many times");
        try {
          currentUrl = new URL(location, currentUrl);
        } catch {
          throw new AppError(502, "Preview URL returned an invalid redirect");
        }
        continue;
      }
      break;
    }
    if (!response) throw new AppError(502, "Preview request failed");
    if (response.status < 200 || response.status >= 300) throw new AppError(502, `Preview URL returned HTTP ${response.status}`);
    const contentType = String(response.headers["content-type"] ?? "");
    if (!contentType.includes("text/html")) throw new AppError(400, "Preview URL must return an HTML page");
    let html = response.body.toString("utf8");
    if (response.body.length > 3_000_000) throw new AppError(413, "Preview page is larger than 3 MB");
    const finalUrl = currentUrl.toString();
    const origin = `${requestProtocol(request, config.trustProxy)}://${request.headers.host ?? "127.0.0.1"}`;
    const base = `<base href="${escapeAttr(finalUrl)}">`;
    // A fresh token per preview load ties design picks to the page Berth injected into.
    const token = randomBytes(16).toString("hex");
    const script = `<script src="${escapeAttr(origin)}/design-mode.js" data-berth-token="${token}"></script>`;
    if (/<head[^>]*>/i.test(html)) html = html.replace(/<head[^>]*>/i, (match) => `${match}\n${base}`);
    else html = `${base}\n${html}`;
    if (/<\/body>/i.test(html)) html = html.replace(/<\/body>/i, `${script}\n</body>`);
    else html = `${html}\n${script}`;
    return { html, url: finalUrl, token };
  });

  // Server-sent events -------------------------------------------------------
  app.get("/api/events", (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (event: unknown): void => {
      // Clients only need the latest refresh signal; drop events for a very slow reader instead of growing memory.
      if (reply.raw.writableLength > 1_000_000) return;
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    send({ type: "hello", version: VERSION, time: new Date().toISOString() });
    const off = bus.on(send);
    const ping = setInterval(() => reply.raw.write(": ping\n\n"), 15_000);
    ping.unref?.();
    sseStreams.add(reply.raw);
    request.raw.on("close", () => {
      sseStreams.delete(reply.raw);
      off();
      clearInterval(ping);
    });
  });

  // WebSocket terminal stream ------------------------------------------------
  app.get("/ws", { websocket: true }, (socket, request) => {
    wsSockets.add(socket as unknown as { close: (code?: number, reason?: string) => void });
    socket.on("close", () => wsSockets.delete(socket as unknown as { close: (code?: number, reason?: string) => void }));
    const url = new URL(request.url, "http://localhost");
    const hostHeader = request.headers.host;
    if (!isTrustedHost(hostHeader, config.allowedHosts)) {
      socket.close(1008, "Host not allowed");
      return;
    }
    const wsOrigin = request.headers.origin;
    if (wsOrigin) {
      const ownOrigin = `${requestProtocol(request, config.trustProxy)}://${hostHeader ?? ""}`;
      if (wsOrigin !== ownOrigin && !allowedOrigins.has(wsOrigin)) {
        socket.close(1008, "Origin not allowed");
        return;
      }
    }
    if (config.token && !bearerMatches(`Bearer ${url.searchParams.get("token") ?? ""}`, config.token)) {
      socket.close(1008, "Unauthorized");
      return;
    }
    const sessionId = url.searchParams.get("sessionId") ?? "";
    const session = store.getSession(sessionId);
    if (!session) {
      socket.close(1008, "Session not found");
      return;
    }
    socket.send(JSON.stringify({ type: "replay", data: workspaces.sessionOutput(sessionId) }));
    socket.send(JSON.stringify({ type: "status", running: workspaces.sessions.isRunning(sessionId) }));
    const offOutput = bus.onType("output", (event) => {
      if (event.sessionId !== sessionId) return;
      if (socket.readyState === 1 && socket.bufferedAmount < 1_000_000) socket.send(JSON.stringify({ type: "output", data: event.chunk }));
    });
    const offSession = bus.onType("session", (event) => {
      const updated = event.session as { id: string; status: string };
      if (updated.id !== sessionId) return;
      if (socket.readyState === 1) socket.send(JSON.stringify({ type: "status", running: updated.status === "running", status: updated.status }));
    });
    socket.on("message", (raw: Buffer | string) => {
      try {
        const message = JSON.parse(raw.toString()) as { type?: string; data?: unknown };
        if (message.type === "input" && typeof message.data === "string") {
          workspaces.sessions.writeInput(sessionId, message.data);
        } else if (message.type === "input" && Array.isArray(message.data)) {
          workspaces.sessions.writeInput(sessionId, message.data.map((value) => String(value)).join(""));
        } else if (message.type === "ping") {
          socket.send(JSON.stringify({ type: "pong" }));
        }
      } catch {
        // Ignore malformed client messages.
      }
    });
    socket.on("close", () => {
      offOutput();
      offSession();
    });
    socket.on("error", () => {
      offOutput();
      offSession();
    });
  });

  // Design mode helper script (public, no secrets, used inside preview frames) -
  app.get("/design-mode.js", async (_request, reply) => {
    const file = path.join(assetsDir, "design-mode.js");
    if (!fs.existsSync(file)) throw new NotFoundError("design-mode.js not found");
    reply.header("Content-Type", "text/javascript; charset=utf-8");
    reply.header("Cache-Control", "public, max-age=300");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    return reply.send(fs.readFileSync(file, "utf8"));
  });

  // Embedded web UI ----------------------------------------------------------
  const serveWeb = async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    let relative = decodeURIComponent((paramsOf(request)["*"] ?? "").replace(/^\/+/, ""));
    if (relative.includes("\0")) throw new NotFoundError("Not found");
    if (relative === "api" || relative.startsWith("api/")) return reply.code(404).send({ error: "Not found" });
    if (relative === "") relative = "index.html";
    const webRoot = path.resolve(config.webDist);
    if (!fs.existsSync(webRoot)) {
      return reply
        .code(200)
        .type("text/plain; charset=utf-8")
        .send("Berth API is running. The web UI is not built. Run `pnpm build`, then restart the server.\n");
    }
    const indexFile = path.join(webRoot, "index.html");
    let target = path.resolve(webRoot, relative);
    if (!isPathInside(webRoot, target)) throw new NotFoundError("Not found");
    if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      if (path.extname(relative) !== "" && relative !== "index.html") throw new NotFoundError("Not found");
      target = indexFile;
    }
    if (!fs.existsSync(target)) throw new NotFoundError("Not found");
    const ext = path.extname(target).toLowerCase();
    if (relative.startsWith("assets/")) reply.header("Cache-Control", "public, max-age=31536000, immutable");
    else reply.header("Cache-Control", "no-cache");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "SAMEORIGIN");
    reply.header("Content-Security-Policy", "frame-ancestors 'self'");
    reply.header("Referrer-Policy", "same-origin");
    reply.type(WEB_MIME[ext] ?? "application/octet-stream");
    return reply.send(fs.createReadStream(target));
  };
  app.get("/", serveWeb);
  app.get("/*", serveWeb);

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith("/api/") || request.url === "/api") return reply.code(404).send({ error: "Not found" });
    return reply.code(404).send({ error: "Not found" });
  });

  app.addHook("onClose", async () => {
    automations.stopScheduler();
    await workspaces.sessions.shutdown();
    store.close();
  });

  await app.ready();
  return api;
}
