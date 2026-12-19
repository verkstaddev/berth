import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConflictError,
  GitError,
  KeepError,
  PathSafetyError,
  commitWorktree,
  createWorktree,
  currentBranch,
  defaultBranch,
  diffWorktree,
  dropWorktree,
  gitStatusShort,
  isGitRepo,
  keepWorktree,
  listWorkspaceFiles,
  listWorktrees,
  parseGitHubRemote,
  readWorkspaceFile,
  refExists,
  remoteUrl,
  removeWorktree,
  resolveRepo,
  revParse,
  validateWorktreeLocation,
  validateWorkspaceId,
  workspaceBranch,
  worktreeHasChanges,
} from "@berth/core";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Git may leave read-only objects on some platforms.
    }
  }
});

function gitSync(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...env },
  });
}

interface Fixture {
  root: string;
  repo: string;
  worktreesRoot: string;
}

function fixture(options: { identity?: boolean } = {}): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "berth-core-git-"));
  tmpDirs.push(root);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  gitSync(repo, ["init", "-q", "-b", "main"]);
  const identity = options.identity !== false;
  if (identity) {
    gitSync(repo, ["config", "user.name", "Test User"]);
    gitSync(repo, ["config", "user.email", "test@example.com"]);
  }
  fs.writeFileSync(path.join(repo, "README.md"), "# Demo\n\nHello berth.\n");
  const initialEnv = identity ? {} : { GIT_AUTHOR_NAME: "Seed", GIT_AUTHOR_EMAIL: "seed@example.com", GIT_COMMITTER_NAME: "Seed", GIT_COMMITTER_EMAIL: "seed@example.com" };
  gitSync(repo, ["add", "."], initialEnv);
  gitSync(repo, ["commit", "-q", "-m", "Initial commit"], initialEnv);
  return { root, repo, worktreesRoot: path.join(root, "worktrees") };
}

describe("repository helpers", () => {
  it("detects git repositories and rejects plain or missing folders", async () => {
    const { root, repo } = fixture();
    expect(await isGitRepo(repo)).toBe(true);
    const plain = path.join(root, "plain");
    fs.mkdirSync(plain);
    expect(await isGitRepo(plain)).toBe(false);
    expect(await isGitRepo(path.join(root, "missing"))).toBe(false);
  });

  it("resolves the canonical repository root from a subfolder", async () => {
    const { root, repo } = fixture();
    const sub = path.join(repo, "src", "nested");
    fs.mkdirSync(sub, { recursive: true });
    expect(await resolveRepo(sub)).toBe(fs.realpathSync(repo));
    await expect(resolveRepo(path.join(root, "missing"))).rejects.toThrow(GitError);
  });

  it("reads the current branch, refs and commit SHA", async () => {
    const { repo } = fixture();
    expect(await currentBranch(repo)).toBe("main");
    expect(await refExists(repo, "refs/heads/main")).toBe(true);
    expect(await refExists(repo, "refs/heads/missing")).toBe(false);
    expect(await refExists(repo, "HEAD")).toBe(true);
    const sha = await revParse(repo, "HEAD");
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    await expect(revParse(repo, "nope")).rejects.toThrow(GitError);
  });

  it("detects the default branch from the current branch or common names", async () => {
    const { repo } = fixture();
    expect(await defaultBranch(repo)).toBe("main");
    gitSync(repo, ["checkout", "-q", "-b", "trunk"]);
    expect(await defaultBranch(repo)).toBe("trunk");
  });

  it("returns null for a detached HEAD and falls back to main or master", async () => {
    const { repo } = fixture();
    const sha = await revParse(repo, "HEAD");
    gitSync(repo, ["checkout", "-q", "--detach", sha]);
    expect(await currentBranch(repo)).toBeNull();
    expect(await defaultBranch(repo)).toBe("main");
    gitSync(repo, ["branch", "-m", "main", "master"]);
    expect(await defaultBranch(repo)).toBe("master");
  });

  it("reads or omits the origin remote URL", async () => {
    const { repo } = fixture();
    expect(await remoteUrl(repo)).toBeNull();
    gitSync(repo, ["remote", "add", "origin", "https://github.com/acme/demo.git"]);
    expect(await remoteUrl(repo)).toBe("https://github.com/acme/demo.git");
    expect(await remoteUrl(repo, "upstream")).toBeNull();
  });

  it("parses GitHub remote URL formats and rejects others", () => {
    expect(parseGitHubRemote("https://github.com/acme/demo.git")).toEqual({ owner: "acme", repo: "demo" });
    expect(parseGitHubRemote("https://github.com/acme/demo")).toEqual({ owner: "acme", repo: "demo" });
    expect(parseGitHubRemote("https://x-access-token:tok@github.com/acme/demo.git")).toEqual({ owner: "acme", repo: "demo" });
    expect(parseGitHubRemote("git@github.com:acme/demo.git")).toEqual({ owner: "acme", repo: "demo" });
    expect(parseGitHubRemote("ssh://git@github.com/acme/demo.git")).toEqual({ owner: "acme", repo: "demo" });
    expect(parseGitHubRemote("https://gitlab.com/acme/demo.git")).toBeNull();
    expect(parseGitHubRemote("not a remote")).toBeNull();
  });

  it("validates workspace ids and builds branch names", () => {
    expect(() => validateWorkspaceId("abc-123")).not.toThrow();
    expect(() => validateWorkspaceId("../escape")).toThrow(PathSafetyError);
    expect(() => validateWorkspaceId("UPPER")).toThrow(PathSafetyError);
    expect(workspaceBranch("fix-1")).toBe("berth/fix-1");
  });
});

