import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { parseUnifiedDiff, diffStats, type DiffStats } from "./diff.js";
import { assertPathInside, canonicalPath, isPathInside, PathSafetyError } from "./security.js";
import type { DiffFile, FileEntry, KeepMode } from "./types.js";

const execFileAsync = promisify(execFile);
const WORKSPACE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;

export class GitError extends Error {
  constructor(
    message: string,
    public readonly stderr = "",
    public readonly exitCode: number | null = null,
    public readonly args: string[] = [],
  ) {
    super(message);
    this.name = "GitError";
  }
}

export class KeepError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeepError";
  }
}

export class ConflictError extends KeepError {
  constructor(
    public readonly files: string[],
    message: string,
  ) {
    super(message);
    this.name = "ConflictError";
  }
}

export function validateWorkspaceId(id: string): void {
  if (!WORKSPACE_ID.test(id)) throw new PathSafetyError("Invalid workspace id");
}

export function workspaceBranch(id: string): string {
  validateWorkspaceId(id);
  return `berth/${id}`;
}

interface GitOptions {
  allowExit?: number[];
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
}

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Run git with an argv array (never a shell). Non-allowed exits throw GitError. */
export async function git(args: string[], cwd: string, options: GitOptions = {}): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...options.env },
      maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
      encoding: "utf8",
    });
    return { stdout: String(stdout), stderr: String(stderr), code: 0 };
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    const code = typeof failure.code === "number" ? failure.code : null;
    const stdout = String(failure.stdout ?? "");
    const stderr = String(failure.stderr ?? "");
    if (code !== null && options.allowExit?.includes(code)) return { stdout, stderr, code };
    const detail = (stderr || stdout || failure.message || "git failed").trim().split("\n").slice(0, 4).join(" ");
    throw new GitError(`git ${args[0] ?? ""} failed: ${detail}`, stderr, code, args);
  }
}

export async function isGitRepo(dir: string): Promise<boolean> {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false;
  try {
    const result = await git(["rev-parse", "--is-inside-work-tree"], dir, { allowExit: [128, 1] });
    return result.code === 0 && result.stdout.trim() === "true";
  } catch {
    return false;
  }
}

/** Return the canonical top-level folder of the worktree that contains `dir`. */
export async function resolveRepo(dir: string): Promise<string> {
  const input = path.resolve(dir);
  if (!fs.existsSync(input)) throw new GitError(`Path does not exist: ${dir}`);
  const cwd = fs.statSync(input).isDirectory() ? input : path.dirname(input);
  const result = await git(["rev-parse", "--show-toplevel"], cwd);
  return fs.realpathSync(result.stdout.trim());
}

export async function currentBranch(repo: string): Promise<string | null> {
  const result = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], repo, { allowExit: [1] });
  const branch = result.stdout.trim();
  return result.code === 0 && branch ? branch : null;
}

export async function refExists(repo: string, ref: string): Promise<boolean> {
  const result = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repo, { allowExit: [1, 128] });
  return result.code === 0;
}

export async function revParse(repo: string, ref: string): Promise<string> {
  const result = await git(["rev-parse", "--verify", `${ref}^{commit}`], repo);
  return result.stdout.trim();
}

export async function defaultBranch(repo: string): Promise<string> {
  const branch = await currentBranch(repo);
  if (branch) return branch;
  if (await refExists(repo, "refs/heads/main")) return "main";
  if (await refExists(repo, "refs/heads/master")) return "master";
  // Detached HEAD: fall back to the most recently updated local branch.
  const listed = await git(["for-each-ref", "--format=%(refname:short)", "--sort=-committerdate", "--count=1", "refs/heads"], repo, { allowExit: [1, 128] });
  const candidate = listed.stdout.trim();
  if (candidate) return candidate;
  throw new GitError("Repository has no commits on a branch");
}

export interface WorktreeRecord {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
}

export async function listWorktrees(repo: string): Promise<WorktreeRecord[]> {
  const result = await git(["worktree", "list", "--porcelain"], repo);
  const records: WorktreeRecord[] = [];
  let current: WorktreeRecord | null = null;
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) records.push(current);
      current = { path: line.slice("worktree ".length), head: "", branch: null, bare: false };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    } else if (current && line === "bare") {
      current.bare = true;
    }
  }
  if (current) records.push(current);
  return records;
}

