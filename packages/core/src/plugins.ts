import fs from "node:fs";
import path from "node:path";
import type { PluginManifest, PluginTheme } from "./types.js";

export class PluginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginError";
  }
}

const SAFE_ID = /^[a-z0-9][a-z0-9-]{1,47}$/;
const SAFE_KEY = /^[a-z][a-z0-9-]{0,40}$/;
const SAFE_COLOR = /^(#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.,%\s]+\s*\)|hsla?\(\s*[\d.,%\s]+(?:deg)?\s*\)|[a-zA-Z]{3,20})$/;

export function validateTheme(input: unknown, fallbackId: string): PluginTheme {
  if (typeof input !== "object" || input === null) throw new PluginError("theme must be an object");
  const raw = input as Record<string, unknown>;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : fallbackId;
  if (!SAFE_ID.test(id)) throw new PluginError(`Invalid theme id: ${String(raw.id)}`);
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 60) : id;
  if (typeof raw.colors !== "object" || raw.colors === null || Array.isArray(raw.colors)) {
    throw new PluginError("theme.colors must be an object");
  }
  const colors: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw.colors as Record<string, unknown>)) {
    if (!SAFE_KEY.test(key)) throw new PluginError(`Invalid theme color key: ${key}`);
    if (typeof value !== "string" || !SAFE_COLOR.test(value.trim())) {
      throw new PluginError(`Invalid color for ${key}`);
    }
    colors[key] = value.trim();
  }
  if (Object.keys(colors).length === 0) throw new PluginError("theme.colors must not be empty");
  return { id, name, colors };
}

export function validatePluginManifest(input: unknown): PluginManifest {
  if (typeof input !== "object" || input === null) throw new PluginError("manifest must be an object");
  const raw = input as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!SAFE_ID.test(id)) throw new PluginError("manifest.id must be 2-48 lowercase letters, digits or hyphens");
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (name.length < 1 || name.length > 80) throw new PluginError("manifest.name is required");
  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) throw new PluginError("manifest.version must be semver");
  const description = typeof raw.description === "string" ? raw.description.trim().slice(0, 300) : "";
  const type = raw.type;
  if (type !== "theme" && type !== "agent") {
    throw new PluginError("manifest.type must be theme or agent");
  }
  const manifest: PluginManifest = { id, name, version, description, type };
  if (type === "theme") {
    manifest.theme = validateTheme(raw.theme, id);
  }
  if (type === "agent") {
    const agent = raw.agent as Record<string, unknown> | undefined;
    if (!agent || typeof agent.name !== "string" || typeof agent.command !== "string") {
      throw new PluginError("agent plugins need agent.name and agent.command");
    }
    if (!agent.command.includes("{prompt}")) throw new PluginError("agent.command must include {prompt}");
    manifest.agent = { name: agent.name.trim().slice(0, 60), command: agent.command.slice(0, 1000) };
  }
  return manifest;
}

export interface LoadedPlugins {
  plugins: PluginManifest[];
  errors: { folder: string; error: string }[];
}

/** Read `<dir>/<folder>/manifest.json` for each plugin folder. Bad plugins are reported, not fatal. */
export function readPlugins(dir: string): LoadedPlugins {
  const result: LoadedPlugins = { plugins: [], errors: [] };
  if (!fs.existsSync(dir)) return result;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const manifestPath = path.join(dir, entry.name, "manifest.json");
    try {
      if (!fs.existsSync(manifestPath)) throw new PluginError("manifest.json is missing");
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
      const manifest = validatePluginManifest(parsed);
      // Agent plugin commands can refer to files inside their own plugin folder.
      if (manifest.agent) {
        const pluginDir = path.join(path.resolve(dir), entry.name).replace(/\\/g, "/");
        manifest.agent.command = manifest.agent.command.replace(/\{pluginDir\}/g, pluginDir);
      }
      if (result.plugins.some((plugin) => plugin.id === manifest.id)) {
        throw new PluginError(`Duplicate plugin id: ${manifest.id}`);
      }
      result.plugins.push(manifest);
    } catch (error) {
      result.errors.push({ folder: entry.name, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

/** Copy a plugin folder into the plugins directory after validation. */
export function installPlugin(sourceDir: string, pluginsDir: string): PluginManifest {
  const resolved = path.resolve(sourceDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) throw new PluginError("Plugin source must be a folder");
  const manifest = validatePluginManifest(JSON.parse(fs.readFileSync(path.join(resolved, "manifest.json"), "utf8")) as unknown);
  // Reject symlinks so an install cannot pull in files outside the plugin folder.
  const scan = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new PluginError(`Plugin contains a symbolic link: ${entry.name}`);
      if (entry.isDirectory()) scan(full);
    }
  };
  scan(resolved);
  fs.mkdirSync(pluginsDir, { recursive: true });
  const target = path.join(pluginsDir, manifest.id);
  const staging = path.join(pluginsDir, `.install-${manifest.id}-${Date.now()}`);
  try {
    fs.cpSync(resolved, staging, { recursive: true, errorOnExist: true, force: false });
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(staging, target);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return manifest;
}
