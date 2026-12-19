import { describe, expect, it } from "vitest";
import {
  STATE_LABELS,
  clampRatio,
  extensionOf,
  formatBytes,
  formatDateTime,
  formatNumber,
  formatRelative,
  isActiveState,
  isClosedState,
  isImageFile,
  isMarkdownFile,
  isPdfFile,
  isTextFile,
  shortId,
  stateLabel,
  usageDisplay,
} from "../src/lib/format.js";

describe("state labels and predicates", () => {
  it("maps every workspace state to a human label", () => {
    expect(STATE_LABELS).toEqual({
      idle: "Idle",
      working: "Working",
      needs_input: "Needs you",
      review: "Review",
      kept: "Kept",
      dropped: "Dropped",
    });
    for (const [state, label] of Object.entries(STATE_LABELS)) expect(stateLabel(state)).toBe(label);
  });

  it("passes unknown states through unchanged", () => {
    expect(stateLabel("mystery")).toBe("mystery");
    expect(stateLabel("")).toBe("");
  });

  it("classifies active states and excludes idle/closed", () => {
    expect(isActiveState("working")).toBe(true);
    expect(isActiveState("needs_input")).toBe(true);
    expect(isActiveState("review")).toBe(true);
    expect(isActiveState("idle")).toBe(false);
    expect(isActiveState("kept")).toBe(false);
    expect(isActiveState("dropped")).toBe(false);
    expect(isActiveState("unknown")).toBe(false);
  });

  it("classifies closed states and excludes active/idle", () => {
    expect(isClosedState("kept")).toBe(true);
    expect(isClosedState("dropped")).toBe(true);
    for (const state of ["idle", "working", "needs_input", "review", "bogus"]) expect(isClosedState(state)).toBe(false);
  });
});

describe("small formatters", () => {
  it("shortens long ids with an ellipsis and keeps short ones", () => {
    expect(shortId("abc")).toBe("abc");
    expect(shortId("12345678", 8)).toBe("12345678");
    expect(shortId("123456789", 8)).toBe("1234567…");
    expect(shortId("abcdefghijklmnopqrstuvwxyz")).toBe("abcdefghijklmnopq…");
    expect(shortId("abcdefghijklmnopqrstuvwxyz", 2)).toBe("a…");
  });

  it("formats numbers with thousands separators", () => {
    expect(formatNumber(0)).toBe("0");
    expect(formatNumber(1234)).toBe("1,234");
    expect(formatNumber(1234567)).toBe("1,234,567");
  });

  it("formats relative times deterministically for a fixed now", () => {
    const now = Date.parse("2026-01-10T12:00:00.000Z");
    expect(formatRelative(null, now)).toBe("never");
    expect(formatRelative(undefined, now)).toBe("never");
    expect(formatRelative("not-a-date", now)).toBe("unknown");
    expect(formatRelative("2026-01-10T11:59:55.000Z", now)).toBe("just now");
    expect(formatRelative("2026-01-10T12:00:05.000Z", now)).toBe("just now");
    expect(formatRelative("2026-01-10T11:59:30.000Z", now)).toBe("30s ago");
    expect(formatRelative("2026-01-10T11:55:00.000Z", now)).toBe("5m ago");
    expect(formatRelative("2026-01-10T09:00:00.000Z", now)).toBe("3h ago");
    expect(formatRelative("2026-01-08T12:00:00.000Z", now)).toBe("2d ago");
    expect(formatRelative("2025-12-20T12:00:00.000Z", now)).toBe("21d ago");
    const older = formatRelative("2025-10-01T12:00:00.000Z", now);
    expect(older).not.toBe("never");
    expect(older).not.toBe("unknown");
    expect(older.length).toBeGreaterThan(0);
  });

  it("formats date-times and falls back to unknown", () => {
    expect(formatDateTime(null)).toBe("unknown");
    expect(formatDateTime(undefined)).toBe("unknown");
    expect(formatDateTime("garbage")).toBe("unknown");
    const out = formatDateTime("2030-01-01T00:00:00.000Z");
    expect(typeof out).toBe("string");
    expect(out).not.toBe("unknown");
    expect(out.length).toBeGreaterThan(4);
  });

  it("formats byte sizes and guards bad input", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytes(2.5 * 1024 * 1024)).toBe("2.5 MB");
    expect(formatBytes(-1)).toBe("0 B");
    expect(formatBytes(Number.NaN)).toBe("0 B");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("0 B");
  });

  it("clamps split ratios into the safe range", () => {
    expect(clampRatio(0.5)).toBe(0.5);
    expect(clampRatio(0)).toBe(0.2);
    expect(clampRatio(0.19)).toBe(0.2);
    expect(clampRatio(1)).toBe(0.8);
    expect(clampRatio(2.4)).toBe(0.8);
    expect(clampRatio(-3)).toBe(0.2);
    expect(clampRatio(Number.NaN)).toBe(0.5);
    expect(clampRatio(Number.POSITIVE_INFINITY)).toBe(0.5);
  });
});