export interface CreateWorktreeInput {
  repo: string;
  worktreesRoot: string;
  id: string;
  baseBranch?: string;
  branch?: string;
}

export interface CreatedWorktree {
  path: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
}

/** Create a worktree at `<worktreesRoot>/<id>` on branch `berth/<id>`. */
export async function createWorktree(input: CreateWorktreeInput): Promise<CreatedWorktree> {
  validateWorkspaceId(input.id);
  const repo = await resolveRepo(input.repo);
  fs.mkdirSync(input.worktreesRoot, { recursive: true });
  const root = fs.realpathSync(input.worktreesRoot);
  const target = path.join(root, input.id);
  assertPathInside(root, target, "worktree");
  if (fs.existsSync(target)) throw new KeepError(`Worktree path already exists: ${target}`);
  const branch = input.branch ?? workspaceBranch(input.id);
  if (await refExists(repo, `refs/heads/${branch}`)) throw new KeepError(`Branch already exists: ${branch}`);
  const baseBranch = input.baseBranch ?? (await defaultBranch(repo));
  if (!(await refExists(repo, baseBranch))) throw new KeepError(`Base branch or ref not found: ${baseBranch}`);
  const baseCommit = await revParse(repo, baseBranch);
  await git(["worktree", "add", "-b", branch, target, baseCommit], repo);
  return { path: target, branch, baseBranch, baseCommit };
}

export interface WorktreeLocationInput {
  worktreesRoot: string;
  id: string;
  recordedPath?: string;
}

/**
 * Return the canonical worktree path or throw. The only allowed path is
 * `<canonical worktreesRoot>/<id>`. A recorded path that resolves elsewhere,
 * including through a symlink, is rejected.
 */
export function validateWorktreeLocation(input: WorktreeLocationInput): string {
  validateWorkspaceId(input.id);
  const root = canonicalPath(input.worktreesRoot);
  if (!fs.existsSync(root)) throw new PathSafetyError("Worktree root does not exist");
  const expected = path.join(root, input.id);
  assertPathInside(root, expected, "worktree");
  if (input.recordedPath !== undefined && input.recordedPath !== "") {
    const recorded = canonicalPath(input.recordedPath);
    if (recorded !== expected) {
      throw new PathSafetyError(`Refusing to touch ${input.recordedPath}: expected worktree ${expected}`);
    }
  }
  return expected;
}

async function ensureRegisteredWorktree(repo: string, target: string): Promise<WorktreeRecord | null> {
  const records = await listWorktrees(repo);
  const record = records.find((entry) => canonicalPath(entry.path) === target);
  if (!record && fs.existsSync(target)) {
    throw new PathSafetyError(`Refusing to remove ${target}: it is not a registered git worktree`);
  }
  return record ?? null;
}

export interface RemoveWorktreeInput {
  repo: string;
  worktreesRoot: string;
  id: string;
  recordedPath?: string;
  branch?: string | null;
  deleteBranch?: boolean;
}

/** Remove a worktree only after path, registration and branch checks. */
export async function removeWorktree(input: RemoveWorktreeInput): Promise<void> {
  const target = validateWorktreeLocation(input);
  const repo = await resolveRepo(input.repo);
  let branch = input.branch ?? null;
  if (branch && input.deleteBranch !== false) {
    const expectedBranch = workspaceBranch(input.id);
    if (branch !== expectedBranch) {
      throw new PathSafetyError(`Refusing to delete branch ${branch}: expected ${expectedBranch}`);
    }
  }
  const record = await ensureRegisteredWorktree(repo, target);
  if (record) {
    branch = branch ?? record.branch;
    await git(["worktree", "remove", "--force", target], repo);
  }
  await git(["worktree", "prune"], repo);
  if (input.deleteBranch !== false && branch) {
    const expectedBranch = workspaceBranch(input.id);
    if (branch !== expectedBranch) throw new PathSafetyError(`Refusing to delete branch ${branch}`);
    if (await refExists(repo, `refs/heads/${branch}`)) {
      await git(["branch", "-D", branch], repo);
    }
  }
}

