import type { UsageRow, WorkspaceState } from "../types.js";

export const STATE_LABELS: Record<WorkspaceState, string> = {
  idle: "Idle",
  working: "Working",
  needs_input: "Needs you",
  review: "Review",
  kept: "Kept",
  dropped: "Dropped",
};

export function stateLabel(state: string): string {
  return STATE_LABELS[state as WorkspaceState] ?? state;
}

export function isActiveState(state: string): boolean {
  return state === "working" || state === "needs_input" || state === "review";
}

export function isClosedState(state: string): boolean {
  return state === "kept" || state === "dropped";
}

export function shortId(id: string, max = 18): string {
  return id.length > max ? `${id.slice(0, max - 1)}…` : id;
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US").format(value);
}

export function formatRelative(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "never";
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "unknown";
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(time).toLocaleDateString();
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "unknown";
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "unknown";
  return new Date(time).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface UsageDisplay {
  text: string;
  percent: number | null;
  resets: string | null;
  unlimited: boolean;
}

/** Format one parsed usage row without inventing missing values. */
export function usageDisplay(row: Pick<UsageRow, "used" | "limit_value" | "unit" | "resets_at">): UsageDisplay {
  const resets = row.resets_at ? formatDateTime(row.resets_at) : null;
  if (row.limit_value === null || row.limit_value === undefined || row.limit_value <= 0) {
    return {
      text: `${formatNumber(row.used)} ${row.unit} used · limit unknown`,
      percent: null,
      resets,
      unlimited: false,
    };
  }
  const percent = Math.max(0, Math.min(100, Math.round((row.used / row.limit_value) * 100)));
  return {
    text: `${formatNumber(row.used)} / ${formatNumber(row.limit_value)} ${row.unit} (${percent}%)`,
    percent,
    resets,
    unlimited: false,
  };
}

export function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0.2, Math.min(0.8, value));
}

export function extensionOf(filePath: string): string {
  const name = filePath.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function isImageFile(filePath: string): boolean {
  return ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico"].includes(extensionOf(filePath));
}

export function isPdfFile(filePath: string): boolean {
  return extensionOf(filePath) === "pdf";
}

export function isMarkdownFile(filePath: string): boolean {
  return ["md", "markdown"].includes(extensionOf(filePath));
}

export function isTextFile(filePath: string): boolean {
  return [
    "txt", "md", "markdown", "json", "js", "mjs", "cjs", "ts", "tsx", "jsx", "css", "html", "htm", "xml", "yml", "yaml", "toml", "rs", "py", "go", "sh", "c", "h", "cpp", "java", "rb", "php", "sql", "env", "gitignore", "lock",
  ].includes(extensionOf(filePath));
}