describe("usage display never invents numbers", () => {
  const fixedReset = "2030-01-01T00:00:00.000Z";

  it("shows used, limit, unit and percent when both numbers are reported", () => {
    const display = usageDisplay({ used: 1200, limit_value: 5000, unit: "tokens", resets_at: null });
    expect(display.text).toBe("1,200 / 5,000 tokens (24%)");
    expect(display.percent).toBe(24);
    expect(display.resets).toBeNull();
    expect(display.unlimited).toBe(false);
  });

  it("shows reported reset time when present", () => {
    const display = usageDisplay({ used: 40, limit_value: 100, unit: "requests", resets_at: fixedReset });
    expect(display.resets).not.toBeNull();
    expect(display.resets).not.toBe("unknown");
    expect(display.percent).toBe(40);
  });

  it("keeps the limit unknown when the agent reported no limit", () => {
    const display = usageDisplay({ used: 12, limit_value: null, unit: "requests", resets_at: null });
    expect(display.text).toBe("12 requests used · limit unknown");
    expect(display.percent).toBeNull();
    expect(display.resets).toBeNull();
    expect(display.text).not.toContain("%");
    expect(display.text).not.toContain("/");
  });

  it("treats zero or negative limits as unknown rather than dividing by zero", () => {
    for (const limit of [0, -5]) {
      const display = usageDisplay({ used: 7, limit_value: limit, unit: "tokens", resets_at: null });
      expect(display.text).toBe("7 tokens used · limit unknown");
      expect(display.percent).toBeNull();
    }
  });

  it("clamps reported percentages to 0..100", () => {
    const over = usageDisplay({ used: 150, limit_value: 100, unit: "requests", resets_at: null });
    expect(over.percent).toBe(100);
    expect(over.text).toBe("150 / 100 requests (100%)");
    const zero = usageDisplay({ used: 0, limit_value: 100, unit: "requests", resets_at: null });
    expect(zero.percent).toBe(0);
    expect(zero.text).toBe("0 / 100 requests (0%)");
  });

  it("does not display a reset time when none was reported", () => {
    const display = usageDisplay({ used: 5, limit_value: 10, unit: "requests", resets_at: null });
    expect(display.resets).toBeNull();
  });
});

describe("file type helpers", () => {
  it("extracts lowercase extensions", () => {
    expect(extensionOf("src/app.TSX")).toBe("tsx");
    expect(extensionOf("README.md")).toBe("md");
    expect(extensionOf("archive.tar.gz")).toBe("gz");
    expect(extensionOf("folder.with.dot/file")).toBe("");
    expect(extensionOf(".gitignore")).toBe("");
    expect(extensionOf("")).toBe("");
  });

  it("detects images, PDFs, Markdown and text files", () => {
    for (const file of ["a.png", "b.JPG", "c.jpeg", "d.gif", "e.webp", "f.svg", "g.ico"]) expect(isImageFile(file)).toBe(true);
    expect(isImageFile("notes.txt")).toBe(false);
    expect(isPdfFile("report.pdf")).toBe(true);
    expect(isPdfFile("report.PDF")).toBe(true);
    expect(isPdfFile("report.pdf.txt")).toBe(false);
    expect(isMarkdownFile("README.md")).toBe(true);
    expect(isMarkdownFile("doc.markdown")).toBe(true);
    expect(isMarkdownFile("doc.txt")).toBe(false);
    for (const file of ["a.txt", "b.md", "c.json", "d.ts", "e.tsx", "f.css", "g.html", "h.yml", "i.yaml", "j.toml", "k.rs", "l.py", "m.go", "n.sh", "o.sql", "p.env", "q.gitignore"]) {
      expect(isTextFile(file)).toBe(true);
    }
    expect(isTextFile("image.png")).toBe(false);
    expect(isTextFile("archive.zip")).toBe(false);
    expect(isTextFile("noext")).toBe(false);
  });
});
