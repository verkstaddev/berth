import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PathSafetyError,
  assertPathInside,
  bearerMatches,
  canonicalPath,
  cronMatches,
  hmacHex,
  isLoopbackHost,
  isPathInside,
  isValidCron,
  minuteKey,
  nextCronRun,
  parseCron,
  verifyGenericSignature,
  verifyGitHubSignature,
  verifyLinearSignature,
  verifySlackSignature,
} from "@berth/core";

const tmpDirs: string[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "berth-core-cron-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("cron expressions", () => {
  it("accepts common five-field expressions", () => {
    for (const expr of ["* * * * *", "0 9 * * 1-5", "*/15 8-18 * * 1,2,3", "0 0 1 1 *", "30 6 * * 7", "5 4 * * 0"]) {
      expect(isValidCron(expr), expr).toBe(true);
    }
  });

  it("rejects expressions with the wrong number of fields", () => {
    expect(isValidCron("0 9 * *")).toBe(false);
    expect(isValidCron("0 9 * * 1-5 2026")).toBe(false);
    expect(isValidCron("")).toBe(false);
  });

  it("rejects out-of-range values", () => {
    for (const expr of ["60 * * * *", "* 24 * * *", "* * 0 * *", "* * 32 * *", "* * * 13 *", "* * * * 8", "* * * 0 *"]) {
      expect(isValidCron(expr), expr).toBe(false);
    }
  });

  it("rejects invalid ranges, steps and tokens", () => {
    for (const expr of ["5-1 * * * *", "*/0 * * * *", "1/2/3 * * * *", "abc * * * *", "1,,2 * * * *", "1- * * * *", "-2 * * * *", "*/x * * * *"]) {
      expect(isValidCron(expr), expr).toBe(false);
    }
  });

  it("parseCron throws CronError for bad input", () => {
    expect(() => parseCron("nope")).toThrow(/five fields/);
  });

  it("matches weekday mornings at 9:00", () => {
    const monday = new Date(2026, 0, 5, 9, 0, 0);
    expect(cronMatches("0 9 * * 1-5", monday)).toBe(true);
    expect(cronMatches("0 9 * * 1-5", new Date(2026, 0, 5, 9, 1, 0))).toBe(false);
    expect(cronMatches("0 9 * * 1-5", new Date(2026, 0, 5, 8, 0, 0))).toBe(false);
    const saturday = new Date(2026, 0, 10, 9, 0, 0);
    expect(cronMatches("0 9 * * 1-5", saturday)).toBe(false);
  });

  it("treats day-of-week 7 as Sunday", () => {
    const sunday = new Date(2026, 0, 4, 8, 30, 0);
    expect(cronMatches("30 8 * * 7", sunday)).toBe(true);
    expect(cronMatches("30 8 * * 0", sunday)).toBe(true);
    expect(cronMatches("30 8 * * 1-5", sunday)).toBe(false);
  });

  it("supports steps and lists", () => {
    expect(cronMatches("*/15 * * * *", new Date(2026, 0, 5, 10, 45))).toBe(true);
    expect(cronMatches("*/15 * * * *", new Date(2026, 0, 5, 10, 46))).toBe(false);
    expect(cronMatches("0 8,12,18 * * *", new Date(2026, 0, 5, 12, 0))).toBe(true);
    expect(cronMatches("0 8,12,18 * * *", new Date(2026, 0, 5, 13, 0))).toBe(false);
  });

  it("uses OR when both day-of-month and day-of-week are restricted", () => {
    const expr = "0 0 13 * 5";
    const fridayNot13 = new Date(2026, 0, 2, 0, 0); // Friday Jan 2 2026
    const tuesday13 = new Date(2026, 0, 13, 0, 0);
    const ordinary = new Date(2026, 0, 7, 0, 0);
    expect(fridayNot13.getDay()).toBe(5);
    expect(tuesday13.getDay()).toBe(2);
    expect(cronMatches(expr, fridayNot13)).toBe(true);
    expect(cronMatches(expr, tuesday13)).toBe(true);
    expect(cronMatches(expr, ordinary)).toBe(false);
  });

  it("restricts the month when set", () => {
    expect(cronMatches("0 0 1 3 *", new Date(2026, 2, 1, 0, 0))).toBe(true);
    expect(cronMatches("0 0 1 3 *", new Date(2026, 3, 1, 0, 0))).toBe(false);
  });

  it("finds the next weekday 9:00 strictly after the given time", () => {
    const before = nextCronRun("0 9 * * 1-5", new Date(2026, 0, 5, 8, 59, 30));
    expect(before).toEqual(new Date(2026, 0, 5, 9, 0, 0, 0));
    const at = nextCronRun("0 9 * * 1-5", new Date(2026, 0, 5, 9, 0, 0));
    expect(at).toEqual(new Date(2026, 0, 6, 9, 0, 0, 0));
  });

  it("skips the weekend when finding the next weekday run", () => {
    const fridayAtNine = new Date(2026, 0, 9, 9, 0, 0);
    expect(nextCronRun("0 9 * * 1-5", fridayAtNine)).toEqual(new Date(2026, 0, 12, 9, 0, 0, 0));
  });

  it("returns null when no run falls in the next 366 days", () => {
    expect(nextCronRun("0 0 31 4 *", new Date(2026, 0, 1))).toBeNull();
    expect(nextCronRun("0 0 29 2 *", new Date(2027, 0, 1))).toBeNull();
    expect(nextCronRun("0 0 29 2 *", new Date(2027, 5, 1))).toEqual(new Date(2028, 1, 29, 0, 0));
  });

  it("formats a local minute key with zero padding", () => {
    expect(minuteKey(new Date(2026, 2, 7, 9, 5, 59))).toBe("2026-03-07T09:05");
  });
});