export interface CommitResult {
  committed: boolean;
  sha: string;
}

/** Stage and commit all changes in a worktree. Returns committed=false when clean. */
export async function commitWorktree(worktree: string, message: string): Promise<CommitResult> {
  const status = await git(["status", "--porcelain"], worktree);
  if (status.stdout.trim() === "") {
    return { committed: false, sha: await revParse(worktree, "HEAD") };
  }
  await git(["add", "-A"], worktree);
  try {
    await git(["commit", "-m", message || "berth: workspace changes"], worktree);
  } catch (error) {
    const detail = error instanceof GitError ? `${error.stderr}\n${error.message}` : "";
    const identityMissing = /Author identity unknown|unable to auto-detect email|empty ident name|Please tell me who you are|Committer identity unknown/i.test(
      detail,
    );
    if (!identityMissing) throw error;
    await git(["-c", "user.name=berth", "-c", "user.email=berth@localhost", "commit", "-m", message || "berth: workspace changes"], worktree);
  }
  return { committed: true, sha: await revParse(worktree, "HEAD") };
}

export interface KeepWorktreeInput {
  repo: string;
  worktreesRoot: string;
  id: string;
  recordedPath?: string;
  baseBranch: string;
  branch?: string | null;
  mode: KeepMode;
  commitMessage?: string;
  title?: string;
}

export interface KeepResult {
  mode: KeepMode;
  branch: string;
  sha: string;
  merged: boolean;
  committed: boolean;
  note: string;
}

/**
 * Commit any pending changes, then either merge the branch into baseBranch
 * and remove the worktree and branch, or keep the branch and remove only the
 * worktree. Conflicts are aborted and leave the workspace untouched.
 */
