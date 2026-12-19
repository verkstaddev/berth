import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, fetchBlobUrl } from "../api.js";
import { formatBytes, isImageFile, isMarkdownFile, isPdfFile, isTextFile } from "../lib/format.js";
import { renderMarkdown } from "../lib/markdown.js";
import type { FileEntry } from "../types.js";
import { Icon } from "./Icon.js";

interface FilesPanelProps {
  workspaceId: string;
  onInsertPrompt: (text: string) => void;
}

interface PreviewState {
  path: string;
  url: string;
  type: string;
  text: string | null;
  size: number;
}

export function FilesPanel({ workspaceId, onInsertPrompt }: FilesPanelProps) {
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [filter, setFilter] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const blobRef = useRef<string | null>(null);

  const releaseBlob = (): void => {
    if (blobRef.current) URL.revokeObjectURL(blobRef.current);
    blobRef.current = null;
  };

  const loadFiles = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api<{ files: FileEntry[] }>(`/api/workspaces/${workspaceId}/files`);
      setFiles(result.files);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not list files");
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    releaseBlob();
    setPreview(null);
    setSelected(null);
    setFilter("");
    setCollapsed(new Set());
    void loadFiles();
    return releaseBlob;
  }, [loadFiles]);

  const visibleFiles = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const hiddenPrefixes: string[] = [];
    const output: FileEntry[] = [];
    for (const entry of files) {
      if (hiddenPrefixes.some((prefix) => entry.path === prefix || entry.path.startsWith(`${prefix}/`))) continue;
      if (collapsed.has(entry.path)) hiddenPrefixes.push(entry.path);
      if (needle && !entry.path.toLowerCase().includes(needle)) continue;
      output.push(entry);
    }
    return output;
  }, [files, filter, collapsed]);

  const openSeq = useRef(0);

  const openFile = async (entry: FileEntry): Promise<void> => {
    if (entry.type === "dir") {
      setCollapsed((current) => {
        const next = new Set(current);
        if (next.has(entry.path)) next.delete(entry.path);
        else next.add(entry.path);
        return next;
      });
      return;
    }
    const seq = ++openSeq.current;
    setSelected(entry.path);
    setPreviewLoading(true);
    setError(null);
    releaseBlob();
    setPreview(null);
    try {
      const result = await fetchBlobUrl(`/api/workspaces/${workspaceId}/files/raw?path=${encodeURIComponent(entry.path)}`);
      if (seq !== openSeq.current) {
        if (result.url.startsWith("blob:")) URL.revokeObjectURL(result.url);
        return;
      }
      blobRef.current = result.url;
      setPreview({ path: entry.path, url: result.url, type: result.type, text: result.text, size: entry.size });
    } catch (cause) {
      if (seq === openSeq.current) setError(cause instanceof Error ? cause.message : "Could not open the file");
    } finally {
      if (seq === openSeq.current) setPreviewLoading(false);
    }
  };

  const addToPrompt = (): void => {
    if (selected) onInsertPrompt(`@${selected} `);
  };

  const renderPreview = (): ReactNode => {
    if (!preview) return null;
    if (isMarkdownFile(preview.path) && preview.text !== null) {
      return <div className="md file-markdown" data-testid="markdown-preview" dangerouslySetInnerHTML={{ __html: renderMarkdown(preview.text) }} />;
    }
    if (isPdfFile(preview.path) || preview.type === "application/pdf") {
      return <iframe className="file-pdf" src={preview.url} title={`PDF preview of ${preview.path}`} sandbox="" data-testid="pdf-preview" />;
    }
    if (isImageFile(preview.path) || preview.type.startsWith("image/")) {
      return <img className="file-image" src={preview.url} alt={`Preview of ${preview.path}`} data-testid="image-preview" />;
    }
    if (isTextFile(preview.path) || preview.text !== null) {
      return <pre className="file-code" data-testid="text-preview">{preview.text ?? ""}</pre>;
    }
    return (
      <div className="file-unknown">
        <Icon name="files" size={24} />
        <p>No inline preview for this file type ({preview.type || "unknown"}).</p>
        <a className="btn btn-ghost btn-small" href={preview.url} download={preview.path.split(/[\\/]/).pop()}>
          Download {preview.path.split(/[\\/]/).pop()}
        </a>
      </div>
    );
  };

  return (
    <div className="files-panel">
      <div className="file-tree">
        <div className="file-tree-head">
          <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter files…" aria-label="Filter files" />
          <button type="button" className="icon-btn" title="Refresh files" aria-label="Refresh files" onClick={() => void loadFiles()}>
            <Icon name="refresh" size={14} />
          </button>
        </div>
        {loading && <div className="empty-hint">Loading files…</div>}
        {!loading && files.length === 0 && <div className="empty-hint">This worktree is empty or the folder is unavailable.</div>}
        {!loading && files.length > 0 && visibleFiles.length === 0 && <div className="empty-hint">No file matches “{filter}”.</div>}
        <div className="file-list" role="tree" aria-label="Workspace files">
          {visibleFiles.map((entry) => {
            const depth = entry.path.split("/").length - 1;
            const isDir = entry.type === "dir";
            return (
              <button
                key={entry.path}
                type="button"
                role="treeitem"
                aria-expanded={isDir ? !collapsed.has(entry.path) : undefined}
                aria-selected={selected === entry.path}
                className={`file-item ${selected === entry.path ? "is-selected" : ""} ${isDir ? "is-dir" : ""}`}
                style={{ paddingLeft: `${10 + depth * 14}px` }}
                draggable={!isDir}
                onDragStart={(event) => {
                  if (isDir) return;
                  event.dataTransfer.setData("application/x-berth-file", entry.path);
                  event.dataTransfer.setData("text/plain", entry.path);
                  event.dataTransfer.effectAllowed = "copy";
                }}
                onClick={() => void openFile(entry)}
                title={isDir ? entry.path : `${entry.path} (${formatBytes(entry.size)})`}
              >
                <span className="file-item-icon">
                  <Icon name={isDir ? "files" : "diff"} size={13} />
                </span>
                <span className="file-item-name">{entry.path.split("/").pop()}</span>
                {!isDir && <span className="file-item-size">{formatBytes(entry.size)}</span>}
              </button>
            );
          })}
        </div>
      </div>
      <div className="file-preview">
        {error && (
          <div className="panel-error" role="alert">
            <Icon name="alert" size={15} />
            {error}
          </div>
        )}
        {!selected && (
          <div className="panel-empty">
            <Icon name="files" size={26} />
            <h3>Browse the worktree</h3>
            <p>Pick a file to preview Markdown, images, PDFs and source code. Drag a file into the chat box, or select it and add it to the prompt.</p>
          </div>
        )}
        {selected && (
          <>
            <div className="file-preview-bar">
              <code title={selected}>{selected}</code>
              {preview && <span className="muted">{formatBytes(preview.size)}</span>}
              <button type="button" className="btn btn-ghost btn-small" onClick={addToPrompt}>
                <Icon name="plus" size={12} /> Add to prompt
              </button>
            </div>
            {previewLoading && <div className="panel-loading">Opening file…</div>}
            <div className={`file-preview-body ${isPdfFile(selected) ? "is-pdf" : ""}`}>{renderPreview()}</div>
          </>
        )}
      </div>
    </div>
  );
}
