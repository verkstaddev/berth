import type { DiffFile } from "./types.js";

function firstLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  return `${line.slice(0, max - 1).trimEnd()}…`;
}

function labelFor(files: DiffFile[]): string {
  if (files.length === 0) return "the workspace";
  if (files.length === 1) return files[0]?.path ?? "one file";
  return `${files.length} files`;
}

/**
 * Draft a commit subject and body from the diff. This is deterministic:
 * it uses the workspace title when present and the changed file list.
 */
export function draftCommitMessage(files: DiffFile[], workspaceTitle?: string): string {
  const title = (workspaceTitle ?? "").trim();
  const allAdded = files.length > 0 && files.every((file) => file.status === "added");
  const allDeleted = files.length > 0 && files.every((file) => file.status === "deleted");
  const verb = allAdded ? "Add" : allDeleted ? "Remove" : "Update";
  const subject = title ? firstLine(title, 72) : `${verb} ${labelFor(files)}`;
  if (files.length === 0) return subject;
  const bullets = files.slice(0, 20).map((file) => {
    const detail = file.binary ? "binary" : `+${file.additions} -${file.deletions}`;
    return `- ${file.path} (${detail})`;
  });
  if (files.length > 20) bullets.push(`- …and ${files.length - 20} more files`);
  return `${subject}\n\n${bullets.join("\n")}`;
}

export interface PRDraftInput {
  title: string;
  task?: string | null;
  branch: string;
  baseBranch: string;
  files: DiffFile[];
}

/** Draft a pull request title and Markdown body from workspace metadata and the diff. */
export function draftPullRequest(input: PRDraftInput): { title: string; body: string } {
  const { files, title, task, branch, baseBranch } = input;
  const summary = task?.trim() ? firstLine(task, 400) : `Updates ${labelFor(files)}.`;
  const rows = files.slice(0, 40).map((file) => {
    const detail = file.binary ? "binary" : `+${file.additions} / -${file.deletions}`;
    const rename = file.status === "renamed" && file.oldPath ? ` (renamed from \`${file.oldPath}\`)` : "";
    return `- \`${file.path}\` — ${file.status}${rename}, ${detail}`;
  });
  if (files.length > 40) rows.push(`- …and ${files.length - 40} more files`);
  const body = [
    "## Summary",
    summary,
    "",
    "## Changes",
    ...(rows.length > 0 ? rows : ["- No file changes detected."]),
    "",
    "## Notes",
    `- Branch \`${branch}\` into \`${baseBranch}\`.`,
    "- Tests: not run by Berth. Run the project checks before merging.",
  ].join("\n");
  return { title: firstLine(title, 72) || `Changes from ${branch}`, body };
}
