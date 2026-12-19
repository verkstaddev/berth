import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { assertPathInside, git, isGitRepo, listWorktrees, readPlugins } from "@berth/core";
import type { ServerConfig } from "./config.js";
import type { Store } from "./db.js";
import type { WorkspaceService } from "./workspaces.js";

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
  stale_worktrees: { project: string; path: string; reason: string; registered: boolean }[];
  plugins: { loaded: number; errors: { folder: string; error: string }[] };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (value: boolean): void => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(400);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

export class DoctorService {
  constructor(
    private readonly store: Store,
    private readonly config: ServerConfig,
    private readonly workspaces: WorkspaceService,
  ) {}

  async report(): Promise<DoctorReport> {
    const checks: DoctorCheck[] = [];
    const stale: DoctorReport["stale_worktrees"] = [];

    try {
      const version = await git(["--version"], this.config.home);
      checks.push({ name: "git", status: "ok", detail: version.stdout.trim() });
    } catch (error) {
      checks.push({ name: "git", status: "fail", detail: errorText(error) });
    }

    try {
      fs.mkdirSync(this.config.home, { recursive: true });
      const probe = path.join(this.config.home, `.doctor-${process.pid}-${Date.now()}`);
      fs.writeFileSync(probe, "ok", { mode: 0o600 });
      fs.rmSync(probe, { force: true });
      checks.push({ name: "data folder", status: "ok", detail: `${this.config.home} is writable` });
    } catch (error) {
      checks.push({ name: "data folder", status: "fail", detail: errorText(error) });
    }

    const projects = this.store.listProjects();
    checks.push({ name: "projects", status: "ok", detail: `${projects.length} project(s)` });

    const workspaces = this.store.listWorkspaces();
    const activeById = new Map(workspaces.filter((workspace) => workspace.state !== "kept" && workspace.state !== "dropped").map((workspace) => [workspace.id, workspace]));

    for (const project of projects) {
      try {
        if (!(await isGitRepo(project.repo_path))) throw new Error("not a git repository");
        const records = await listWorktrees(project.repo_path);
        for (const record of records) {
          const canonical = path.resolve(record.path);
          const exists = fs.existsSync(canonical);
          const workspaceId = path.basename(canonical);
          const underRoot = canonical.startsWith(path.resolve(this.config.worktreesRoot) + path.sep);
          const expected = underRoot ? activeById.get(workspaceId) : undefined;
          if (underRoot && workspaceId.startsWith(".merge-")) {
            stale.push({ project: project.name, path: canonical, reason: "leftover merge worktree", registered: true });
          } else if (underRoot && !expected) {
            stale.push({ project: project.name, path: canonical, reason: exists ? "worktree has no active workspace" : "worktree folder is missing", registered: true });
          } else if (expected && path.resolve(expected.path) !== canonical) {
            stale.push({ project: project.name, path: canonical, reason: "path does not match the workspace record", registered: true });
          } else if (!exists) {
            stale.push({ project: project.name, path: canonical, reason: "registered worktree folder is missing", registered: true });
          }
        }
        for (const workspace of activeById.values()) {
          if (workspace.project_id !== project.id) continue;
          if (!fs.existsSync(workspace.path)) {
            stale.push({ project: project.name, path: workspace.path, reason: "active workspace is missing its worktree folder", registered: false });
          }
        }
      } catch (error) {
        checks.push({ name: `project ${project.name}`, status: "fail", detail: errorText(error) });
      }
    }
    checks.push({
      name: "worktrees",
      status: stale.length === 0 ? "ok" : "warn",
      detail: stale.length === 0 ? "no stale worktrees" : `${stale.length} stale worktree(s) found; run berth doctor --cleanup or berth cleanup`,
    });

    const running = this.store.listRunningSessions();
    checks.push({
      name: "sessions",
      status: running.length === 0 ? "ok" : "warn",
      detail: running.length === 0 ? "no orphaned running sessions" : `${running.length} session(s) still marked running`,
    });

    const port = await portOpen(this.config.port);
    checks.push({ name: "port", status: port ? "ok" : "warn", detail: `127.0.0.1:${this.config.port} is ${port ? "open" : "closed"} (this server may be on another port)` });

    const plugins = readPlugins(this.config.pluginsDir);
    checks.push({
      name: "plugins",
      status: plugins.errors.length === 0 ? "ok" : "warn",
      detail: `${plugins.plugins.length} loaded, ${plugins.errors.length} invalid`,
    });

    return {
      ok: !checks.some((check) => check.status === "fail") && stale.length === 0,
      checks,
      stale_worktrees: stale,
      plugins: { loaded: plugins.plugins.length, errors: plugins.errors },
    };
  }

  /** Prune missing entries, remove orphan worktrees under our root, and delete leftover merge worktrees. */
  async cleanup(): Promise<{ cleaned: string[]; skipped: string[] }> {
    const cleaned: string[] = [];
    const skipped: string[] = [];
    const root = fs.existsSync(this.config.worktreesRoot) ? fs.realpathSync(this.config.worktreesRoot) : path.resolve(this.config.worktreesRoot);
    const activeIds = new Set(
      this.store
        .listWorkspaces()
        .filter((workspace) => workspace.state !== "kept" && workspace.state !== "dropped")
        .map((workspace) => workspace.id),
    );
    for (const project of this.store.listProjects()) {
      if (!(await isGitRepo(project.repo_path))) {
        skipped.push(`${project.name}: repository is not available`);
        continue;
      }
      let records;
      try {
        records = await listWorktrees(project.repo_path);
      } catch (error) {
        skipped.push(`${project.name}: ${errorText(error)}`);
        continue;
      }
      for (const record of records) {
        const candidate = path.resolve(record.path);
        const name = path.basename(candidate);
        const underRoot = candidate.startsWith(root + path.sep);
        if (!underRoot) continue;
        const isMergeTemp = name.startsWith(".merge-");
        const isOrphan = !activeIds.has(name);
        if (!isMergeTemp && !isOrphan) continue;
        // A keep merge in progress owns its temporary worktree; never remove it underneath it.
        if (isMergeTemp && this.workspaces.hasActiveOperation()) {
          skipped.push(`${candidate}: keep or drop in progress`);
          continue;
        }
        if (!fs.existsSync(candidate)) {
          cleaned.push(`pruned missing entry ${candidate}`);
          continue;
        }
        try {
          const safe = assertPathInside(root, candidate, "stale worktree");
          await git(["worktree", "remove", "--force", safe], project.repo_path);
          cleaned.push(`removed stale worktree ${safe}`);
        } catch (error) {
          skipped.push(`${candidate}: ${errorText(error)}`);
        }
      }
      try {
        await git(["worktree", "prune"], project.repo_path);
      } catch (error) {
        skipped.push(`${project.name}: prune failed: ${errorText(error)}`);
      }
    }
    return { cleaned, skipped };
  }
}

export function getDoctor(store: Store, config: ServerConfig, workspaces: WorkspaceService): DoctorService {
  return new DoctorService(store, config, workspaces);
}
