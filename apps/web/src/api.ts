export interface Connection {
  baseUrl: string;
  token: string;
  label: string;
  remote: boolean;
}

const REMOTE_KEY = "berth.remote";
const LOCAL_TOKEN_KEY = "berth.localToken";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function storageGet(key: string): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage can be disabled; the app still works for this tab.
  }
}

export function loadConnection(): Connection {
  try {
    const raw = storageGet(REMOTE_KEY);
    if (raw) {
      const data = JSON.parse(raw) as { name?: string; url?: string; token?: string };
      if (data.url) {
        return {
          baseUrl: data.url.replace(/\/+$/, ""),
          token: data.token ?? "",
          label: data.name?.trim() || data.url,
          remote: true,
        };
      }
    }
  } catch {
    // Fall through to local.
  }
  return { baseUrl: "", token: storageGet(LOCAL_TOKEN_KEY) ?? "", label: "local", remote: false };
}

export function saveRemoteConnection(connection: { url: string; token: string; name: string } | null): void {
  storageSet(REMOTE_KEY, connection ? JSON.stringify(connection) : null);
}

export function saveLocalToken(token: string): void {
  storageSet(LOCAL_TOKEN_KEY, token || null);
}

let active: Connection = loadConnection();

export function configureApi(connection: Connection): void {
  active = connection;
}

export function getConnection(): Connection {
  return active;
}

export function apiBase(): string {
  return active.baseUrl;
}

export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return active.token ? { ...extra, Authorization: `Bearer ${active.token}` } : extra;
}

export function apiUrl(pathname: string): string {
  if (/^https?:\/\//i.test(pathname)) return pathname;
  return `${active.baseUrl}${pathname}`;
}

export async function api<T = any>(pathname: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const headers: Record<string, string> = authHeaders();
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(apiUrl(pathname), {
      method: options.method ?? "GET",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(0, `Cannot reach Berth at ${active.baseUrl || "this server"}.`);
  }
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const record = (data ?? {}) as { error?: string; details?: unknown };
    throw new ApiError(response.status, record.error ?? `Request failed with HTTP ${response.status}`);
  }
  return data as T;
}

export function wsUrl(sessionId: string): string {
  const origin = active.baseUrl ? new URL(active.baseUrl) : new URL(window.location.origin);
  const protocol = origin.protocol === "https:" ? "wss:" : "ws:";
  const url = new URL(`${protocol}//${origin.host}/ws`);
  url.searchParams.set("sessionId", sessionId);
  if (active.token) url.searchParams.set("token", active.token);
  return url.toString();
}

/** Fetch a protected file as a blob URL for <img>, <iframe> or download links. */
export async function fetchBlobUrl(pathname: string): Promise<{ url: string; type: string; text: string | null }> {
  const response = await fetch(apiUrl(pathname), { headers: authHeaders() });
  if (!response.ok) throw new ApiError(response.status, `File request failed with HTTP ${response.status}`);
  const blob = await response.blob();
  const type = blob.type || "application/octet-stream";
  const needsText = type.startsWith("text/") || type.includes("json") || type.includes("xml") || type.includes("svg");
  return { url: URL.createObjectURL(blob), type, text: needsText ? await blob.text() : null };
}

export function base64FromFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the dropped file"));
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.includes(",") ? result.slice(result.indexOf(",") + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}
