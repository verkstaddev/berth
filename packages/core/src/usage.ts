import type { UsageSnapshot } from "./types.js";
import { stripAnsi } from "./shell.js";

function toNumber(value: string | number): number | null {
  const n = typeof value === "number" ? value : Number(value.replace(/,/g, ""));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function findIsoDate(line: string): string | null {
  const match = line.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/);
  if (!match) return null;
  return isoOrNull(match[0]);
}

/**
 * Parse usage lines that some agents print. No line, no number.
 * Supported forms (case-insensitive, one per line):
 *   [berth:usage] {"metric":"tokens","used":1200,"limit":5000,"unit":"tokens","resetsAt":"2026-01-01T00:00:00Z"}
 *   usage: 1200/5000 tokens (resets at 2026-01-01T00:00:00Z)
 *   rate limit: 40/100 requests
 *   tokens used: 12,345
 *   token usage: total=12345
 * A missing limit stays null. Nothing is estimated.
 */
export function parseUsageLine(rawLine: string, agent = "agent"): UsageSnapshot | null {
  const line = stripAnsi(rawLine).trim();
  if (line === "") return null;

  const marker = line.match(/\[berth:usage\]\s*(\{.*\})\s*$/i);
  if (marker?.[1]) {
    try {
      const data = JSON.parse(marker[1]) as Record<string, unknown>;
      const used = toNumber(data.used as string | number);
      if (used !== null) {
        const limit = data.limit === undefined || data.limit === null ? null : toNumber(data.limit as string | number);
        return {
          agent,
          metric: typeof data.metric === "string" && data.metric ? data.metric : "usage",
          used,
          limit,
          unit: typeof data.unit === "string" && data.unit ? data.unit : "units",
          resetsAt: isoOrNull(data.resetsAt ?? data.resets_at ?? data.reset_at),
          source: "berth:usage",
        };
      }
    } catch {
      return null;
    }
  }

  const usage = line.match(/\busage:\s*([\d,]+)\s*\/\s*([\d,]+)\s*([A-Za-z%]+)/i);
  if (usage?.[1] && usage[2] && usage[3]) {
    const used = toNumber(usage[1]);
    const limit = toNumber(usage[2]);
    if (used !== null && limit !== null) {
      return {
        agent,
        metric: usage[3].toLowerCase(),
        used,
        limit,
        unit: usage[3].toLowerCase(),
        resetsAt: findIsoDate(line),
        source: "usage-line",
      };
    }
  }

  const rate = line.match(/\brate limit:\s*([\d,]+)\s*\/\s*([\d,]+)/i);
  if (rate?.[1] && rate[2]) {
    const used = toNumber(rate[1]);
    const limit = toNumber(rate[2]);
    if (used !== null && limit !== null) {
      return {
        agent,
        metric: "rate limit",
        used,
        limit,
        unit: "requests",
        resetsAt: findIsoDate(line),
        source: "rate-limit-line",
      };
    }
  }

  const tokensUsed = line.match(/\btokens? used:\s*([\d,]+)/i);
  if (tokensUsed?.[1]) {
    const used = toNumber(tokensUsed[1]);
    if (used !== null) {
      return { agent, metric: "tokens", used, limit: null, unit: "tokens", resetsAt: null, source: "tokens-used-line" };
    }
  }

  const tokenUsage = line.match(/\btoken usage:\s*total\s*[=:]\s*([\d,]+)/i);
  if (tokenUsage?.[1]) {
    const used = toNumber(tokenUsage[1]);
    if (used !== null) {
      return { agent, metric: "tokens", used, limit: null, unit: "tokens", resetsAt: null, source: "token-usage-line" };
    }
  }

  return null;
}

/** Find all usage snapshots in a chunk of output. */
export function parseUsage(text: string, agent = "agent"): UsageSnapshot[] {
  const found: UsageSnapshot[] = [];
  for (const line of stripAnsi(text).split(/\r?\n/)) {
    const snapshot = parseUsageLine(line, agent);
    if (snapshot) found.push(snapshot);
  }
  return found;
}
