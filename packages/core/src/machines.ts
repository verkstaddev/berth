import fs from "node:fs";
import path from "node:path";

export interface MachineConfig {
  name: string;
  kind: "url" | "ssh";
  target: string;
  port?: number;
  remotePort?: number;
  token?: string;
  addedAt?: string;
}

export interface MachineFile {
  machines: MachineConfig[];
}

const NAME = /^[a-z0-9][a-z0-9-]{1,23}$/;

export class MachineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MachineError";
  }
}

/** Parse a URL or ssh:// target into a stored machine entry. */
export function parseMachineTarget(input: { name: string; target: string; token?: string }): MachineConfig {
  const name = input.name.trim().toLowerCase();
  if (!NAME.test(name)) throw new MachineError("Machine name must be 2-24 lowercase letters, digits or hyphens");
  if (name === "local") throw new MachineError("'local' is reserved for this server");
  const target = input.target.trim();
  if (target === "") throw new MachineError("Machine target is required");
  const token = input.token?.trim() || undefined;
  if (/^https?:\/\//i.test(target)) {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      throw new MachineError("Remote URL is not valid");
    }
    const clean = url.origin + url.pathname.replace(/\/+$/, "");
    return { name, kind: "url", target: clean, token, addedAt: new Date().toISOString() };
  }
  if (/^ssh:\/\//i.test(target)) {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      throw new MachineError("SSH target is not valid");
    }
    if (!url.hostname) throw new MachineError("SSH target needs a host");
    const rawUser = url.username ? decodeURIComponent(url.username) : "";
    if (rawUser && (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rawUser) || rawUser.startsWith("-"))) {
      throw new MachineError("SSH username contains unsupported characters");
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(url.hostname) || url.hostname.includes("..")) {
      throw new MachineError("SSH host contains unsupported characters");
    }
    const user = rawUser ? `${rawUser}@` : "";
    const port = url.port ? Number(url.port) : undefined;
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new MachineError("SSH port is not valid");
    return { name, kind: "ssh", target: `${user}${url.hostname}`, port, token, addedAt: new Date().toISOString() };
  }
  // Bare `user@host` is treated as SSH for convenience.
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*$/.test(target)) {
    return { name, kind: "ssh", target, token, addedAt: new Date().toISOString() };
  }
  throw new MachineError("Target must be an http(s) URL or ssh://user@host[:port]");
}

export function readMachines(filePath: string): MachineFile {
  if (!fs.existsSync(filePath)) return { machines: [] };
  try {
    const data = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (typeof data !== "object" || data === null || !Array.isArray((data as MachineFile).machines)) return { machines: [] };
    const machines = (data as MachineFile).machines.filter(
      (entry): entry is MachineConfig =>
        typeof entry === "object" &&
        entry !== null &&
        typeof entry.name === "string" &&
        (entry.kind === "url" || entry.kind === "ssh") &&
        typeof entry.target === "string",
    );
    return { machines };
  } catch {
    return { machines: [] };
  }
}

function writeMachines(filePath: string, data: MachineFile): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // chmod is not meaningful on every filesystem.
  }
}

export function upsertMachine(filePath: string, machine: MachineConfig): MachineFile {
  const data = readMachines(filePath);
  const index = data.machines.findIndex((entry) => entry.name === machine.name);
  if (index >= 0) data.machines[index] = { ...machine, token: machine.token ?? data.machines[index]?.token };
  else data.machines.push(machine);
  writeMachines(filePath, data);
  return data;
}

export function removeMachine(filePath: string, name: string): boolean {
  const data = readMachines(filePath);
  const next = data.machines.filter((entry) => entry.name !== name);
  if (next.length === data.machines.length) return false;
  writeMachines(filePath, { machines: next });
  return true;
}

export function publicMachine(machine: MachineConfig): Omit<MachineConfig, "token"> & { configured: boolean } {
  const { token, ...rest } = machine;
  return { ...rest, configured: Boolean(token) };
}