describe("signature verification", () => {
  it("computes the standard HMAC-SHA256 hex vector", () => {
    expect(hmacHex("key", "The quick brown fox jumps over the lazy dog")).toBe("f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  });

  it("verifies GitHub sha256 signatures over raw bodies", () => {
    const secret = "gh-secret";
    const body = Buffer.from('{"action":"opened"}');
    const header = `sha256=${hmacHex(secret, body)}`;
    expect(verifyGitHubSignature(secret, body, header)).toBe(true);
    expect(verifyGitHubSignature(secret, body.toString(), header)).toBe(true);
    expect(verifyGitHubSignature(secret, body, header.toUpperCase().replace("SHA256=", "sha256="))).toBe(true);
  });

  it("rejects bad GitHub signatures, missing prefixes and empty secrets", () => {
    const body = "hello";
    const good = hmacHex("s", body);
    expect(verifyGitHubSignature("s", body, `sha256=${"0".repeat(64)}`)).toBe(false);
    expect(verifyGitHubSignature("s", body, good)).toBe(false);
    expect(verifyGitHubSignature("s", body, undefined)).toBe(false);
    expect(verifyGitHubSignature("", body, `sha256=${hmacHex("", body)}`)).toBe(false);
    expect(verifyGitHubSignature("s", "other", `sha256=${good}`)).toBe(false);
  });

  it("verifies Linear and generic signatures with optional sha256 prefix", () => {
    const secret = "lin-secret";
    const body = '{"type":"Issue"}';
    const hex = hmacHex(secret, body);
    expect(verifyLinearSignature(secret, body, hex)).toBe(true);
    expect(verifyLinearSignature(secret, body, `sha256=${hex}`)).toBe(true);
    expect(verifyLinearSignature(secret, body, "deadbeef")).toBe(false);
    expect(verifyLinearSignature(secret, body, undefined)).toBe(false);
    expect(verifyGenericSignature(secret, body, hex)).toBe(true);
    expect(verifyGenericSignature(secret, body, `sha256=${hex}`)).toBe(true);
    expect(verifyGenericSignature("", body, hex)).toBe(false);
    expect(verifyGenericSignature(secret, Buffer.from(body), hex.toUpperCase())).toBe(true);
  });

  it("verifies Slack v0 signatures with a timestamp window", () => {
    const secret = "slack-secret";
    const rawBody = Buffer.from("command=%2Fberth&text=hello");
    const timestamp = "1700000000";
    const signature = `v0=${crypto.createHmac("sha256", secret).update(`v0:${timestamp}:${rawBody.toString("utf8")}`).digest("hex")}`;
    expect(verifySlackSignature({ secret, rawBody, timestamp, signature, nowSeconds: 1700000100 })).toBe(true);
  });

  it("rejects Slack signatures outside the tolerance or with a bad shape", () => {
    const secret = "slack-secret";
    const rawBody = "hello";
    const timestamp = "1700000000";
    const signature = `v0=${hmacHex(secret, `v0:${timestamp}:${rawBody}`)}`;
    expect(verifySlackSignature({ secret, rawBody, timestamp, signature, nowSeconds: 1700000301 })).toBe(false);
    expect(verifySlackSignature({ secret, rawBody, timestamp, signature, nowSeconds: 1700000000 - 301 })).toBe(false);
    expect(verifySlackSignature({ secret, rawBody, timestamp, signature, nowSeconds: 1700000300 })).toBe(true);
    expect(verifySlackSignature({ secret, rawBody, timestamp, signature: `v1=${hmacHex(secret, `v0:${timestamp}:${rawBody}`)}`, nowSeconds: 1700000000 })).toBe(false);
    expect(verifySlackSignature({ secret, rawBody, timestamp: "abc", signature, nowSeconds: 1700000000 })).toBe(false);
    expect(verifySlackSignature({ secret: "", rawBody, timestamp, signature, nowSeconds: 1700000000 })).toBe(false);
    expect(verifySlackSignature({ secret, rawBody, timestamp, signature: undefined, nowSeconds: 1700000000 })).toBe(false);
    expect(verifySlackSignature({ secret, rawBody, timestamp: undefined, signature, nowSeconds: 1700000000 })).toBe(false);
  });
});

describe("host, path and bearer guards", () => {
  it("recognises loopback hosts only", () => {
    for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "127.1.2.3", "::1", "[::1]", "0:0:0:0:0:0:0:1"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of ["0.0.0.0", "192.168.1.5", "localhost.example.com", "127.0.0.1.evil", "10.0.0.1", ""]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });

  it("canonicalises existing paths and missing children", () => {
    const dir = tmpDir();
    const file = path.join(dir, "file.txt");
    fs.writeFileSync(file, "x");
    expect(canonicalPath(file)).toBe(fs.realpathSync(file));
    expect(canonicalPath(path.join(dir, "missing", "child.txt"))).toBe(path.join(fs.realpathSync(dir), "missing", "child.txt"));
  });

  it("checks path containment without prefix confusion", () => {
    expect(isPathInside("/a/root", "/a/root")).toBe(true);
    expect(isPathInside("/a/root", "/a/root/file.txt")).toBe(true);
    expect(isPathInside("/a/root", "/a/root2/file.txt")).toBe(false);
    expect(isPathInside("/a/root", "/a/other")).toBe(false);
    expect(isPathInside("/a/root", "/a/root/../other")).toBe(false);
  });

  it("assertPathInside returns the canonical target inside root", () => {
    const dir = tmpDir();
    const inner = path.join(dir, "inner");
    fs.mkdirSync(inner);
    expect(assertPathInside(dir, inner)).toBe(fs.realpathSync(inner));
  });

  it("assertPathInside rejects parent traversal and symlink escapes", () => {
    const dir = tmpDir();
    const root = path.join(dir, "root");
    const outside = path.join(dir, "outside");
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
    expect(() => assertPathInside(root, path.join(root, "..", "outside", "secret.txt"))).toThrow(PathSafetyError);
    fs.symlinkSync(outside, path.join(root, "link"));
    expect(() => assertPathInside(root, path.join(root, "link", "secret.txt"))).toThrow(PathSafetyError);
  });

  it("checks bearer tokens in constant time", () => {
    expect(bearerMatches(undefined, "")).toBe(true);
    expect(bearerMatches("anything", "")).toBe(true);
    expect(bearerMatches("Bearer secret", "secret")).toBe(true);
    expect(bearerMatches("Bearer wrong", "secret")).toBe(false);
    expect(bearerMatches("bearer secret", "secret")).toBe(false);
    expect(bearerMatches("secret", "secret")).toBe(false);
    expect(bearerMatches(undefined, "secret")).toBe(false);
    expect(bearerMatches("Bearer secret ", "secret")).toBe(false);
  });
});