describe("worktree creation and validation", () => {
  it("creates a worktree on its own branch from the base commit", async () => {
    const { repo, worktreesRoot } = fixture();
    const baseSha = await revParse(repo, "HEAD");
    const created = await createWorktree({ repo, worktreesRoot, id: "task-one" });
    expect(created.branch).toBe("berth/task-one");
    expect(created.baseBranch).toBe("main");
    expect(created.baseCommit).toBe(baseSha);
    expect(created.path).toBe(path.join(fs.realpathSync(worktreesRoot), "task-one"));
    expect(fs.existsSync(path.join(created.path, "README.md"))).toBe(true);
    expect(await currentBranch(created.path)).toBe("berth/task-one");
    expect(await revParse(created.path, "HEAD")).toBe(baseSha);
    const records = await listWorktrees(repo);
    expect(records.map((record) => record.branch)).toContain("berth/task-one");
  });

  it("supports an explicit base branch and branch name", async () => {
    const { repo, worktreesRoot } = fixture();
    gitSync(repo, ["branch", "develop"]);
    const created = await createWorktree({ repo, worktreesRoot, id: "task-two", baseBranch: "develop", branch: "berth/custom-two" });
    expect(created.baseBranch).toBe("develop");
    expect(created.branch).toBe("berth/custom-two");
  });

  it("rejects invalid ids, existing branches, missing base branches and existing paths", async () => {
    const { repo, worktreesRoot } = fixture();
    await expect(createWorktree({ repo, worktreesRoot, id: "../bad" })).rejects.toThrow(PathSafetyError);
    gitSync(repo, ["branch", "berth/taken"]);
    await expect(createWorktree({ repo, worktreesRoot, id: "taken" })).rejects.toThrow(KeepError);
    await expect(createWorktree({ repo, worktreesRoot, id: "no-base", baseBranch: "does-not-exist" })).rejects.toThrow(/Base branch or ref not found/);
    await createWorktree({ repo, worktreesRoot, id: "existing" });
    await expect(createWorktree({ repo, worktreesRoot, id: "existing" })).rejects.toThrow(/already exists/);
  });

  it("validates the worktree location against the root and recorded path", async () => {
    const { root, repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-loc" });
    expect(validateWorktreeLocation({ worktreesRoot, id: "task-loc" })).toBe(created.path);
    expect(validateWorktreeLocation({ worktreesRoot, id: "task-loc", recordedPath: created.path })).toBe(created.path);
    expect(() => validateWorktreeLocation({ worktreesRoot: path.join(root, "missing"), id: "task-loc" })).toThrow(/root does not exist/);
    fs.mkdirSync(path.join(root, "outside"));
    expect(() => validateWorktreeLocation({ worktreesRoot, id: "task-loc", recordedPath: path.join(root, "outside") })).toThrow(PathSafetyError);
    expect(() => validateWorktreeLocation({ worktreesRoot, id: "../escape" })).toThrow(PathSafetyError);
  });

  it("refuses a worktree root symlink that points outside the root", async () => {
    const { root, repo, worktreesRoot } = fixture();
    await createWorktree({ repo, worktreesRoot, id: "task-real" });
    const outside = path.join(root, "outside-real");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
    fs.symlinkSync(outside, path.join(worktreesRoot, "task-link"));
    expect(() => validateWorktreeLocation({ worktreesRoot, id: "task-link", recordedPath: path.join(worktreesRoot, "task-link") })).toThrow(PathSafetyError);
    await expect(dropWorktree({ repo, worktreesRoot, id: "task-link", recordedPath: path.join(worktreesRoot, "task-link"), branch: "berth/task-link" })).rejects.toThrow(PathSafetyError);
    expect(fs.existsSync(path.join(outside, "keep.txt"))).toBe(true);
  });
});

describe("worktree removal, commits and diffs", () => {
  it("removes a registered worktree but keeps its branch when asked", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-keepbranch" });
    fs.writeFileSync(path.join(created.path, "new.txt"), "new\n");
    await commitWorktree(created.path, "add new file");
    await removeWorktree({ repo, worktreesRoot, id: "task-keepbranch", recordedPath: created.path, branch: created.branch, deleteBranch: false });
    expect(fs.existsSync(created.path)).toBe(false);
    expect(await refExists(repo, "refs/heads/berth/task-keepbranch")).toBe(true);
  });

  it("removes the worktree and branch when deleteBranch is enabled", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-delete" });
    await removeWorktree({ repo, worktreesRoot, id: "task-delete", recordedPath: created.path, branch: created.branch, deleteBranch: true });
    expect(fs.existsSync(created.path)).toBe(false);
    expect(await refExists(repo, "refs/heads/berth/task-delete")).toBe(false);
  });

  it("refuses to delete an unexpected branch name", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-wrongbranch" });
    await expect(removeWorktree({ repo, worktreesRoot, id: "task-wrongbranch", recordedPath: created.path, branch: "main", deleteBranch: true })).rejects.toThrow(/Refusing to delete branch/);
    expect(fs.existsSync(created.path)).toBe(true);
    expect(await refExists(repo, "refs/heads/main")).toBe(true);
  });

  it("refuses to remove an unregistered folder under the worktrees root", async () => {
    const { repo, worktreesRoot } = fixture();
    await createWorktree({ repo, worktreesRoot, id: "task-registered" });
    const intruder = path.join(fs.realpathSync(worktreesRoot), "task-intruder");
    fs.mkdirSync(intruder);
    fs.writeFileSync(path.join(intruder, "precious.txt"), "do not delete");
    await expect(dropWorktree({ repo, worktreesRoot, id: "task-intruder", branch: "berth/task-intruder" })).rejects.toThrow(/not a registered git worktree/);
    expect(fs.existsSync(path.join(intruder, "precious.txt"))).toBe(true);
  });

  it("commits pending changes once and reports a clean second call", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-commit" });
    expect(await commitWorktree(created.path, "nothing here")).toMatchObject({ committed: false });
    fs.writeFileSync(path.join(created.path, "README.md"), "# Demo\n\nChanged.\n");
    const first = await commitWorktree(created.path, "update readme");
    expect(first.committed).toBe(true);
    expect(first.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(gitSync(created.path, ["log", "-1", "--format=%s"]).trim()).toBe("update readme");
    const second = await commitWorktree(created.path, "again");
    expect(second).toEqual({ committed: false, sha: first.sha });
    expect(gitSync(created.path, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("falls back to a fixed commit identity when git has none configured", async () => {
    const { repo, worktreesRoot } = fixture({ identity: false });
    const created = await createWorktree({ repo, worktreesRoot, id: "task-ident" });
    fs.writeFileSync(path.join(created.path, "ident.txt"), "x\n");
    const result = await commitWorktree(created.path, "commit without identity");
    expect(result.committed).toBe(true);
    expect(gitSync(created.path, ["log", "-1", "--format=%an <%ae>%n%s"]).trim()).toContain("berth <berth@localhost>");
  });

  it("diffs tracked and untracked changes against the base commit", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-diff" });
    expect(await diffWorktree(created.path, created.baseCommit)).toMatchObject({ files: [], untracked: [], stats: { files: 0, additions: 0, deletions: 0 } });
    expect(await worktreeHasChanges(created.path, created.baseCommit)).toBe(false);
    fs.writeFileSync(path.join(created.path, "README.md"), "# Demo\n\nHello berth.\nAdded line.\n");
    fs.writeFileSync(path.join(created.path, "notes.txt"), "one\ntwo\n");
    const diff = await diffWorktree(created.path, created.baseCommit);
    expect(diff.untracked).toEqual(["notes.txt"]);
    const readme = diff.files.find((file) => file.path === "README.md")!;
    expect(readme.status).toBe("modified");
    expect(readme.additions).toBe(1);
    expect(readme.deletions).toBe(0);
    const notes = diff.files.find((file) => file.path === "notes.txt")!;
    expect(notes.status).toBe("added");
    expect(notes.additions).toBe(2);
    expect(diff.stats).toEqual({ files: 2, additions: 3, deletions: 0 });
    expect(await worktreeHasChanges(created.path, created.baseCommit)).toBe(true);
  });

  it("rejects an invalid base commit", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-badbase" });
    await expect(diffWorktree(created.path, "not-a-sha")).rejects.toThrow(GitError);
  });

  it("reports binary untracked files as binary", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-bin" });
    fs.writeFileSync(path.join(created.path, "pixel.bin"), Buffer.from([0, 1, 2, 3, 0, 255, 254, 0, 10, 13]));
    const diff = await diffWorktree(created.path, created.baseCommit);
    const binary = diff.files.find((file) => file.path === "pixel.bin");
    expect(binary?.binary).toBe(true);
  });

  it("lists status entries for dirty worktrees", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-status" });
    fs.writeFileSync(path.join(created.path, "staged.txt"), "x\n");
    expect(await gitStatusShort(created.path)).toEqual(["?? staged.txt"]);
  });
});