export async function keepWorktree(input: KeepWorktreeInput): Promise<KeepResult> {
  const target = validateWorktreeLocation(input);
  const repo = await resolveRepo(input.repo);
  const branch = input.branch ?? workspaceBranch(input.id);
  if (branch !== workspaceBranch(input.id)) throw new PathSafetyError(`Refusing to keep unexpected branch ${branch}`);
  if (!fs.existsSync(target)) throw new KeepError(`Worktree folder is missing: ${target}`);
  await ensureRegisteredWorktree(repo, target);

  const subject = (input.commitMessage ?? (input.title ? `berth: ${input.title}` : `berth: workspace ${input.id}`)).trim().slice(0, 200);
  const commit = await commitWorktree(target, subject);

  if (input.mode === "branch") {
    const sha = commit.sha;
    await removeWorktree({ repo, worktreesRoot: input.worktreesRoot, id: input.id, recordedPath: target, branch, deleteBranch: false });
    return { mode: "branch", branch, sha, merged: false, committed: commit.committed, note: `Branch ${branch} kept at ${sha.slice(0, 12)}.` };
  }

  if (!/^[A-Za-z0-9._/-]+$/.test(input.baseBranch) || input.baseBranch.startsWith("-")) {
    throw new KeepError(`Invalid base branch: ${input.baseBranch}`);
  }
  if (!(await refExists(repo, `refs/heads/${input.baseBranch}`))) {
    throw new KeepError(`Base branch no longer exists: ${input.baseBranch}`);
  }
  const aheadResult = await git(["rev-list", "--count", `refs/heads/${input.baseBranch}..refs/heads/${branch}`], repo);
  const ahead = Number(aheadResult.stdout.trim());
  if (ahead === 0) {
    await removeWorktree({ repo, worktreesRoot: input.worktreesRoot, id: input.id, recordedPath: target, branch, deleteBranch: true });
    return { mode: "merge", branch, sha: commit.sha, merged: false, committed: commit.committed, note: "No new commits to merge." };
  }

  const repoBranch = await currentBranch(repo);
  let mergeTarget = repo;
  let temporaryPath: string | null = null;

  if (repoBranch === input.baseBranch) {
    const dirty = await git(["status", "--porcelain"], repo);
    if (dirty.stdout.trim() !== "") {
      throw new KeepError("The main worktree has uncommitted changes. Commit or stash them, then retry the merge.");
    }
  } else {
    const records = await listWorktrees(repo);
    const busy = records.find((record) => record.branch === input.baseBranch && canonicalPath(record.path) !== canonicalPath(repo));
    if (busy) {
      throw new KeepError(`Base branch ${input.baseBranch} is checked out at ${busy.path}. Switch it to ${input.baseBranch} and retry, or keep the branch.`);
    }
    const root = canonicalPath(input.worktreesRoot);
    temporaryPath = path.join(root, `.merge-${input.id}-${crypto.randomBytes(3).toString("hex")}`);
    assertPathInside(root, temporaryPath, "merge worktree");
    // Pass the short branch name: git worktree add detaches HEAD for a
    // full ref like refs/heads/<name>, which would lose the merge commit.
    await git(["worktree", "add", temporaryPath, input.baseBranch], repo);
    mergeTarget = temporaryPath;
  }

  try {
    const identity = await git(["var", "GIT_COMMITTER_IDENT"], mergeTarget, { allowExit: [128] });
    const identityArgs = identity.code === 0 ? [] : ["-c", "user.name=berth", "-c", "user.email=berth@localhost"];
    await git([...identityArgs, "merge", "--no-ff", "-m", `berth: merge ${branch}`, branch], mergeTarget);
  } catch (error) {
    let files: string[] = [];
    try {
      const unmerged = await git(["diff", "--name-only", "--diff-filter=U"], mergeTarget, { allowExit: [128] });
      files = unmerged.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    } catch {
      // Best effort only; abort below is what restores the checkout.
    }
    try {
      await git(["merge", "--abort"], mergeTarget);
    } catch {
      // A merge that failed before starting has nothing to abort.
    }
    if (temporaryPath) {
      try {
        await git(["worktree", "remove", "--force", temporaryPath], repo);
        await git(["worktree", "prune"], repo);
      } catch {
        // Leave the temporary path registered if cleanup fails; doctor reports it.
      }
    }
    const detail = files.length > 0 ? `Merge conflict in ${files.join(", ")}. The merge was aborted.` : "Merge failed and was aborted.";
    throw new ConflictError(files, detail);
  }

  const mergedSha = await revParse(mergeTarget, "HEAD");
  if (temporaryPath) {
    await git(["worktree", "remove", temporaryPath], repo);
    await git(["worktree", "prune"], repo);
  }
  await removeWorktree({ repo, worktreesRoot: input.worktreesRoot, id: input.id, recordedPath: target, branch, deleteBranch: true });
  return {
    mode: "merge",
    branch,
    sha: mergedSha,
    merged: true,
    committed: commit.committed,
    note: `Merged ${branch} into ${input.baseBranch}.`,
  };
}

export interface DropResult {
  dropped: boolean;
}

export async function dropWorktree(input: RemoveWorktreeInput): Promise<DropResult> {
  await removeWorktree({ ...input, deleteBranch: true });
  return { dropped: true };
}

export interface DiffResult {
  patch: string;
  files: DiffFile[];
  stats: DiffStats;
  untracked: string[];
}

/** Diff the workspace worktree (including untracked files) against its base commit. */
export async function diffWorktree(worktree: string, baseCommit: string): Promise<DiffResult> {
  if (!/^[0-9a-fA-F]{7,64}$/.test(baseCommit)) throw new GitError("Invalid base commit");
  const tracked = await git(["diff", "--no-color", "--no-ext-diff", "--find-renames", "--binary", baseCommit], worktree, {
    maxBuffer: 64 * 1024 * 1024,
  });
  const untrackedResult = await git(["ls-files", "--others", "--exclude-standard", "-z"], worktree);
  const untracked = untrackedResult.stdout.split("\0").filter(Boolean).slice(0, 200);
  let patch = tracked.stdout;
  for (const file of untracked) {
    const result = await git(["diff", "--no-color", "--no-index", "--", "/dev/null", file], worktree, { allowExit: [0, 1] });
    patch += result.stdout;
  }
  const files = parseUnifiedDiff(patch);
  return { patch, files, stats: diffStats(files), untracked };
}

