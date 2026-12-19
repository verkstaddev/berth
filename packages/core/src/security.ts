import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export class PathSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSafetyError";
  }
}

export function hmacHex(secret: string, payload: string | Buffer): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/** GitHub style: `sha256=<hex>` with a raw request body. */
export function verifyGitHubSignature(secret: string, rawBody: string | Buffer, header: string | undefined): boolean {
  if (!secret || !header || !header.startsWith("sha256=")) return false;
  return safeEqual(header.slice("sha256=".length).toLowerCase(), hmacHex(secret, rawBody));
}

/** Linear style: hex HMAC-SHA256 in `Linear-Signature` (a `sha256=` prefix is also accepted). */
export function verifyLinearSignature(secret: string, rawBody: string | Buffer, header: string | undefined): boolean {
  if (!secret || !header) return false;
  const provided = header.startsWith("sha256=") ? header.slice("sha256=".length) : header;
  return safeEqual(provided.toLowerCase(), hmacHex(secret, rawBody));
}

/** Generic style: `sha256=<hex>` or bare hex in `X-Berth-Signature`. */
export function verifyGenericSignature(secret: string, rawBody: string | Buffer, header: string | undefined): boolean {
  if (!secret || !header) return false;
  const provided = header.startsWith("sha256=") ? header.slice("sha256=".length) : header;
  return safeEqual(provided.toLowerCase(), hmacHex(secret, rawBody));
}

export interface SlackVerifyInput {
  secret: string;
  rawBody: string | Buffer;
  timestamp: string | undefined;
  signature: string | undefined;
  nowSeconds?: number;
  toleranceSeconds?: number;
}

/** Slack v0 signing: HMAC-SHA256 over `v0:<timestamp>:<raw body>`, five minute window. */
export function verifySlackSignature(input: SlackVerifyInput): boolean {
  const { secret, rawBody, timestamp, signature } = input;
  if (!secret || !timestamp || !signature) return false;
  if (!/^\d+$/.test(timestamp)) return false;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > (input.toleranceSeconds ?? 300)) return false;
  if (!signature.startsWith("v0=")) return false;
  const base = `v0:${timestamp}:${Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody}`;
  return safeEqual(signature.slice(3).toLowerCase(), hmacHex(secret, base));
}

/** True for loopback hosts. Used before binding the server. */
export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return value === "localhost" || value === "::1" || value === "0:0:0:0:0:0:0:1" || /^127(?:\.\d{1,3}){3}$/.test(value);
}

/** Resolve a path to its real location, following symlinks in existing ancestors. */
export function canonicalPath(target: string): string {
  const absolute = path.resolve(target);
  if (fs.existsSync(absolute)) return fs.realpathSync(absolute);
  const tail: string[] = [];
  let cursor = absolute;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  const base = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return path.join(base, ...tail);
}

export function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/** Throw unless the canonical target is inside the canonical root. */
export function assertPathInside(root: string, target: string, label = "path"): string {
  const realRoot = canonicalPath(root);
  const realTarget = canonicalPath(target);
  if (!isPathInside(realRoot, realTarget)) {
    throw new PathSafetyError(`${label} resolves outside ${realRoot}`);
  }
  return realTarget;
}

/** Constant-time check for bearer tokens (including an empty configured token). */
export function bearerMatches(header: string | undefined, expected: string): boolean {
  if (!expected) return true;
  if (!header?.startsWith("Bearer ")) return false;
  return safeEqual(header.slice("Bearer ".length), expected);
}