describe("workspace files and path safety", () => {
  it("lists files and folders while skipping heavy folders and symlinks", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-files" });
    fs.mkdirSync(path.join(created.path, "src"));
    fs.writeFileSync(path.join(created.path, "src", "index.ts"), "export const x = 1;\n");
    fs.mkdirSync(path.join(created.path, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(created.path, "node_modules", "pkg", "index.js"), "x");
    fs.symlinkSync("/etc/hostname", path.join(created.path, "escape-link"));
    fs.writeFileSync(path.join(created.path, "README.md"), "# Demo\n\nHello berth.\n");
    const files = listWorkspaceFiles(created.path);
    const paths = files.map((entry) => `${entry.type}:${entry.path}`);
    expect(paths).toContain("dir:src");
    expect(paths).toContain("file:src/index.ts");
    expect(paths).toContain("file:README.md");
    expect(paths).not.toContain("file:escape-link");
    expect(paths.some((entry) => entry.includes("node_modules"))).toBe(false);
    expect(files[0]!.type).toBe("dir");
    expect(files.find((entry) => entry.path === "README.md")?.size).toBe(Buffer.byteLength("# Demo\n\nHello berth.\n"));
  });

  it("respects the entry limit when listing files", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-limit" });
    for (let index = 0; index < 10; index += 1) fs.writeFileSync(path.join(created.path, `file-${index}.txt`), "x");
    expect(listWorkspaceFiles(created.path, { maxEntries: 4, maxDepth: 6 })).toHaveLength(4);
  });

  it("reads files with MIME types and sizes", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-read" });
    const readme = readWorkspaceFile(created.path, "README.md");
    expect(readme.mime).toBe("text/markdown; charset=utf-8");
    expect(readme.data.toString("utf8")).toContain("Hello berth.");
    fs.writeFileSync(path.join(created.path, "doc.pdf"), "%PDF-1.4\n");
    expect(readWorkspaceFile(created.path, "doc.pdf").mime).toBe("application/pdf");
    fs.writeFileSync(path.join(created.path, "img.png"), Buffer.from([137, 80, 78, 71]));
    expect(readWorkspaceFile(created.path, "img.png").mime).toBe("image/png");
    fs.writeFileSync(path.join(created.path, "unknown.xyz"), "abc");
    expect(readWorkspaceFile(created.path, "unknown.xyz").mime).toBe("text/plain; charset=utf-8");
  });

  it("blocks traversal, absolute paths, null bytes, folders and missing files", async () => {
    const { root, repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-guard" });
    fs.writeFileSync(path.join(root, "outside.txt"), "secret");
    expect(() => readWorkspaceFile(created.path, "../outside.txt")).toThrow(PathSafetyError);
    expect(() => readWorkspaceFile(created.path, path.join(root, "outside.txt"))).toThrow(PathSafetyError);
    expect(() => readWorkspaceFile(created.path, "README.md\0.txt")).toThrow(PathSafetyError);
    expect(() => readWorkspaceFile(created.path, "missing.txt")).toThrow(/File not found/);
    fs.mkdirSync(path.join(created.path, "folder"));
    expect(() => readWorkspaceFile(created.path, "folder")).toThrow(/not a file/);
  });

  it("blocks reading through a symlink that leaves the worktree", async () => {
    const { root, repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-symlink" });
    const outside = path.join(root, "outside.txt");
    fs.writeFileSync(outside, "secret");
    fs.symlinkSync(outside, path.join(created.path, "escape.txt"));
    expect(() => readWorkspaceFile(created.path, "escape.txt")).toThrow(PathSafetyError);
    expect(() => readWorkspaceFile(created.path, "escape.txt")).toThrow(/outside/);
  });

  it("enforces the maximum file size", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-size" });
    fs.writeFileSync(path.join(created.path, "big.txt"), "0123456789");
    expect(() => readWorkspaceFile(created.path, "big.txt", 5)).toThrow(/larger than/);
    expect(readWorkspaceFile(created.path, "big.txt", 10).data.toString()).toBe("0123456789");
  });
});

