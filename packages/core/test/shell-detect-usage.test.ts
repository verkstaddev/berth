import { describe, expect, it } from "vitest";
import {
  analyzeOutputChunk,
  buildShellInvocation,
  lastNonEmptyLine,
  parseUsage,
  parseUsageLine,
  shellQuote,
  stripAnsi,
  stripNeedsMarkers,
  substitutePrompt,
  truncate,
} from "@berth/core";

describe("shell helpers", () => {
  it("strips SGR colors and carriage returns", () => {
    expect(stripAnsi("\u001b[31mred\u001b[0m\r\nnext")).toBe("red\nnext");
  });

  it("strips OSC sequences such as terminal titles and hyperlinks", () => {
    expect(stripAnsi("\u001b]0;title\u0007hello")).toBe("hello");
    expect(stripAnsi("\u001b]8;;https://example.com\u001b\\link\u001b]8;;\u001b\\")).toBe("link");
  });

  it("keeps plain text unchanged", () => {
    expect(stripAnsi("plain text\nline two")).toBe("plain text\nline two");
  });

  it("removes needs markers but keeps surrounding text", () => {
    expect(stripNeedsMarkers("Hello [berth:needs-input] world")).toBe("Hello  world");
    expect(stripNeedsMarkers("[berth:question] Which branch?\n")).toBe("Which branch?");
    expect(stripNeedsMarkers("Done.\n[berth:needs-input]   \nMore.")).toBe("Done.\n\nMore.");
  });

  it("removes upper-case markers too", () => {
    expect(stripNeedsMarkers("A [BERTH:QUESTION] B")).toBe("A  B");
  });

  it("finds the last non-empty line after ANSI stripping", () => {
    expect(lastNonEmptyLine("\u001b[32mfirst\u001b[0m\n\n  second  \n\n")).toBe("second");
    expect(lastNonEmptyLine("   \n\t\n")).toBe("");
  });

  it("truncates with an ellipsis and respects tiny limits", () => {
    expect(truncate("hello world", 5)).toBe("hell…");
    expect(truncate("hello", 10)).toBe("hello");
    expect(truncate("hello", 1)).toBe("…");
    expect(truncate("hello", 0)).toBe("");
    expect(truncate("hello", -3)).toBe("");
  });

  it("substitutes {prompt} for a quoted POSIX variable on Unix", () => {
    expect(substitutePrompt("claude -p {prompt} --flag", "linux")).toBe('claude -p "${BERTH_PROMPT}" --flag');
    expect(substitutePrompt("run {prompt} and {prompt}", "darwin")).toBe('run "${BERTH_PROMPT}" and "${BERTH_PROMPT}"');
  });

  it("substitutes {prompt} for a PowerShell environment variable on Windows", () => {
    expect(substitutePrompt("codex exec {prompt}", "win32")).toBe("codex exec $env:BERTH_PROMPT");
  });

  it("throws when the template has no {prompt} placeholder", () => {
    expect(() => substitutePrompt("claude --print")).toThrow(/placeholder/);
    expect(() => substitutePrompt("claude --print", "win32")).toThrow(/placeholder/);
  });

  it("builds a POSIX shell invocation", () => {
    expect(buildShellInvocation("agent {prompt}", "linux")).toEqual({ file: "/bin/sh", args: ["-c", 'agent "${BERTH_PROMPT}"'] });
  });

  it("builds a PowerShell invocation on Windows", () => {
    expect(buildShellInvocation("agent {prompt}", "win32")).toEqual({
      file: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", "agent $env:BERTH_PROMPT"],
    });
  });

  it("quotes single quotes for safe display", () => {
    expect(shellQuote("plain")).toBe("'plain'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("a b; rm -rf /")).toBe("'a b; rm -rf /'");
  });
});

describe("needs-input detection", () => {
  it("detects the needs-input marker and uses the rest of the line as reason", () => {
    const result = analyzeOutputChunk("progress\n[berth:needs-input] I need the API key before I can continue.\n");
    expect(result).toEqual({ needsInput: true, kind: "marker", reason: "I need the API key before I can continue." });
  });

  it("detects the question marker with punctuation stripped", () => {
    const result = analyzeOutputChunk("[berth:question]: Which branch should I use?");
    expect(result.needsInput).toBe(true);
    expect(result.kind).toBe("marker");
    expect(result.reason).toBe("Which branch should I use?");
  });

  it("uses a default reason when the marker has no text", () => {
    expect(analyzeOutputChunk("[berth:needs-input]")).toEqual({
      needsInput: true,
      kind: "marker",
      reason: "Agent asked for your input.",
    });
  });

  it("finds markers across chunks only when the marker text is present", () => {
    expect(analyzeOutputChunk("normal output\nall done").needsInput).toBe(false);
  });

  it("detects a question heuristic on the last non-empty line", () => {
    const result = analyzeOutputChunk("Working...\nShould I use the staging or production config?\n");
    expect(result).toEqual({
      needsInput: true,
      kind: "question",
      reason: "Should I use the staging or production config?",
    });
  });

  it("ignores a question that is followed by normal output", () => {
    expect(analyzeOutputChunk("Should I use staging or production config?\nDone.").needsInput).toBe(false);
  });

  it("requires at least three words for the question heuristic", () => {
    expect(analyzeOutputChunk("Continue?").needsInput).toBe(false);
    expect(analyzeOutputChunk("Should continue?").needsInput).toBe(false);
    expect(analyzeOutputChunk("Should I continue?").needsInput).toBe(true);
  });

  it("ignores double question marks", () => {
    expect(analyzeOutputChunk("Are you absolutely sure about this??").needsInput).toBe(false);
  });

  it("ignores URL and code-like lines ending in a question mark", () => {
    expect(analyzeOutputChunk("https://example.com/what?").needsInput).toBe(false);
    expect(analyzeOutputChunk("const ready = isReady() ? maybe value?").needsInput).toBe(false);
  });

  it("detects a question wrapped in ANSI color codes", () => {
    expect(analyzeOutputChunk("\u001b[33mDo you want me to deploy this now?\u001b[0m").needsInput).toBe(true);
  });

  it("returns not needed for empty chunks", () => {
    expect(analyzeOutputChunk("")).toEqual({ needsInput: false });
  });
});

describe("usage parser", () => {
  it("parses the structured berth usage marker", () => {
    const snapshot = parseUsageLine(
      '[berth:usage] {"metric":"tokens","used":1200,"limit":5000,"unit":"tokens","resetsAt":"2030-01-01T00:00:00Z"}',
      "fake",
    );
    expect(snapshot).toEqual({
      agent: "fake",
      metric: "tokens",
      used: 1200,
      limit: 5000,
      unit: "tokens",
      resetsAt: "2030-01-01T00:00:00.000Z",
      source: "berth:usage",
    });
  });

  it("accepts snake_case reset fields and missing limit in the marker", () => {
    expect(parseUsageLine('[berth:usage] {"used": 12, "resets_at": "2026-05-01T10:00:00+02:00"}')).toEqual({
      agent: "agent",
      metric: "usage",
      used: 12,
      limit: null,
      unit: "units",
      resetsAt: "2026-05-01T08:00:00.000Z",
      source: "berth:usage",
    });
  });

  it("rejects malformed marker JSON", () => {
    expect(parseUsageLine("[berth:usage] {not json}")).toBeNull();
  });

  it("rejects a marker with a negative or missing used value", () => {
    expect(parseUsageLine('[berth:usage] {"used": -5}')).toBeNull();
    expect(parseUsageLine('[berth:usage] {"limit": 10}')).toBeNull();
  });

  it("parses a usage line with a limit and reset time", () => {
    const snapshot = parseUsageLine("usage: 1200/5000 tokens (resets at 2030-01-01T00:00:00Z)", "claude");
    expect(snapshot).toEqual({
      agent: "claude",
      metric: "tokens",
      used: 1200,
      limit: 5000,
      unit: "tokens",
      resetsAt: "2030-01-01T00:00:00.000Z",
      source: "usage-line",
    });
  });

  it("parses comma separated numbers and leaves reset unknown when absent", () => {
    const snapshot = parseUsageLine("USAGE: 1,200 / 5,000 requests");
    expect(snapshot?.used).toBe(1200);
    expect(snapshot?.limit).toBe(5000);
    expect(snapshot?.resetsAt).toBeNull();
    expect(snapshot?.source).toBe("usage-line");
  });

  it("parses a rate limit line", () => {
    expect(parseUsageLine("Rate limit: 40/100 requests (resets 2026-06-01T12:00:00Z)")).toEqual({
      agent: "agent",
      metric: "rate limit",
      used: 40,
      limit: 100,
      unit: "requests",
      resetsAt: "2026-06-01T12:00:00.000Z",
      source: "rate-limit-line",
    });
  });

  it("parses a tokens used line without inventing a limit", () => {
    expect(parseUsageLine("tokens used: 12,345")).toEqual({
      agent: "agent",
      metric: "tokens",
      used: 12345,
      limit: null,
      unit: "tokens",
      resetsAt: null,
      source: "tokens-used-line",
    });
  });

  it("parses a token usage line with total", () => {
    expect(parseUsageLine("token usage: total=12345")).toMatchObject({ metric: "tokens", used: 12345, limit: null, source: "token-usage-line" });
    expect(parseUsageLine("token usage: total: 99")).toMatchObject({ used: 99, source: "token-usage-line" });
  });

  it("parses usage lines wrapped in ANSI escapes", () => {
    expect(parseUsageLine("\u001b[36musage: 5/10 credits\u001b[0m")?.used).toBe(5);
  });

  it("returns null for output without supported usage numbers", () => {
    expect(parseUsageLine("all good here")).toBeNull();
    expect(parseUsageLine("usage: 42")).toBeNull();
    expect(parseUsageLine("there are 3 cats")).toBeNull();
    expect(parseUsageLine("")).toBeNull();
  });

  it("uses 'agent' as the default agent label", () => {
    expect(parseUsageLine("tokens used: 5")?.agent).toBe("agent");
  });

  it("finds several snapshots in one chunk and ignores other lines", () => {
    const snapshots = parseUsage([
      "starting",
      "[berth:usage] {\"metric\":\"tokens\",\"used\":1200,\"limit\":5000}",
      "some noise",
      "usage: 42/100 requests",
      "tokens used: 7",
    ].join("\n"), "fake");
    expect(snapshots.map((entry) => entry.source)).toEqual(["berth:usage", "usage-line", "tokens-used-line"]);
  });

  it("returns no snapshots for text with nothing reported", () => {
    expect(parseUsage("hello\nworld")).toEqual([]);
  });
});
