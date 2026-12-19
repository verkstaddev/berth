import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api } from "../api.js";
import type { DiffFile, DiffResult, ReviewNote, ReviewsDrafts, Workspace } from "../types.js";
import { Icon } from "./Icon.js";

interface DiffPanelProps {
  workspace: Workspace;
  refreshKey: string;
}

interface NoteTarget {
  filePath: string;
  side: "old" | "new";
  line: number;
}

function statusGlyph(file: DiffFile): string {
  if (file.status === "added") return "A";
  if (file.status === "deleted") return "D";
  if (file.status === "renamed") return "R";
  return "M";
}

const EMPTY_DRAFTS: ReviewsDrafts | null = null;

export function DiffPanel({ workspace, refreshKey }: DiffPanelProps) {
  const [diff, setDiff] = useState<DiffResult | null>(null);
  const [notes, setNotes] = useState<ReviewNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [target, setTarget] = useState<NoteTarget | null>(null);
  const [noteBody, setNoteBody] = useState("");
  const [drafts, setDrafts] = useState<ReviewsDrafts | null>(EMPTY_DRAFTS);
  const [draftBusy, setDraftBusy] = useState(false);
  const [sendingNotes, setSendingNotes] = useState(false);
  const [feedbackBusy, setFeedbackBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [diffResult, notesResult] = await Promise.all([
        api<DiffResult>(`/api/workspaces/${workspace.id}/diff`),
        api<{ notes: ReviewNote[] }>(`/api/workspaces/${workspace.id}/notes`),
      ]);
      setDiff(diffResult);
      setNotes(notesResult.notes);
    } catch (cause) {
      setDiff(null);
      setError(cause instanceof Error ? cause.message : "Could not load the diff");
    } finally {
      setLoading(false);
    }
  }, [workspace.id]);

  useEffect(() => {
    setLoading(true);
    setTarget(null);
    setNoteBody("");
    setDrafts(null);
    void load();
  }, [load, refreshKey]);

  const openCount = notes.filter((note) => note.status === "open").length;

  const saveNote = async (): Promise<void> => {
    if (!target || !noteBody.trim()) return;
    setError(null);
    try {
      const result = await api<{ note: ReviewNote }>(`/api/workspaces/${workspace.id}/notes`, {
        method: "POST",
        body: { filePath: target.filePath, side: target.side, line: target.line, body: noteBody.trim() },
      });
      setNotes((current) => [...current, result.note]);
      setTarget(null);
      setNoteBody("");
      setNotice("Note saved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the note");
    }
  };

  const deleteNote = async (noteId: string): Promise<void> => {
    try {
      await api(`/api/notes/${noteId}`, { method: "DELETE" });
      setNotes((current) => current.filter((note) => note.id !== noteId));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete the note");
    }
  };

  const sendNotes = async (): Promise<void> => {
    setSendingNotes(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api<{ sent: number }>(`/api/workspaces/${workspace.id}/notes/send`, { method: "POST", body: {} });
      setNotice(`Sent ${result.sent} note(s) to the agent.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send the notes");
    } finally {
      setSendingNotes(false);
    }
  };

  const loadDrafts = async (): Promise<void> => {
    setDraftBusy(true);
    setError(null);
    try {
      setDrafts(await api<ReviewsDrafts>(`/api/workspaces/${workspace.id}/review/drafts`));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not draft text from the diff");
    } finally {
      setDraftBusy(false);
    }
  };

  const copy = async (label: string, value: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(`${label} copied.`);
    } catch {
      setNotice("Clipboard is not available. Select the text and copy it manually.");
    }
  };

  const sendFeedback = async (kind: "checks" | "comments"): Promise<void> => {
    setFeedbackBusy(kind);
    setError(null);
    setNotice(null);
    try {
      await api(`/api/workspaces/${workspace.id}/review/feedback`, { method: "POST", body: { kind } });
      setNotice(kind === "checks" ? "Failing checks were sent to the agent." : "PR comments were sent to the agent.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send feedback");
    } finally {
      setFeedbackBusy(null);
    }
  };

  const lineButton = (file: DiffFile, side: "old" | "new", lineNumber: number | null, content: ReactNode): ReactNode => {
    if (lineNumber === null) return <span className="diff-ln">{content}</span>;
    const isTarget = target?.filePath === file.path && target.side === side && target.line === lineNumber;
    return (
      <button
        type="button"
        className={`diff-ln diff-ln-btn ${isTarget ? "is-target" : ""}`}
        title={`Add a note on ${side} line ${lineNumber}`}
        aria-label={`Add note at ${side} line ${lineNumber} of ${file.path}`}
        onClick={() => {
          setTarget({ filePath: file.path, side, line: lineNumber });
          setNoteBody("");
        }}
      >
        {content}
      </button>
    );
  };

  const notesAt = (file: DiffFile, side: "old" | "new", lineNumber: number | null): ReviewNote[] => {
    if (lineNumber === null) return [];
    return notes.filter((note) => note.file_path === file.path && note.line === lineNumber && (note.side === side || (side === "new" && note.side === "new")));
  };

  const editor = target && (
    <div className="note-editor">
      <div className="note-editor-head">
        Note on <code>{target.filePath}:{target.line}</code> ({target.side} line)
      </div>
      <textarea
        value={noteBody}
        onChange={(event) => setNoteBody(event.target.value)}
        placeholder="What should change on this line?"
        aria-label="Review note"
        rows={2}
        autoFocus
      />
      <div className="note-editor-actions">
        <button type="button" className="btn btn-primary btn-small" onClick={() => void saveNote()} disabled={!noteBody.trim()}>
          Add note
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={() => {
            setTarget(null);
            setNoteBody("");
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  );

  const visibleFiles = diff ? (activeFile ? diff.files.filter((file) => file.path === activeFile) : diff.files) : [];

  return (
    <div className="diff-panel">
      <div className="panel-toolbar">
        <div className="diff-summary">
          {diff && (
            <>
              <span className="diff-stat">{diff.stats.files} file(s)</span>
              <span className="diff-plus">+{diff.stats.additions}</span>
              <span className="diff-minus">−{diff.stats.deletions}</span>
            </>
          )}
        </div>
        <div className="panel-toolbar-actions">
          {openCount > 0 && (
            <button type="button" className="btn btn-primary btn-small" onClick={() => void sendNotes()} disabled={sendingNotes}>
              <Icon name="send" size={13} />
              {sendingNotes ? "Sending…" : `Send ${openCount} note${openCount === 1 ? "" : "s"} to agent`}
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-small" onClick={() => void load()}>
            <Icon name="refresh" size={13} />
            Refresh
          </button>
          <button type="button" className="btn btn-ghost btn-small" onClick={() => void loadDrafts()} disabled={draftBusy}>
            <Icon name="copy" size={13} />
            {draftBusy ? "Drafting…" : "Draft commit & PR"}
          </button>
        </div>
      </div>

      {error && (
        <div className="panel-error" role="alert">
          <Icon name="alert" size={15} />
          {error}
        </div>
      )}
      {notice && (
        <div className="panel-notice" role="status">
          <Icon name="check" size={15} />
          {notice}
        </div>
      )}

      {workspace.pr_url && (
        <div className="feedback-row">
          <span className="feedback-label">PR feedback:</span>
          <button type="button" className="btn btn-ghost btn-small" onClick={() => void sendFeedback("checks")} disabled={feedbackBusy !== null}>
            {feedbackBusy === "checks" ? "Sending…" : "Send failing checks"}
          </button>
          <button type="button" className="btn btn-ghost btn-small" onClick={() => void sendFeedback("comments")} disabled={feedbackBusy !== null}>
            {feedbackBusy === "comments" ? "Sending…" : "Send PR comments"}
          </button>
        </div>
      )}

      {drafts && (
        <div className="drafts">
          <div className="drafts-head">
            <h4>Drafts from the diff</h4>
            <span className="muted">Deterministic suggestions. Edit them before use.</span>
          </div>
          <label>
            Commit message
            <textarea value={drafts.commitMessage} onChange={(event) => setDrafts({ ...drafts, commitMessage: event.target.value })} rows={3} />
          </label>
          <button type="button" className="btn btn-ghost btn-small" onClick={() => void copy("Commit message", drafts.commitMessage)}>
            <Icon name="copy" size={12} /> Copy commit message
          </button>
          <label>
            PR title
            <input value={drafts.prTitle} onChange={(event) => setDrafts({ ...drafts, prTitle: event.target.value })} />
          </label>
          <label>
            PR description
            <textarea value={drafts.prBody} onChange={(event) => setDrafts({ ...drafts, prBody: event.target.value })} rows={8} />
          </label>
          <button type="button" className="btn btn-ghost btn-small" onClick={() => void copy("PR description", `${drafts.prTitle}\n\n${drafts.prBody}`)}>
            <Icon name="copy" size={12} /> Copy PR title and description
          </button>
        </div>
      )}

      {loading && !diff && <div className="panel-loading">Loading diff…</div>}
      {!loading && diff && diff.files.length === 0 && (
        <div className="panel-empty">
          <Icon name="diff" size={26} />
          <h3>No changes yet</h3>
          <p>When the agent edits or adds files, every change appears here against the workspace's base commit. Click a line number to leave a note.</p>
        </div>
      )}

      {diff && diff.files.length > 0 && (
        <>
          <div className="file-chips">
            <button type="button" className={`file-chip ${activeFile === null ? "is-active" : ""}`} onClick={() => setActiveFile(null)}>
              All files
            </button>
            {diff.files.map((file) => (
              <button
                key={file.path}
                type="button"
                className={`file-chip ${activeFile === file.path ? "is-active" : ""}`}
                onClick={() => setActiveFile(activeFile === file.path ? null : file.path)}
                title={file.path}
              >
                <span className={`file-status st-${file.status}`}>{statusGlyph(file)}</span>
                <span className="file-chip-path">{file.path}</span>
                {!file.binary && (
                  <span className="file-chip-stat">
                    +{file.additions} −{file.deletions}
                  </span>
                )}
              </button>
            ))}
          </div>

          <div className="diff-files">
            {visibleFiles.map((file) => (
              <section className="diff-file" key={file.path}>
                <header className="diff-file-head">
                  <span className={`file-status st-${file.status}`}>{statusGlyph(file)}</span>
                  <code>{file.path}</code>
                  {file.oldPath && <span className="muted">from {file.oldPath}</span>}
                  <span className="diff-file-count">
                    +{file.additions} −{file.deletions}
                  </span>
                </header>
                {file.binary && <div className="diff-binary">Binary file. No text diff is shown.</div>}
                {file.hunks.map((hunk, hunkIndex) => (
                  <div className="diff-hunk" key={`${file.path}-${hunkIndex}`}>
                    <div className="diff-hunk-head">{hunk.header}</div>
                    <div className="diff-lines">
                      {hunk.lines.map((line, lineIndex) => {
                        const notesHere: ReactNode[] = [];
                        if (line.type !== "add" && line.oldLine !== null) {
                          for (const note of notesAt(file, "old", line.oldLine)) {
                            notesHere.push(
                              <InlineNote key={`old-${note.id}`} note={note} onDelete={deleteNote} />,
                            );
                          }
                          if (target?.filePath === file.path && target.side === "old" && target.line === line.oldLine) notesHere.push(<div key="old-editor">{editor}</div>);
                        }
                        if (line.type !== "del" && line.newLine !== null) {
                          for (const note of notesAt(file, "new", line.newLine)) {
                            notesHere.push(
                              <InlineNote key={`new-${note.id}`} note={note} onDelete={deleteNote} />,
                            );
                          }
                          if (target?.filePath === file.path && target.side === "new" && target.line === line.newLine) notesHere.push(<div key="new-editor">{editor}</div>);
                        }
                        return (
                          <div key={`${lineIndex}-${line.oldLine ?? "x"}-${line.newLine ?? "x"}`}>
                            <div className={`diff-line dl-${line.type}`}>
                              {line.type === "del" ? lineButton(file, "old", line.oldLine, line.oldLine ?? "") : lineButton(file, "new", line.newLine, line.newLine ?? "")}
                              {line.type === "add" ? <span className="diff-ln">{"".padStart((line.oldLine ?? "").toString().length, " ")}</span> : <span className="diff-ln"></span>}
                              <span className="diff-marker">{line.type === "add" ? "+" : line.type === "del" ? "−" : " "}</span>
                              <code className="diff-content">{line.content || " "}</code>
                            </div>
                            {notesHere}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
                {notesAt(file, "new", null).length > 0 && <div />}
              </section>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function InlineNote({ note, onDelete }: { note: ReviewNote; onDelete: (id: string) => Promise<void> }) {
  return (
    <div className={`review-note-note ${note.status === "sent" ? "is-sent" : ""}`}>
      <div className="review-note-body">
        <span className="review-note-tag">{note.status === "sent" ? "Sent" : "Note"}</span>
        {note.body}
      </div>
      {note.status === "open" && (
        <button type="button" className="icon-btn" aria-label="Delete note" title="Delete note" onClick={() => void onDelete(note.id)}>
          <Icon name="trash" size={13} />
        </button>
      )}
    </div>
  );
}
