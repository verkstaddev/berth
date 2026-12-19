import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { api } from "../api.js";
import { clampRatio, isClosedState, stateLabel } from "../lib/format.js";
import {
  TAB_KINDS,
  TAB_TITLES,
  closePane,
  closeTab,
  defaultLayout,
  listPanes,
  openTab,
  parseStoredLayout,
  setActiveTab,
  setSplitRatio,
  splitPane,
  type LayoutNode,
  type PaneNode,
  type TabKind,
} from "../lib/layout.js";
import type { Workspace, WorkspaceDetail, SessionDetail, AgentConfig, ReviewsDrafts } from "../types.js";
import { BrowserPanel } from "./BrowserPanel.js";
import { ChatPanel } from "./ChatPanel.js";
import { DiffPanel } from "./DiffPanel.js";
import { FilesPanel } from "./FilesPanel.js";
import { Icon } from "./Icon.js";
import { TerminalPanel } from "./TerminalPanel.js";

interface WorkspaceViewProps {
  workspace: Workspace;
  agents: AgentConfig[];
  connectionLabel: string;
  onWorkspaceUpdated: (workspace: Workspace) => void;
  onBack: () => void;
}

export function WorkspaceView({ workspace, agents, connectionLabel, onWorkspaceUpdated, onBack }: WorkspaceViewProps) {
  const [layout, setLayout] = useState<LayoutNode>(() => {
    try {
      return parseStoredLayout(localStorage.getItem(`berth.layout.${workspace.id}`));
    } catch {
      return defaultLayout();
    }
  });
  const [data, setData] = useState<WorkspaceDetail | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [session, setSession] = useState<SessionDetail | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [agentId, setAgentId] = useState(workspace.agent_config_id);
  const [injected, setInjected] = useState<{ text: string; nonce: number; paneId: string } | null>(null);
  const [addMenu, setAddMenu] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [prOpen, setPrOpen] = useState(false);
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prCommit, setPrCommit] = useState("");
  const [prLoading, setPrLoading] = useState(false);
  const [prSubmitting, setPrSubmitting] = useState(false);
  const [prError, setPrError] = useState<string | null>(null);
  const noticeTimer = useRef<number | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(`berth.layout.${workspace.id}`, JSON.stringify(layout));
    } catch {
      // Layout persistence is optional.
    }
  }, [layout, workspace.id]);

  useEffect(() => {
    setAgentId(workspace.agent_config_id);
    setSelectedSessionId(null);
    setInjected(null);
    setError(null);
    setNotice(null);
  }, [workspace.id, workspace.agent_config_id]);

  useEffect(() => {
    return () => {
      if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    };
  }, []);

  const flash = (message: string): void => {
    setNotice(message);
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 7000);
  };

  const loadDetail = useCallback(async (): Promise<WorkspaceDetail | null> => {
    try {
      const result = await api<WorkspaceDetail>(`/api/workspaces/${workspace.id}`);
      setData(result);
      return result;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load the workspace");
      return null;
    }
  }, [workspace.id]);

  const activeSessionId = selectedSessionId ?? (data?.sessions.length ? data.sessions[data.sessions.length - 1]!.id : null);

  const fetchSession = useCallback(async (sessionId: string): Promise<SessionDetail | null> => {
    try {
      const result = await api<SessionDetail>(`/api/sessions/${sessionId}`);
      setSession(result);
      return result;
    } catch (cause) {
      if (cause instanceof Error && /not found/i.test(cause.message)) setSession(null);
      return null;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const sessionId = selectedSessionId;
    void loadDetail().then((detail) => {
      if (cancelled || !detail) return;
      // Refresh the open conversation too: orchestrator reports and review feedback
      // can add messages without the workspace changing state.
      const target = sessionId ?? detail.sessions[detail.sessions.length - 1]?.id;
      if (target) void fetchSession(target);
    });
    return () => {
      cancelled = true;
    };
  }, [loadDetail, workspace.updated_at, workspace.state, selectedSessionId, fetchSession]);

  useEffect(() => {
    setSession(null);
    if (!activeSessionId) return;
    setSessionLoading(true);
    void fetchSession(activeSessionId).finally(() => setSessionLoading(false));
  }, [activeSessionId, fetchSession]);

  const running = Boolean(session?.running) || workspace.state === "working";
  useEffect(() => {
    if (!activeSessionId) return undefined;
    if (!running) return undefined;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void fetchSession(activeSessionId).then((result) => {
        if (cancelled || !result) return;
        if (!result.running) {
          void loadDetail().then((detail) => {
            if (detail) onWorkspaceUpdated(detail.workspace);
          });
        }
      });
    }, 650);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeSessionId, running, fetchSession, loadDetail, onWorkspaceUpdated]);

  const firstPane = listPanes(layout)[0];
  const paneCount = listPanes(layout).length;

  const injectPrompt = useCallback(
    (text: string) => {
      setLayout((current) => {
        const pane = listPanes(current)[0];
        return pane ? openTab(current, pane.id, "chat") : current;
      });
      const paneId = firstPane?.id ?? "pane-1";
      setInjected((current) => ({ text, nonce: (current?.nonce ?? 0) + 1, paneId }));
      setAddMenu(null);
    },
    [firstPane?.id],
  );

  const send = async (content: string, attachmentsList: string[]): Promise<void> => {
    setError(null);
    const result = await api<{ session: { id: string } }>(`/api/workspaces/${workspace.id}/messages`, {
      method: "POST",
      body: { content, attachments: attachmentsList, agentConfigId: agentId },
    });
    setSelectedSessionId(result.session.id);
    await Promise.all([loadDetail(), fetchSession(result.session.id)]);
    setSessionLoading(false);
  };

  const stop = async (): Promise<void> => {
    setError(null);
    setBusy("stop");
    try {
      const result = await api<{ workspace: Workspace }>(`/api/workspaces/${workspace.id}/stop`, { method: "POST", body: {} });
      onWorkspaceUpdated(result.workspace);
      flash("Agent stopped.");
      await loadDetail();
      if (activeSessionId) await fetchSession(activeSessionId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not stop the agent");
    } finally {
      setBusy(null);
    }
  };

  const keep = async (mode: "merge" | "branch"): Promise<void> => {
    setBusy(mode);
    setError(null);
    setNotice(null);
    try {
      const result = await api<{ workspace: Workspace; result: { note: string } }>(`/api/workspaces/${workspace.id}/keep`, {
        method: "POST",
        body: { mode },
      });
      onWorkspaceUpdated(result.workspace);
      flash(result.result.note);
      await loadDetail();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not keep the workspace");
    } finally {
      setBusy(null);
    }
  };

  const drop = async (): Promise<void> => {
    if (!window.confirm(`Drop "${workspace.title}"? This removes the worktree and deletes branch ${workspace.branch}. Uncommitted work is lost.`)) return;
    setBusy("drop");
    setError(null);
    setNotice(null);
    try {
      const result = await api<{ workspace: Workspace }>(`/api/workspaces/${workspace.id}/drop`, { method: "POST", body: {} });
      onWorkspaceUpdated(result.workspace);
      flash("Workspace dropped. The worktree and branch were removed.");
      await loadDetail();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not drop the workspace");
    } finally {
      setBusy(null);
    }
  };

  const openPrDialog = async (): Promise<void> => {
    setPrOpen(true);
    setPrError(null);
    setPrLoading(true);
    try {
      const drafts = await api<ReviewsDrafts>(`/api/workspaces/${workspace.id}/review/drafts`);
      setPrTitle(drafts.prTitle);
      setPrBody(drafts.prBody);
      setPrCommit(drafts.commitMessage);
    } catch (cause) {
      setPrError(cause instanceof Error ? cause.message : "Could not draft PR text");
    } finally {
      setPrLoading(false);
    }
  };

  const submitPr = async (): Promise<void> => {
    setPrSubmitting(true);
    setPrError(null);
    try {
      const result = await api<{ url: string; number: number; workspace: Workspace }>(`/api/workspaces/${workspace.id}/pr`, {
        method: "POST",
        body: { title: prTitle, body: prBody, commitMessage: prCommit },
      });
      onWorkspaceUpdated(result.workspace);
      setPrOpen(false);
      flash(`Pull request #${result.number} opened: ${result.url}`);
      await loadDetail();
    } catch (cause) {
      setPrError(cause instanceof Error ? cause.message : "Could not open the pull request");
    } finally {
      setPrSubmitting(false);
    }
  };

  const startResize = (event: ReactPointerEvent<HTMLDivElement>, splitId: string): void => {
    event.preventDefault();
    const container = event.currentTarget.parentElement;
    if (!container) return;
    const direction = container.classList.contains("split-row") ? "row" : "col";
    const rect = container.getBoundingClientRect();
    const move = (moveEvent: PointerEvent): void => {
      const ratio = direction === "row" ? (moveEvent.clientX - rect.left) / rect.width : (moveEvent.clientY - rect.top) / rect.height;
      setLayout((current) => setSplitRatio(current, splitId, clampRatio(ratio)));
    };
    const up = (): void => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const renderTab = (pane: PaneNode, kind: TabKind): ReactNode => {
    switch (kind) {
      case "chat":
        return (
          <ChatPanel
            workspace={data?.workspace ?? workspace}
            agents={agents}
            agentId={agentId}
            onAgentChange={setAgentId}
            detail={session}
            loading={sessionLoading && !session}
            onSend={send}
            onStop={stop}
            injected={injected && injected.paneId === pane.id ? injected : null}
            onInjectedConsumed={() => setInjected(null)}
          />
        );
      case "terminal":
        return <TerminalPanel sessionId={activeSessionId} sessionTitle={session?.session.title} />;
      case "diff":
        return isClosedState(workspace.state) ? (
          <ClosedPanel kind="diff" state={workspace.state} />
        ) : (
          <DiffPanel workspace={workspace} refreshKey={`${workspace.state}|${workspace.updated_at}|${data?.sessions.length ?? 0}`} />
        );
      case "files":
        return isClosedState(workspace.state) ? (
          <ClosedPanel kind="files" state={workspace.state} />
        ) : (
          <FilesPanel key={`${workspace.state === "kept" || workspace.state === "dropped" ? "closed" : "open"}`} workspaceId={workspace.id} onInsertPrompt={injectPrompt} />
        );
      case "browser":
        return <BrowserPanel onInsertPrompt={injectPrompt} />;
      default:
        return null;
    }
  };

  const renderPane = (pane: PaneNode): ReactNode => {
    const active = pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? pane.tabs[0];
    const activeKind = active?.kind ?? "chat";
    return (
      <div className="pane" key={pane.id}>
        <div className="tab-bar" role="tablist" aria-label="Pane tabs">
          {pane.tabs.map((tab) => (
            <div key={tab.id} className={`tab ${active?.id === tab.id ? "is-active" : ""}`}>
              <button
                type="button"
                role="tab"
                aria-selected={active?.id === tab.id}
                className="tab-main"
                onClick={() => setLayout((current) => setActiveTab(current, pane.id, tab.id))}
              >
                <Icon name={tab.kind} size={13} />
                {TAB_TITLES[tab.kind]}
              </button>
              {pane.tabs.length > 1 && (
                <button
                  type="button"
                  className="tab-x"
                  aria-label={`Close ${TAB_TITLES[tab.kind]} tab`}
                  onClick={() => setLayout((current) => closeTab(current, pane.id, tab.id))}
                >
                  <Icon name="x" size={11} />
                </button>
              )}
            </div>
          ))}
          <div className="tab-spacer" />
          <div className="tab-add-wrap" onClick={(event) => event.stopPropagation()}>
            <button
              type="button"
              className="icon-btn tab-add"
              aria-label="Add a tab"
              title="Add a tab or split this pane"
              aria-expanded={addMenu === pane.id}
              onClick={() => setAddMenu(addMenu === pane.id ? null : pane.id)}
            >
              <Icon name="plus" size={14} />
            </button>
            {addMenu === pane.id && (
              <div
                className="tab-menu"
                role="menu"
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setAddMenu(null);
                    return;
                  }
                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                  event.preventDefault();
                  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
                  const current = items.indexOf(document.activeElement as HTMLElement);
                  const next = event.key === "ArrowDown" ? (current + 1) % items.length : (current - 1 + items.length) % items.length;
                  items[next]?.focus();
                }}
              >
                <div className="tab-menu-label">Open in this pane</div>
                {TAB_KINDS.map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setLayout((current) => openTab(current, pane.id, kind));
                      setAddMenu(null);
                    }}
                  >
                    <Icon name={kind} size={13} />
                    {TAB_TITLES[kind]}
                  </button>
                ))}
                <div className="tab-menu-sep" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setLayout((current) => splitPane(current, pane.id, activeKind, "row"));
                    setAddMenu(null);
                  }}
                >
                  <Icon name="split" size={13} />
                  Split right with {TAB_TITLES[activeKind]}
                </button>
              </div>
            )}
          </div>
          {paneCount > 1 && (
            <button type="button" className="icon-btn" aria-label="Close pane" title="Close pane" onClick={() => setLayout((current) => closePane(current, pane.id))}>
              <Icon name="x" size={13} />
            </button>
          )}
        </div>
        <div className="pane-body" role="tabpanel" data-tab={activeKind}>
          {active ? (
            <>
              {pane.tabs.some((tab) => tab.kind === "chat") && (
                <div className={`pane-tab-view ${activeKind === "chat" ? "" : "is-hidden"}`}>{renderTab(pane, "chat")}</div>
              )}
              {activeKind !== "chat" && <div className="pane-tab-view">{renderTab(pane, activeKind)}</div>}
            </>
          ) : null}
        </div>
      </div>
    );
  };

  const renderNode = (node: LayoutNode): ReactNode => {
    if (node.type === "pane") return renderPane(node);
    return (
      <div className={`pane-split split-${node.direction}`}>
        <div className="pane-slot" style={{ flexBasis: `${node.ratio * 100}%` }}>
          {renderNode(node.first)}
        </div>
        <div
          className={`pane-resizer resizer-${node.direction}`}
          role="separator"
          tabIndex={0}
          aria-valuemin={10}
          aria-valuemax={90}
          aria-valuenow={Math.round(node.ratio * 100)}
          aria-orientation={node.direction === "row" ? "vertical" : "horizontal"}
          aria-label="Resize panes"
          onPointerDown={(event) => startResize(event, node.id)}
          onKeyDown={(event) => {
            const decrease = node.direction === "row" ? "ArrowLeft" : "ArrowUp";
            const increase = node.direction === "row" ? "ArrowRight" : "ArrowDown";
            if (event.key !== decrease && event.key !== increase) return;
            event.preventDefault();
            const delta = event.key === increase ? 0.05 : -0.05;
            const next = Math.min(0.9, Math.max(0.1, Number((node.ratio + delta).toFixed(2))));
            setLayout((current) => setSplitRatio(current, node.id, next));
          }}
        />
        <div className="pane-slot" style={{ flexBasis: `${(1 - node.ratio) * 100}%` }}>
          {renderNode(node.second)}
        </div>
      </div>
    );
  };

  useEffect(() => {
    if (!prOpen) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !prSubmitting) setPrOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [prOpen, prSubmitting]);

  const closed = isClosedState(workspace.state);
  return (
    <div className="workspace-view">
      <header className="workspace-header">
        <div className="workspace-heading">
          <button type="button" className="btn btn-ghost btn-small back-btn" onClick={onBack}>
            ← Fleet
          </button>
          <div className="workspace-title-wrap">
            <h1 title={workspace.title}>{workspace.title}</h1>
            <div className="workspace-meta">
              <span className={`state-badge state-${workspace.state}`}>
                <span className="state-dot" />
                {stateLabel(workspace.state)}
              </span>
              <span className="meta-pill" title={`Branch ${workspace.branch} into ${workspace.base_branch}`}>
                <Icon name="branch" size={12} />
                {workspace.branch}
              </span>
              <span className="meta-pill" title="Machine that runs this workspace">
                <Icon name="server" size={12} />
                {connectionLabel}
              </span>
              <span className="meta-pill meta-project">{workspace.project_name}</span>
              {workspace.parent_id && <span className="meta-pill">worker</span>}
              {workspace.child_count > 0 && <span className="meta-pill">coordinator · {workspace.child_count} worker(s)</span>}
              {workspace.pr_url && (
                <a className="meta-pill pr-pill" href={workspace.pr_url} target="_blank" rel="noreferrer">
                  <Icon name="external" size={12} />
                  PR #{workspace.pr_number ?? ""}
                </a>
              )}
            </div>
          </div>
        </div>
        <div className="workspace-actions">
          {workspace.state === "working" && (
            <button type="button" className="btn btn-ghost btn-small" onClick={() => void stop()} disabled={busy !== null}>
              <Icon name="stop" size={13} /> Stop
            </button>
          )}
          {!closed && (
            <>
              <button type="button" className="btn btn-ghost btn-small" onClick={() => void openPrDialog()} disabled={busy !== null || workspace.state === "working"}>
                <Icon name="external" size={13} /> Open PR
              </button>
              <button type="button" className="btn btn-ghost btn-small" onClick={() => void keep("branch")} disabled={busy !== null}>
                <Icon name="branch" size={13} /> Keep branch
              </button>
              <button type="button" className="btn btn-primary btn-small" onClick={() => void keep("merge")} disabled={busy !== null}>
                <Icon name="check" size={13} /> {busy === "merge" ? "Merging…" : "Keep & merge"}
              </button>
              <button type="button" className="btn btn-danger btn-small" onClick={() => void drop()} disabled={busy !== null}>
                <Icon name="trash" size={13} /> {busy === "drop" ? "Dropping…" : "Drop"}
              </button>
            </>
          )}
        </div>
      </header>

      {workspace.state === "needs_input" && (
        <div className="workspace-alert" role="status">
          <Icon name="alert" size={16} />
          <span>
            <strong>Needs you:</strong> {workspace.needs_reason ?? "The agent is waiting for input."}
          </span>
        </div>
      )}
      {error && (
        <div className="workspace-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{error}</span>
          <button type="button" className="icon-btn" aria-label="Dismiss error" onClick={() => setError(null)}>
            <Icon name="x" size={13} />
          </button>
        </div>
      )}
      {notice && (
        <div className="workspace-notice" role="status">
          <Icon name="check" size={16} />
          <span>{notice}</span>
          <button type="button" className="icon-btn" aria-label="Dismiss notice" onClick={() => setNotice(null)}>
            <Icon name="x" size={13} />
          </button>
        </div>
      )}

      <div className="workspace-body" onClick={() => { if (addMenu) setAddMenu(null); }}>
        {renderNode(layout)}
      </div>

      {prOpen && (
        <div className="modal-backdrop" onMouseDown={() => !prSubmitting && setPrOpen(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Open pull request" onMouseDown={(event) => event.stopPropagation()}>
            <div className="modal-head">
              <h2>Open a pull request</h2>
              <button type="button" className="icon-btn" aria-label="Close dialog" onClick={() => setPrOpen(false)} disabled={prSubmitting}>
                <Icon name="x" size={16} />
              </button>
            </div>
            <p className="modal-sub">
              Pending changes are committed on <code>{workspace.branch}</code>, the branch is pushed, and a PR is opened into <code>{workspace.base_branch}</code>.
              This needs a GitHub token in Settings and a GitHub origin remote.
            </p>
            {prLoading ? (
              <div className="panel-loading">Drafting title and description from the diff…</div>
            ) : (
              <>
                <label>
                  Commit message
                  <textarea value={prCommit} onChange={(event) => setPrCommit(event.target.value)} rows={3} />
                </label>
                <label>
                  PR title
                  <input value={prTitle} onChange={(event) => setPrTitle(event.target.value)} />
                </label>
                <label>
                  PR description
                  <textarea value={prBody} onChange={(event) => setPrBody(event.target.value)} rows={9} />
                </label>
              </>
            )}
            {prError && <div className="form-error" role="alert">{prError}</div>}
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setPrOpen(false)} disabled={prSubmitting}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={() => void submitPr()} disabled={prSubmitting || prLoading || !prTitle.trim()}>
                <Icon name="external" size={14} />
                {prSubmitting ? "Opening…" : "Open pull request"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ClosedPanel({ kind, state }: { kind: "diff" | "files"; state: string }) {
  return (
    <div className="panel-empty">
      <Icon name={kind === "diff" ? "diff" : "files"} size={26} />
      <h3>This workspace is {state}</h3>
      <p>{state === "kept" ? "The work was merged (or its branch was kept) and the worktree was removed." : "The worktree and branch were dropped."} Chat history and raw output stay available.</p>
    </div>
  );
}
