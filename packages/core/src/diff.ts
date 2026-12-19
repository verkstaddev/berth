import type { DiffFile, DiffHunk, DiffLine } from "./types.js";

/** Decode a git C-quoted path, including octal byte escapes for non-ASCII names. */
function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)) return trimmed;
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index]!;
    if (character !== "\\") {
      bytes.push(...Buffer.from(character, "utf8"));
      continue;
    }
    const next = inner[index + 1];
    if (next === undefined) {
      bytes.push(0x5c);
      break;
    }
    if (/[0-7]/.test(next)) {
      let octal = "";
      let cursor = index + 1;
      while (cursor < inner.length && octal.length < 3 && /[0-7]/.test(inner[cursor]!)) {
        octal += inner[cursor];
        cursor += 1;
      }
      bytes.push(parseInt(octal, 8) & 0xff);
      index = cursor - 1;
      continue;
    }
    const simple: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
    if (simple[next] !== undefined) {
      bytes.push(simple[next]!);
      index += 1;
      continue;
    }
    bytes.push(...Buffer.from(next, "utf8"));
    index += 1;
  }
  return Buffer.from(bytes).toString("utf8");
}

function cleanPath(raw: string): string | null {
  let value = unquoteGitPath(raw);
  // Git appends a tab and timestamp in some diff formats.
  value = value.split("\t")[0] ?? value;
  if (value === "/dev/null") return null;
  if (value.startsWith("a/") || value.startsWith("b/")) value = value.slice(2);
  return value;
}

/**
 * Extract both paths from the `diff --git a/... b/...` header. This keeps
 * binary and mode-only changes, which have no `---`/`+++` lines, in the diff.
 */
function parseDiffGitHeader(rest: string): { oldPath: string | null; newPath: string | null } {
  let left = "";
  let right = "";
  if (rest.startsWith('"')) {
    let index = 1;
    let escaped = false;
    for (; index < rest.length; index += 1) {
      const character = rest[index];
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        break;
      }
    }
    left = rest.slice(0, index + 1);
    right = rest.slice(index + 1).trim();
  } else {
    let index = rest.indexOf(" b/");
    const lastIndex = rest.lastIndexOf(" b/");
    if (index !== -1 && lastIndex !== index && rest.slice(2, lastIndex) === rest.slice(lastIndex + 3)) index = lastIndex;
    left = index === -1 ? rest : rest.slice(0, index);
    right = index === -1 ? "" : rest.slice(index + 1);
  }
  return { oldPath: cleanPath(left), newPath: right ? cleanPath(right) : null };
}

function parseHunkHeader(header: string): { oldStart: number; oldLines: number; newStart: number; newLines: number; rest: string } | null {
  const match = header.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
  if (!match) return null;
  return {
    oldStart: Number(match[1]),
    oldLines: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newLines: match[4] === undefined ? 1 : Number(match[4]),
    rest: (match[5] ?? "").trim(),
  };
}

/**
 * Parse a unified git diff into files, hunks and line numbers.
 * Line numbers are 1-based. Added lines have a newLine, deleted lines an oldLine.
 */
export function parseUnifiedDiff(patch: string): DiffFile[] {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldCursor = 0;
  let newCursor = 0;

  const finishFile = (): void => {
    if (file) files.push(file);
    file = null;
    hunk = null;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      finishFile();
      const header = parseDiffGitHeader(line.slice("diff --git ".length).trim());
      file = {
        path: header.newPath ?? header.oldPath ?? "",
        oldPath: header.oldPath && header.oldPath !== header.newPath ? header.oldPath : null,
        status: "modified",
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      continue;
    }
    if (!file) {
      if (line.startsWith("--- ") || line.startsWith("+++ ")) {
        // A bare unified diff without a `diff --git` header.
        file = { path: "", oldPath: null, status: "modified", binary: false, additions: 0, deletions: 0, hunks: [] };
      } else {
        continue;
      }
    }
    if (line.startsWith("new file mode")) {
      file.status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      file.status = "deleted";
      continue;
    }
    if (line.startsWith("rename from ")) {
      file.oldPath = unquoteGitPath(line.slice("rename from ".length));
      file.status = "renamed";
      continue;
    }
    if (line.startsWith("rename to ")) {
      file.path = unquoteGitPath(line.slice("rename to ".length));
      file.status = "renamed";
      continue;
    }
    if (line.startsWith("--- ")) {
      const oldPath = cleanPath(line.slice(4));
      if (file.path === "" || oldPath !== null) file.oldPath = oldPath;
      if (oldPath === null && file.status === "modified") file.status = "added";
      continue;
    }
    if (line.startsWith("+++ ")) {
      const newPath = cleanPath(line.slice(4));
      if (newPath === null) {
        file.status = "deleted";
      } else {
        file.path = newPath;
      }
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      file.binary = true;
      continue;
    }
    if (line.startsWith("@@ ")) {
      const header = parseHunkHeader(line);
      if (header) {
        hunk = {
          header: line,
          oldStart: header.oldStart,
          oldLines: header.oldLines,
          newStart: header.newStart,
          newLines: header.newLines,
          lines: [],
        };
        file.hunks.push(hunk);
        oldCursor = header.oldStart;
        newCursor = header.newStart;
      }
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith("\\ No newline at end of file")) continue;
    const marker = line[0];
    const content = line.slice(1);
    let entry: DiffLine | null = null;
    if (marker === "+") {
      entry = { type: "add", content, oldLine: null, newLine: newCursor };
      newCursor += 1;
      file.additions += 1;
    } else if (marker === "-") {
      entry = { type: "del", content, oldLine: oldCursor, newLine: null };
      oldCursor += 1;
      file.deletions += 1;
    } else if (marker === " ") {
      entry = { type: "context", content, oldLine: oldCursor, newLine: newCursor };
      oldCursor += 1;
      newCursor += 1;
    } else if (line !== "") {
      // A trailing newline at the end of the patch yields an empty line. It is
      // not hunk content: empty context lines in a real diff start with a space.
      hunk = null;
    }
    if (entry && hunk) hunk.lines.push(entry);
  }
  finishFile();

  for (const entry of files) {
    if (!entry.path && entry.oldPath) entry.path = entry.oldPath;
    if (entry.oldPath === entry.path) entry.oldPath = null;
    if (entry.status === "added") entry.oldPath = null;
    if (entry.status === "deleted") entry.oldPath = entry.oldPath ?? entry.path;
  }
  return files.filter((entry) => entry.path !== "");
}

export interface DiffStats {
  files: number;
  additions: number;
  deletions: number;
}

export function diffStats(files: DiffFile[]): DiffStats {
  return files.reduce<DiffStats>(
    (sum, file) => ({
      files: sum.files + 1,
      additions: sum.additions + file.additions,
      deletions: sum.deletions + file.deletions,
    }),
    { files: 0, additions: 0, deletions: 0 },
  );
}
