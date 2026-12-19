import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MachineError,
  PluginError,
  diffStats,
  draftCommitMessage,
  draftPullRequest,
  installPlugin,
  parseMachineTarget,
  parseUnifiedDiff,
  publicMachine,
  readMachines,
  readPlugins,
  removeMachine,
  upsertMachine,
  validatePluginManifest,
  validateTheme,
  type DiffFile,
} from "@berth/core";

const tmpDirs: string[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "berth-core-misc-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const ADDED_PATCH = `diff --git a/hello.txt b/hello.txt
new file mode 100644
index 0000000..1234567
--- /dev/null
+++ b/hello.txt
@@ -0,0 +1,2 @@
+one
+two
`;

const MODIFIED_PATCH = `diff --git a/a.txt b/a.txt
index 1111111..2222222 100644
--- a/a.txt
+++ b/a.txt
@@ -1,3 +1,3 @@ function name
 line1
-old
+new
 line3
`;

describe("unified diff parser", () => {
  it("parses an added file with line numbers and stats", () => {
    const files = parseUnifiedDiff(ADDED_PATCH);
    expect(files).toHaveLength(1);
    const file = files[0]!;
    expect(file.path).toBe("hello.txt");
    expect(file.oldPath).toBeNull();
    expect(file.status).toBe("added");
    expect(file.additions).toBe(2);
    expect(file.deletions).toBe(0);
    expect(file.binary).toBe(false);
    expect(file.hunks).toHaveLength(1);
    expect(file.hunks[0]).toMatchObject({ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 });
    expect(file.hunks[0]!.lines).toEqual([
      { type: "add", content: "one", oldLine: null, newLine: 1 },
      { type: "add", content: "two", oldLine: null, newLine: 2 },
    ]);
  });

  it("parses modified files with context, deletions and additions", () => {
    const file = parseUnifiedDiff(MODIFIED_PATCH)[0]!;
    expect(file.path).toBe("a.txt");
    expect(file.oldPath).toBeNull();
    expect(file.status).toBe("modified");
    expect(file.oldPath).toBeNull();
    expect(file.additions).toBe(1);
    expect(file.deletions).toBe(1);
    expect(file.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3 });
    expect(file.hunks[0]!.lines).toEqual([
      { type: "context", content: "line1", oldLine: 1, newLine: 1 },
      { type: "del", content: "old", oldLine: 2, newLine: null },
      { type: "add", content: "new", oldLine: null, newLine: 2 },
      { type: "context", content: "line3", oldLine: 3, newLine: 3 },
    ]);
  });

  it("parses deleted files", () => {
    const patch = `diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
`;
    const file = parseUnifiedDiff(patch)[0]!;
    expect(file.status).toBe("deleted");
    expect(file.path).toBe("gone.txt");
    expect(file.oldPath).toBe("gone.txt");
    expect(file.deletions).toBe(1);
    expect(file.additions).toBe(0);
    expect(file.hunks[0]!.lines[0]).toEqual({ type: "del", content: "bye", oldLine: 1, newLine: null });
  });

  it("decodes git C-quoted octal paths and quoted renames", () => {
    const patch = [
      'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
      '--- "a/caf\\303\\251.txt"',
      '+++ "b/caf\\303\\251.txt"',
      "@@ -1 +1 @@",
      "-old",
      "+new",
      'diff --git "a/old name.txt" "b/new name.txt"',
      "similarity index 100%",
      'rename from "old name.txt"',
      'rename to "new name.txt"',
    ].join("\n");
    const files = parseUnifiedDiff(patch);
    expect(files.map((file) => file.path)).toEqual(["café.txt", "new name.txt"]);
    expect(files[1]).toMatchObject({ status: "renamed", oldPath: "old name.txt" });
  });

  it("parses pure renames without hunks", () => {
    const patch = `diff --git a/old.txt b/new.txt
similarity index 100%
rename from old.txt
rename to new.txt
`;
    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ status: "renamed", path: "new.txt", oldPath: "old.txt", additions: 0, deletions: 0, hunks: [] });
  });

  it("marks binary diffs without parsing hunks", () => {
    const patch = `diff --git a/img.png b/img.png
new file mode 100644
Binary files /dev/null and b/img.png differ
`;
    const file = parseUnifiedDiff(patch)[0]!;
    expect(file.binary).toBe(true);
    expect(file.status).toBe("added");
    expect(file.path).toBe("img.png");
    expect(file.hunks).toEqual([]);
  });

  it("marks git binary patches", () => {
    const patch = `diff --git a/data.bin b/data.bin
index 1111111..2222222 100644
GIT binary patch
literal 4
`;
    expect(parseUnifiedDiff(patch)[0]!.binary).toBe(true);
  });

  it("parses multiple files in one patch", () => {
    const files = parseUnifiedDiff(ADDED_PATCH + MODIFIED_PATCH);
    expect(files.map((file) => file.path)).toEqual(["hello.txt", "a.txt"]);
  });

  it("normalises CRLF line endings", () => {
    const files = parseUnifiedDiff(MODIFIED_PATCH.replace(/\n/g, "\r\n"));
    expect(files[0]!.additions).toBe(1);
    expect(files[0]!.hunks[0]!.lines[1]!.content).toBe("old");
  });

  it("defaults missing hunk counts to one line and starts at the given line", () => {
    const patch = `diff --git a/x.txt b/x.txt
--- a/x.txt
+++ b/x.txt
@@ -5 +5 @@
-a
+b
`;
    const file = parseUnifiedDiff(patch)[0]!;
    expect(file.hunks[0]).toMatchObject({ oldStart: 5, oldLines: 1, newStart: 5, newLines: 1 });
    expect(file.hunks[0]!.lines[0]).toMatchObject({ type: "del", oldLine: 5 });
    expect(file.hunks[0]!.lines[1]).toMatchObject({ type: "add", newLine: 5 });
  });

  it("ignores no-newline markers", () => {
    const patch = `diff --git a/n.txt b/n.txt
--- a/n.txt
+++ b/n.txt
@@ -1 +1 @@
-old
\\ No newline at end of file
+new
\\ No newline at end of file
`;
    const file = parseUnifiedDiff(patch)[0]!;
    expect(file.hunks[0]!.lines.map((line) => line.type)).toEqual(["del", "add"]);
  });

  it("handles quoted paths with spaces", () => {
    const patch = `diff --git "a/weird name.txt" "b/weird name.txt"
--- "a/weird name.txt"
+++ "b/weird name.txt"
@@ -1 +1 @@
-a
+b
`;
    expect(parseUnifiedDiff(patch)[0]!.path).toBe("weird name.txt");
  });

  it("parses a bare unified diff without a diff --git header", () => {
    const patch = `--- a/x.txt
+++ b/x.txt
@@ -1 +1 @@
-a
+b
`;
    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "x.txt", status: "modified", additions: 1, deletions: 1 });
  });

  it("returns an empty list for empty or unrelated text", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
    expect(parseUnifiedDiff("not a diff\nat all")).toEqual([]);
  });

  it("aggregates stats across files", () => {
    const files = parseUnifiedDiff(ADDED_PATCH + MODIFIED_PATCH);
    expect(diffStats(files)).toEqual({ files: 2, additions: 3, deletions: 1 });
    expect(diffStats([])).toEqual({ files: 0, additions: 0, deletions: 0 });
  });
});

function diffFile(overrides: Partial<DiffFile> = {}): DiffFile {
  return {
    path: "src/app.ts",
    oldPath: null,
    status: "modified",
    binary: false,
    additions: 3,
    deletions: 1,
    hunks: [],
    ...overrides,
  };
}

describe("commit and PR drafts", () => {
  it("uses a default subject when there is no title and no files", () => {
    expect(draftCommitMessage([])).toBe("Update the workspace");
  });

  it("uses the workspace title as the commit subject and lists files", () => {
    const message = draftCommitMessage([diffFile(), diffFile({ path: "IMPROVEMENTS.md", status: "added", additions: 12, deletions: 0 })], "Fix the login redirect");
    expect(message).toBe("Fix the login redirect\n\n- src/app.ts (+3 -1)\n- IMPROVEMENTS.md (+12 -0)");
  });

  it("collapses whitespace in the title and truncates long titles", () => {
    expect(draftCommitMessage([], "  Fix\n  the   bug  ")).toBe("Fix the bug");
    const long = draftCommitMessage([], "x".repeat(100));
    expect(long.length).toBeLessThanOrEqual(72);
    expect(long.endsWith("…")).toBe(true);
  });

  it("derives Add or Remove subjects when every file is added or deleted", () => {
    expect(draftCommitMessage([diffFile({ status: "added" }), diffFile({ path: "b", status: "added" })])).toContain("Add 2 files");
    expect(draftCommitMessage([diffFile({ status: "deleted", path: "old.txt" })])).toMatch(/^Remove old\.txt/);
    expect(draftCommitMessage([diffFile({ status: "added" })])).toMatch(/^Add src\/app\.ts/);
  });

  it("marks binary files in commit bullets", () => {
    expect(draftCommitMessage([diffFile({ path: "img.png", binary: true })]).split("\n")[2]).toBe("- img.png (binary)");
  });

  it("summarises more than twenty files", () => {
    const files = Array.from({ length: 23 }, (_, index) => diffFile({ path: `f${index}.txt` }));
    const message = draftCommitMessage(files);
    expect(message).toContain("- …and 3 more files");
    expect(message.split("\n").filter((line) => line.startsWith("- f"))).toHaveLength(20);
  });

  it("drafts a PR title and Markdown body from workspace metadata", () => {
    const pr = draftPullRequest({
      title: "Add greeting file",
      task: "Create hello.txt with a greeting.",
      branch: "berth/add-greeting",
      baseBranch: "main",
      files: [diffFile(), diffFile({ path: "new.md", status: "added" }), diffFile({ path: "img.png", binary: true })],
    });
    expect(pr.title).toBe("Add greeting file");
    expect(pr.body).toContain("## Summary\nCreate hello.txt with a greeting.");
    expect(pr.body).toContain("## Changes");
    expect(pr.body).toContain("- `src/app.ts` — modified, +3 / -1");
    expect(pr.body).toContain("- `new.md` — added, +3 / -1");
    expect(pr.body).toContain("- `img.png` — modified, binary");
    expect(pr.body).toContain("Branch `berth/add-greeting` into `main`.");
    expect(pr.body).toContain("Tests: not run by Berth.");
  });

  it("notes renamed files with their old path", () => {
    const pr = draftPullRequest({ title: "Rename", branch: "b", baseBranch: "main", files: [diffFile({ path: "new.ts", oldPath: "old.ts", status: "renamed" })] });
    expect(pr.body).toContain("(renamed from `old.ts`)");
  });

  it("uses fallbacks for empty diffs and long or missing titles", () => {
    const empty = draftPullRequest({ title: "Only metadata", task: "", branch: "b", baseBranch: "main", files: [] });
    expect(empty.body).toContain("- No file changes detected.");
    expect(empty.body).toContain("Updates the workspace.");
    const longTitle = draftPullRequest({ title: "y".repeat(90), branch: "b", baseBranch: "main", files: [] });
    expect(longTitle.title.length).toBeLessThanOrEqual(72);
    expect(longTitle.title.endsWith("…")).toBe(true);
    expect(draftPullRequest({ title: "", branch: "feature/x", baseBranch: "main", files: [] }).title).toBe("Changes from feature/x");
  });

  it("truncates long tasks in the summary and lists more than forty files", () => {
    const files = Array.from({ length: 42 }, (_, index) => diffFile({ path: `f${index}.txt` }));
    const pr = draftPullRequest({ title: "Big", task: "z".repeat(450), branch: "b", baseBranch: "main", files });
    expect(pr.body).toContain("- …and 2 more files");
    const summaryLine = pr.body.split("\n")[1]!;
    expect(summaryLine.length).toBeLessThanOrEqual(400);
    expect(summaryLine.endsWith("…")).toBe(true);
  });
});

describe("plugin manifests and themes", () => {
  it("validates a theme and trims values", () => {
    const theme = validateTheme({ id: "sunset-2", name: " Sunset ", colors: { bg: "#0b1b24", accent: "rgb(255, 120, 90)", muted: "rgba(10, 20, 30, 0.5)", text: "white" } }, "fallback");
    expect(theme).toEqual({
      id: "sunset-2",
      name: "Sunset",
      colors: { bg: "#0b1b24", accent: "rgb(255, 120, 90)", muted: "rgba(10, 20, 30, 0.5)", text: "white" },
    });
  });

  it("falls back to the plugin id for missing theme id and name", () => {
    expect(validateTheme({ colors: { bg: "#fff" } }, "my-theme")).toMatchObject({ id: "my-theme", name: "my-theme" });
  });

  it("rejects invalid themes and colours", () => {
    expect(() => validateTheme(null, "x")).toThrow(PluginError);
    expect(() => validateTheme({ id: "Bad_ID", colors: { bg: "#fff" } }, "x")).toThrow(/Invalid theme id/);
    expect(() => validateTheme({ id: "ok", colors: [] }, "x")).toThrow(/theme.colors must be an object/);
    expect(() => validateTheme({ id: "ok", colors: {} }, "x")).toThrow(/must not be empty/);
    expect(() => validateTheme({ id: "ok", colors: { Bad_Key: "#fff" } }, "x")).toThrow(/Invalid theme color key/);
    expect(() => validateTheme({ id: "ok", colors: { bg: "url(javascript:alert(1))" } }, "x")).toThrow(/Invalid color/);
    expect(() => validateTheme({ id: "ok", colors: { bg: "red; background:url(x)" } }, "x")).toThrow(/Invalid color/);
    expect(() => validateTheme({ id: "ok", colors: { bg: 42 } }, "x")).toThrow(/Invalid color/);
  });

  it("validates a complete theme plugin manifest", () => {
    const manifest = validatePluginManifest({
      id: "harbor-night",
      name: "Harbor Night",
      version: "1.2.3",
      description: "A calm harbor theme.",
      type: "theme",
      theme: { colors: { bg: "#07141b", accent: "#ff7a59" } },
    });
    expect(manifest).toMatchObject({ id: "harbor-night", name: "Harbor Night", version: "1.2.3", type: "theme" });
    expect(manifest.theme).toEqual({ id: "harbor-night", name: "harbor-night", colors: { bg: "#07141b", accent: "#ff7a59" } });
  });

  it("validates agent plugins and requires the {prompt} placeholder", () => {
    const manifest = validatePluginManifest({ id: "my-agent", name: "My agent", version: "0.1.0", type: "agent", agent: { name: " My Agent ", command: "my-agent {prompt}" } });
    expect(manifest.agent).toEqual({ name: "My Agent", command: "my-agent {prompt}" });
    expect(() => validatePluginManifest({ id: "my-agent", name: "My agent", version: "0.1.0", type: "agent", agent: { name: "x", command: "my-agent" } })).toThrow(/must include \{prompt\}/);
    expect(() => validatePluginManifest({ id: "my-agent", name: "My agent", version: "0.1.0", type: "agent" })).toThrow(/need agent\.name and agent\.command/);
  });

  it("rejects malformed manifests and unsupported plugin types", () => {
    expect(() => validatePluginManifest({ id: "linear-sync", name: "Linear sync", version: "2.0.0-beta.1", type: "integration" })).toThrow(/theme or agent/);
    expect(() => validatePluginManifest(null)).toThrow(/manifest must be an object/);
    expect(() => validatePluginManifest({ id: "X", name: "Bad", version: "1.0.0", type: "theme" })).toThrow(/manifest\.id/);
    expect(() => validatePluginManifest({ id: "ok-id", name: "", version: "1.0.0", type: "theme" })).toThrow(/manifest\.name/);
    expect(() => validatePluginManifest({ id: "ok-id", name: "Ok", version: "1.0", type: "theme" })).toThrow(/semver/);
    expect(() => validatePluginManifest({ id: "ok-id", name: "Ok", version: "1.0.0", type: "unknown" })).toThrow(/manifest\.type/);
  });

  it("reads plugin folders, ignores hidden entries and reports bad manifests", () => {
    const dir = tmpDir();
    const pluginsDir = path.join(dir, "plugins");
    const write = (folder: string, manifest: unknown): void => {
      const target = path.join(pluginsDir, folder);
      fs.mkdirSync(target, { recursive: true });
      if (manifest !== undefined) fs.writeFileSync(path.join(target, "manifest.json"), JSON.stringify(manifest));
    };
    write("a-theme", { id: "a-theme", name: "A Theme", version: "1.0.0", type: "theme", theme: { colors: { bg: "#000" } } });
    write("b-agent", { id: "b-agent", name: "B Agent", version: "1.0.0", type: "agent", agent: { name: "B", command: 'b "{pluginDir}/run.mjs" {prompt}' } });
    write("c-broken", { id: "BAD ID", name: "Broken", version: "1.0.0", type: "theme" });
    write("d-missing", undefined);
    write("e-duplicate", { id: "a-theme", name: "Dup", version: "1.0.0", type: "theme", theme: { colors: { bg: "#111" } } });
    write(".hidden", { id: "hidden", name: "Hidden", version: "1.0.0", type: "theme" });
    fs.writeFileSync(path.join(pluginsDir, "loose.txt"), "not a plugin");
    const loaded = readPlugins(pluginsDir);
    expect(loaded.plugins.map((plugin) => plugin.id)).toEqual(["a-theme", "b-agent"]);
    expect(loaded.plugins[1]!.agent!.command).toBe(`b "${path.join(pluginsDir, "b-agent").replace(/\\/g, "/")}/run.mjs" {prompt}`);
    expect(loaded.errors.map((error) => error.folder)).toEqual(["c-broken", "d-missing", "e-duplicate"]);
    expect(loaded.errors.find((error) => error.folder === "d-missing")?.error).toMatch(/manifest\.json is missing/);
    expect(loaded.errors.find((error) => error.folder === "e-duplicate")?.error).toMatch(/Duplicate/);
  });

  it("returns an empty result when the plugins directory does not exist", () => {
    expect(readPlugins(path.join(tmpDir(), "missing"))).toEqual({ plugins: [], errors: [] });
  });

  it("installs a valid plugin and replaces an existing copy", () => {
    const dir = tmpDir();
    const source = path.join(dir, "source");
    const pluginsDir = path.join(dir, "plugins");
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, "manifest.json"), JSON.stringify({ id: "demo-theme", name: "Demo", version: "1.0.0", type: "theme", theme: { colors: { bg: "#123456" } } }));
    fs.writeFileSync(path.join(source, "README.md"), "first");
    const manifest = installPlugin(source, pluginsDir);
    expect(manifest.id).toBe("demo-theme");
    expect(fs.readFileSync(path.join(pluginsDir, "demo-theme", "README.md"), "utf8")).toBe("first");
    fs.writeFileSync(path.join(source, "README.md"), "second");
    installPlugin(source, pluginsDir);
    expect(fs.readFileSync(path.join(pluginsDir, "demo-theme", "README.md"), "utf8")).toBe("second");
    expect(readPlugins(pluginsDir).plugins).toHaveLength(1);
  });

  it("rejects plugins that contain symbolic links", () => {
    const dir = tmpDir();
    const source = path.join(dir, "source");
    const pluginsDir = path.join(dir, "plugins");
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, "manifest.json"), JSON.stringify({ id: "sym-theme", name: "Sym", version: "1.0.0", type: "theme", theme: { colors: { bg: "#123456" } } }));
    fs.writeFileSync(path.join(dir, "outside.txt"), "secret");
    fs.symlinkSync(path.join(dir, "outside.txt"), path.join(source, "link.txt"));
    expect(() => installPlugin(source, pluginsDir)).toThrow(/symbolic link/);
    expect(fs.existsSync(path.join(pluginsDir, "sym-theme"))).toBe(false);
  });

  it("rejects bad plugin sources and leaves an installed copy untouched on failure", () => {
    const dir = tmpDir();
    const pluginsDir = path.join(dir, "plugins");
    const source = path.join(dir, "source");
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, "manifest.json"), JSON.stringify({ id: "demo-theme", name: "Demo", version: "1.0.0", type: "theme", theme: { colors: { bg: "#123456" } } }));
    installPlugin(source, pluginsDir);
    expect(() => installPlugin(path.join(dir, "missing"), pluginsDir)).toThrow(/must be a folder/);
    fs.writeFileSync(path.join(source, "manifest.json"), JSON.stringify({ id: "demo-theme", name: "Demo", version: "nope", type: "theme" }));
    expect(() => installPlugin(source, pluginsDir)).toThrow(PluginError);
    expect(readPlugins(pluginsDir).plugins).toHaveLength(1);
  });
});

describe("machines file helpers", () => {
  it("parses https URLs and cleans trailing slashes", () => {
    const machine = parseMachineTarget({ name: " Work-Laptop ", target: "https://work.example.com/berth/", token: " tok " });
    expect(machine).toMatchObject({ name: "work-laptop", kind: "url", target: "https://work.example.com/berth", token: "tok" });
    expect(machine.addedAt).toBeTruthy();
  });

  it("parses ssh URLs with users and ports", () => {
    const machine = parseMachineTarget({ name: "build", target: "ssh://deploy@host.example.com:2222" });
    expect(machine).toMatchObject({ name: "build", kind: "ssh", target: "deploy@host.example.com", port: 2222 });
    expect(parseMachineTarget({ name: "bare", target: "me@server" })).toMatchObject({ kind: "ssh", target: "me@server" });
  });

  it("rejects reserved, malformed and unsupported targets", () => {
    expect(() => parseMachineTarget({ name: "local", target: "https://x.example.com" })).toThrow(MachineError);
    expect(() => parseMachineTarget({ name: "x", target: "https://x.example.com" })).toThrow(/2-24/);
    expect(() => parseMachineTarget({ name: "Bad_Name", target: "https://x.example.com" })).toThrow(/lowercase/);
    expect(() => parseMachineTarget({ name: "valid", target: "  " })).toThrow(/required/);
    expect(() => parseMachineTarget({ name: "valid", target: "ftp://example.com" })).toThrow(/http\(s\) URL/);
    expect(() => parseMachineTarget({ name: "valid", target: "ssh://host:99999" })).toThrow(MachineError);
    expect(() => parseMachineTarget({ name: "valid", target: "not a target" })).toThrow(/Target must be/);
    expect(() => parseMachineTarget({ name: "valid", target: "ssh://-oProxyCommand=sh%20-c%20id@host" })).toThrow(/unsupported/);
    expect(() => parseMachineTarget({ name: "valid", target: "-evil@host" })).toThrow(MachineError);
    expect(() => parseMachineTarget({ name: "valid", target: "ssh://-host" })).toThrow(MachineError);
    expect(() => parseMachineTarget({ name: "valid", target: "ssh://host..evil" })).toThrow(/unsupported/);
  });

  it("reads missing or corrupt machine files as empty", () => {
    const dir = tmpDir();
    expect(readMachines(path.join(dir, "missing.json"))).toEqual({ machines: [] });
    const corrupt = path.join(dir, "corrupt.json");
    fs.writeFileSync(corrupt, "{not json");
    expect(readMachines(corrupt)).toEqual({ machines: [] });
    fs.writeFileSync(corrupt, JSON.stringify({ machines: "nope" }));
    expect(readMachines(corrupt)).toEqual({ machines: [] });
    fs.writeFileSync(corrupt, JSON.stringify({ machines: [{ name: "ok", kind: "url", target: "https://x.test" }, { bad: true }, null] }));
    expect(readMachines(corrupt).machines).toHaveLength(1);
  });

  it("upserts, updates, removes machines and preserves tokens", () => {
    const file = path.join(tmpDir(), "machines.json");
    const first = parseMachineTarget({ name: "work", target: "https://work.example.com", token: "secret-1" });
    const second = parseMachineTarget({ name: "home", target: "ssh://me@home.example.com" });
    upsertMachine(file, first);
    upsertMachine(file, second);
    expect(readMachines(file).machines.map((machine) => machine.name)).toEqual(["work", "home"]);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    upsertMachine(file, { ...first, target: "https://work2.example.com", token: undefined });
    const updated = readMachines(file).machines.find((machine) => machine.name === "work")!;
    expect(updated.target).toBe("https://work2.example.com");
    expect(updated.token).toBe("secret-1");
    expect(removeMachine(file, "home")).toBe(true);
    expect(removeMachine(file, "home")).toBe(false);
    expect(readMachines(file).machines.map((machine) => machine.name)).toEqual(["work"]);
  });

  it("publicMachine hides tokens and reports whether one is configured", () => {
    const withToken = publicMachine({ name: "work", kind: "url", target: "https://x.test", token: "secret" });
    expect(withToken).not.toHaveProperty("token");
    expect(withToken.configured).toBe(true);
    expect(publicMachine({ name: "home", kind: "ssh", target: "me@host" }).configured).toBe(false);
  });
});