export async function worktreeHasChanges(worktree: string, baseCommit: string): Promise<boolean> {
  const result = await diffWorktree(worktree, baseCommit);
  return result.files.length > 0 || result.untracked.length > 0;
}

export async function gitStatusShort(worktree: string): Promise<string[]> {
  const result = await git(["status", "--porcelain"], worktree);
  return result.stdout.split("\n").map((line) => line.trimEnd()).filter(Boolean);
}

/** Flat, sorted file list for the file tree. Heavy folders are skipped. */
export function listWorkspaceFiles(worktree: string, limits = { maxEntries: 800, maxDepth: 6 }): FileEntry[] {
  const root = fs.realpathSync(worktree);
  const skip = new Set([".git", "node_modules", "dist", "target", ".next", ".turbo", ".berth", "coverage"]);
  const entries: FileEntry[] = [];
  const walk = (relativeDir: string, depth: number): void => {
    if (depth > limits.maxDepth || entries.length >= limits.maxEntries) return;
    const absoluteDir = path.join(root, relativeDir);
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(absoluteDir, { withFileTypes: true });
    } catch {
      return;
    }
    names.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of names) {
      if (entries.length >= limits.maxEntries) return;
      if (entry.isSymbolicLink() || skip.has(entry.name)) continue;
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        entries.push({ path: relative, type: "dir", size: 0 });
        walk(relative, depth + 1);
      } else if (entry.isFile()) {
        let size = 0;
        try {
          size = fs.statSync(path.join(absoluteDir, entry.name)).size;
        } catch {
          // A file can vanish while listing. Keep size 0.
        }
        entries.push({ path: relative, type: "file", size });
      }
    }
  };
  walk("", 0);
  return entries;
}

const MIME: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".jsx": "text/plain; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".yml": "text/yaml; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".toml": "text/plain; charset=utf-8",
  ".rs": "text/plain; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".go": "text/plain; charset=utf-8",
  ".sh": "text/plain; charset=utf-8",
};

export function mimeForPath(filePath: string): string {
  return MIME[path.extname(filePath).toLowerCase()] ?? "text/plain; charset=utf-8";
}

export interface WorkspaceFile {
  path: string;
  data: Buffer;
  mime: string;
  size: number;
}

/** Read a file from the worktree. Symlinks and `..` cannot escape the worktree root. */
export function readWorkspaceFile(worktree: string, relativePath: string, maxBytes = 12 * 1024 * 1024): WorkspaceFile {
  if (relativePath.includes("\0") || path.isAbsolute(relativePath)) throw new PathSafetyError("Invalid file path");
  if (relativePath.split(/[\\/]+/).includes(".git")) throw new PathSafetyError("Invalid file path");
  const root = fs.realpathSync(worktree);
  const candidate = path.resolve(root, relativePath);
  if (!isPathInside(root, candidate)) throw new PathSafetyError("File path is outside the workspace");
  if (!fs.existsSync(candidate)) throw new PathSafetyError("File not found");
  const real = fs.realpathSync(candidate);
  assertPathInside(root, real, "file");
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new PathSafetyError("Path is not a file");
  if (stat.size > maxBytes) throw new PathSafetyError(`File is larger than ${Math.round(maxBytes / (1024 * 1024))} MB`);
  return {
    path: relativePath,
    data: fs.readFileSync(real),
    mime: mimeForPath(real),
    size: stat.size,
  };
}

/** Extract owner/repo from common GitHub remote URLs. */
export function parseGitHubRemote(url: string): { owner: string; repo: string } | null {
  const value = url.trim().replace(/\.git$/, "");
  const https = value.match(/^https?:\/\/(?:[^@/]+@)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (https?.[1] && https[2]) return { owner: https[1], repo: https[2] };
  const ssh = value.match(/^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (ssh?.[1] && ssh[2]) return { owner: ssh[1], repo: ssh[2] };
  return null;
}

export async function remoteUrl(repo: string, remote = "origin"): Promise<string | null> {
  const result = await git(["remote", "get-url", remote], repo, { allowExit: [2, 128] });
  return result.code === 0 ? result.stdout.trim() : null;
}
