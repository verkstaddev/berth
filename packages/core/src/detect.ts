import { lastNonEmptyLine, stripAnsi } from "./shell.js";

export interface NeedsAnalysis {
  needsInput: boolean;
  kind?: "marker" | "question";
  reason?: string;
}

const MARKER = /\[berth:(needs-input|question)\]/i;

function wordCount(line: string): number {
  const words = line.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g);
  return words ? words.length : 0;
}

function looksLikeCodeOrUrl(line: string): boolean {
  if (/^https?:\/\//i.test(line)) return true;
  if (/^(diff --git|\+\+\+|---|@@|commit |import |export |const |let |var |function |class )/.test(line)) return true;
  return false;
}

/**
 * Check one chunk of agent output for a human-attention signal.
 *
 * Rules, in order:
 *  1. A line contains [berth:needs-input] or [berth:question].
 *  2. The last non-empty line ends with "?" and has at least three words,
 *     unless it looks like a URL or source line.
 */
export function analyzeOutputChunk(chunk: string): NeedsAnalysis {
  const clean = stripAnsi(chunk);
  const lines = clean.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const match = MARKER.exec(line);
    if (match) {
      const rest = line.replace(MARKER, "").replace(/^[\s:–-]+/, "").trim();
      return {
        needsInput: true,
        kind: "marker",
        reason: rest.length > 0 ? rest.slice(0, 240) : "Agent asked for your input.",
      };
    }
  }
  const last = lastNonEmptyLine(clean);
  if (
    last.endsWith("?") &&
    !last.endsWith("??") &&
    last.length >= 8 &&
    last.length <= 400 &&
    wordCount(last) >= 3 &&
    !looksLikeCodeOrUrl(last)
  ) {
    return { needsInput: true, kind: "question", reason: last.slice(0, 240) };
  }
  return { needsInput: false };
}