describe("keeping worktrees", () => {
  it("merges pending changes into the base branch and removes the worktree and branch", async () => {
    const { repo, worktreesRoot } = fixture();
    const before = Number(gitSync(repo, ["rev-list", "--count", "HEAD"]).trim());
    const created = await createWorktree({ repo, worktreesRoot, id: "task-merge" });
    fs.writeFileSync(path.join(created.path, "merged.txt"), "from the worktree\n");
    const result = await keepWorktree({ repo, worktreesRoot, id: "task-merge", recordedPath: created.path, baseBranch: "main", branch: created.branch, mode: "merge", title: "My task" });
    expect(result).toMatchObject({ mode: "merge", branch: "berth/task-merge", merged: true, committed: true });
    expect(result.note).toContain("Merged berth/task-merge into main");
    expect(fs.readFileSync(path.join(repo, "merged.txt"), "utf8")).toBe("from the worktree\n");
    expect(fs.existsSync(created.path)).toBe(false);
    expect(await refExists(repo, "refs/heads/berth/task-merge")).toBe(false);
    expect(Number(gitSync(repo, ["rev-list", "--count", "HEAD"]).trim())).toBeGreaterThan(before);
    expect(gitSync(repo, ["log", "-1", "--format=%s"]).trim()).toBe("berth: merge berth/task-merge");
    expect(gitSync(repo, ["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(/\s+/)).toHaveLength(3);
  });

  it("keeps the branch and removes only the worktree in branch mode", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-branch" });
    fs.writeFileSync(path.join(created.path, "branch-only.txt"), "branch content\n");
    const result = await keepWorktree({ repo, worktreesRoot, id: "task-branch", recordedPath: created.path, baseBranch: "main", branch: created.branch, mode: "branch", commitMessage: "my custom subject" });
    expect(result).toMatchObject({ mode: "branch", merged: false, committed: true });
    expect(result.note).toContain("Branch berth/task-branch kept");
    expect(fs.existsSync(created.path)).toBe(false);
    expect(await refExists(repo, "refs/heads/berth/task-branch")).toBe(true);
    expect(fs.existsSync(path.join(repo, "branch-only.txt"))).toBe(false);
    expect(gitSync(repo, ["show", "berth/task-branch:branch-only.txt"]).trim()).toBe("branch content");
    expect(gitSync(repo, ["log", "-1", "--format=%s", "berth/task-branch"]).trim()).toBe("my custom subject");
  });

  it("uses the workspace title as the default commit subject", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-subject" });
    fs.writeFileSync(path.join(created.path, "x.txt"), "x\n");
    await keepWorktree({ repo, worktreesRoot, id: "task-subject", recordedPath: created.path, baseBranch: "main", branch: created.branch, mode: "branch", title: "Polish the docs" });
    expect(gitSync(repo, ["log", "-1", "--format=%s", "berth/task-subject"]).trim()).toBe("berth: Polish the docs");
  });

  it("removes the worktree with no merge when there are no new commits", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-noop" });
    const result = await keepWorktree({ repo, worktreesRoot, id: "task-noop", recordedPath: created.path, baseBranch: "main", branch: created.branch, mode: "merge" });
    expect(result).toMatchObject({ merged: false, committed: false, note: "No new commits to merge." });
    expect(fs.existsSync(created.path)).toBe(false);
    expect(await refExists(repo, "refs/heads/berth/task-noop")).toBe(false);
  });

  it("aborts a conflicting merge, reports the conflicting files and leaves the workspace intact", async () => {
    const { repo, worktreesRoot } = fixture();
    const first = await createWorktree({ repo, worktreesRoot, id: "task-conflict-a" });
    const second = await createWorktree({ repo, worktreesRoot, id: "task-conflict-b" });
    fs.writeFileSync(path.join(first.path, "README.md"), "# Demo\n\nVersion A.\n");
    fs.writeFileSync(path.join(second.path, "README.md"), "# Demo\n\nVersion B.\n");
    const merged = await keepWorktree({ repo, worktreesRoot, id: "task-conflict-a", recordedPath: first.path, baseBranch: "main", branch: first.branch, mode: "merge" });
    expect(merged.merged).toBe(true);
    let conflict: unknown;
    try {
      await keepWorktree({ repo, worktreesRoot, id: "task-conflict-b", recordedPath: second.path, baseBranch: "main", branch: second.branch, mode: "merge" });
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(ConflictError);
    expect((conflict as ConflictError).files).toEqual(["README.md"]);
    expect((conflict as Error).message).toContain("Merge conflict in README.md");
    expect(fs.readFileSync(path.join(repo, "README.md"), "utf8")).toBe("# Demo\n\nVersion A.\n");
    expect(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD"))).toBe(false);
    expect(fs.existsSync(second.path)).toBe(true);
    expect(await refExists(repo, "refs/heads/berth/task-conflict-b")).toBe(true);
    await dropWorktree({ repo, worktreesRoot, id: "task-conflict-b", recordedPath: second.path, branch: second.branch });
    expect(fs.existsSync(second.path)).toBe(false);
  });

  it("refuses to merge into a dirty main worktree and leaves the worktree untouched", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-dirty" });
    fs.writeFileSync(path.join(created.path, "new.txt"), "new\n");
    fs.writeFileSync(path.join(repo, "README.md"), "dirty main\n");
    await expect(keepWorktree({ repo, worktreesRoot, id: "task-dirty", recordedPath: created.path, baseBranch: "main", branch: created.branch, mode: "merge" })).rejects.toThrow(/uncommitted changes/);
    expect(fs.existsSync(created.path)).toBe(true);
    expect(fs.readFileSync(path.join(repo, "README.md"), "utf8")).toBe("dirty main\n");
  });

  it("rejects a missing base branch, unexpected branch name and invalid base ref", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-checks" });
    fs.writeFileSync(path.join(created.path, "x.txt"), "x\n");
    await expect(keepWorktree({ repo, worktreesRoot, id: "task-checks", recordedPath: created.path, baseBranch: "main", branch: "main", mode: "merge" })).rejects.toThrow(/unexpected branch/);
    await expect(keepWorktree({ repo, worktreesRoot, id: "task-checks", recordedPath: created.path, baseBranch: "-evil", branch: created.branch, mode: "merge" })).rejects.toThrow(/Invalid base branch/);
    gitSync(repo, ["checkout", "-q", "-b", "other"]);
    gitSync(repo, ["branch", "-D", "main"]);
    await expect(keepWorktree({ repo, worktreesRoot, id: "task-checks", recordedPath: created.path, baseBranch: "main", branch: created.branch, mode: "merge" })).rejects.toThrow(/Base branch no longer exists/);
  });

  it("merges into a base branch that is not checked out by using a temporary worktree", async () => {
    const { repo, worktreesRoot } = fixture();
    gitSync(repo, ["branch", "release"]);
    const created = await createWorktree({ repo, worktreesRoot, id: "task-release", baseBranch: "release" });
    fs.writeFileSync(path.join(created.path, "release.txt"), "release notes\n");
    const result = await keepWorktree({ repo, worktreesRoot, id: "task-release", recordedPath: created.path, baseBranch: "release", branch: created.branch, mode: "merge" });
    expect(result.merged).toBe(true);
    expect(gitSync(repo, ["show", "release:release.txt"]).trim()).toBe("release notes");
    expect(await currentBranch(repo)).toBe("main");
    expect(fs.existsSync(path.join(repo, "release.txt"))).toBe(false);
  });

  it("drops a worktree and deletes its branch", async () => {
    const { repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-drop" });
    fs.writeFileSync(path.join(created.path, "drop.txt"), "bye\n");
    const result = await dropWorktree({ repo, worktreesRoot, id: "task-drop", recordedPath: created.path, branch: created.branch });
    expect(result).toEqual({ dropped: true });
    expect(fs.existsSync(created.path)).toBe(false);
    expect(await refExists(repo, "refs/heads/berth/task-drop")).toBe(false);
  });

  it("refuses to touch a recorded path outside the worktrees root", async () => {
    const { root, repo, worktreesRoot } = fixture();
    const created = await createWorktree({ repo, worktreesRoot, id: "task-recorded" });
    const outside = path.join(root, "outside-dir");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
    await expect(dropWorktree({ repo, worktreesRoot, id: "task-recorded", recordedPath: outside, branch: created.branch })).rejects.toThrow(PathSafetyError);
    expect(fs.existsSync(path.join(outside, "keep.txt"))).toBe(true);
    expect(fs.existsSync(created.path)).toBe(true);
  });
});
