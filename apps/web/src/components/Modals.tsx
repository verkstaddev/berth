import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { api, loadConnection, saveRemoteConnection, type Connection } from "../api.js";
import { formatDateTime, formatRelative, usageDisplay } from "../lib/format.js";
import type {
  AgentConfig,
  GitHubIssue,
  GitHubPull,
  LinearIssue,
  MachineInfo,
  NewWorkspacePrefill,
  Project,
  UsageRow,
  Workspace,
} from "../types.js";
import { Icon } from "./Icon.js";

interface ModalShellProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  footer?: ReactNode;
}

export function ModalShell({ title, onClose, children, wide, footer }: ModalShellProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    const focusables = (): HTMLElement[] =>
      dialog
        ? Array.from(dialog.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'))
        : [];
    const first = focusables()[0];
    (first ?? dialog)?.focus();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !dialog) return;
      const items = focusables();
      if (items.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const firstItem = items[0]!;
      const lastItem = items[items.length - 1]!;
      if (event.shiftKey && (document.activeElement === firstItem || document.activeElement === dialog)) {
        event.preventDefault();
        lastItem.focus();
      } else if (!event.shiftKey && document.activeElement === lastItem) {
        event.preventDefault();
        firstItem.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (previous && previous.isConnected) previous.focus();
    };
    // Focus is set once per dialog mount; callers may pass a new inline onClose each render.
  }, []);
  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div ref={dialogRef} tabIndex={-1} className={`modal ${wide ? "modal-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title} onMouseDown={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button type="button" className="icon-btn" aria-label="Close dialog" onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-actions">{footer}</div>}
      </div>
    </div>
  );
}

// New workspace ---------------------------------------------------------------

interface NewWorkspaceModalProps {
  projects: Project[];
  agents: AgentConfig[];
  prefill: NewWorkspacePrefill | null;
  onClose: () => void;
  onCreated: (workspace: Workspace) => void;
}

export function NewWorkspaceModal({ projects, agents, prefill, onClose, onCreated }: NewWorkspaceModalProps) {
  const [projectId, setProjectId] = useState(
    prefill?.projectId && projects.some((project) => project.id === prefill.projectId) ? prefill.projectId : projects[0]?.id ?? "__new__",
  );
  const [repoPath, setRepoPath] = useState("");
  const [title, setTitle] = useState(prefill?.title ?? "");
  const [task, setTask] = useState(prefill?.task ?? "");
  const [agentId, setAgentId] = useState("fake-agent");
  const [baseBranch, setBaseBranch] = useState("");
  const [start, setStart] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    if (projectId === "__new__" && !repoPath.trim()) {
      setError("Enter the path to a git repository.");
      return;
    }
    if (start && !task.trim()) {
      setError("Add a task to start the agent, or uncheck “Start the agent”.");
      return;
    }
    setBusy(true);
    try {
      let targetProjectId = projectId;
      if (projectId === "__new__") {
        const result = await api<{ project: Project }>("/api/projects", { method: "POST", body: { path: repoPath.trim() } });
        targetProjectId = result.project.id;
      }
      const result = await api<{ workspace: Workspace }>("/api/workspaces", {
        method: "POST",
        body: {
          projectId: targetProjectId,
          title: title.trim() || undefined,
          task: task.trim(),
          agentConfigId: agentId,
          baseBranch: baseBranch.trim() || undefined,
          initialMessage: start ? task.trim() : undefined,
          start: false,
          source: prefill?.source,
          sourceRef: prefill?.sourceRef,
        },
      });
      onCreated(result.workspace);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create the workspace");
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell title="New workspace" onClose={onClose}>
      <form className="form-grid" onSubmit={(event) => void submit(event)}>
        <label>
          Repository
          <select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name} — {project.repo_path}
              </option>
            ))}
            <option value="__new__">+ Add a repository by path…</option>
          </select>
        </label>
        {projectId === "__new__" && (
          <label>
            Git repository path
            <input value={repoPath} onChange={(event) => setRepoPath(event.target.value)} placeholder="/path/to/your/repo" autoFocus />
          </label>
        )}
        <label>
          Title <span className="optional">(optional with a task)</span>
          <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Fix the login redirect" />
        </label>
        <label>
          Task
          <textarea value={task} onChange={(event) => setTask(event.target.value)} rows={4} placeholder="Describe what the agent should do. Leave empty to create an empty workspace." />
        </label>
        <div className="form-row">
          <label>
            Agent command
            <select value={agentId} onChange={(event) => setAgentId(event.target.value)}>
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Base branch <span className="optional">(default: current)</span>
            <input value={baseBranch} onChange={(event) => setBaseBranch(event.target.value)} placeholder="main" />
          </label>
        </div>
        <label className="check-label">
          <input type="checkbox" checked={start} onChange={(event) => setStart(event.target.checked)} />
          Start the agent now
        </label>
        <p className="form-hint">
          Berth creates a fresh worktree and branch for this workspace. Your current checkout is not changed. Commands use <code>{"{prompt}"}</code> as the
          placeholder for the task; manage commands in Settings.
        </p>
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            <Icon name="plus" size={14} />
            {busy ? "Creating…" : "Create workspace"}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

// Orchestrate -----------------------------------------------------------------

interface OrchestrateModalProps {
  projects: Project[];
  agents: AgentConfig[];
  onClose: () => void;
  onStarted: (workspaceId: string) => void;
}

export function OrchestrateModal({ projects, agents, onClose, onStarted }: OrchestrateModalProps) {
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "__new__");
  const [repoPath, setRepoPath] = useState("");
  const [task, setTask] = useState("");
  const [workers, setWorkers] = useState(2);
  const [agentId, setAgentId] = useState("fake-agent");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!task.trim()) {
      setError("Describe the task for the coordinator.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      let targetProjectId = projectId;
      if (projectId === "__new__") {
        if (!repoPath.trim()) throw new Error("Enter a git repository path.");
        const project = await api<{ project: Project }>("/api/projects", { method: "POST", body: { path: repoPath.trim() } });
        targetProjectId = project.project.id;
      }
      const result = await api<{ orchestration: { coordinator_workspace_id: string | null } }>("/api/orchestrations", {
        method: "POST",
        body: { projectId: targetProjectId, task: task.trim(), agentConfigId: agentId, maxWorkers: workers },
      });
      if (!result.orchestration.coordinator_workspace_id) throw new Error("The coordinator workspace was not created.");
      onStarted(result.orchestration.coordinator_workspace_id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start the orchestration");
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell title="Orchestrate a task" onClose={onClose}>
      <form className="form-grid" onSubmit={(event) => void submit(event)}>
        <p className="modal-sub">
          A coordinator agent reads the task, splits it into independent worker tasks, and Berth starts each worker in its own worktree. When they
          finish, the coordinator workspace gets a report with every branch and summary.
        </p>
        <label>
          Repository
          <select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name} — {project.repo_path}</option>)}
            <option value="__new__">+ Add a repository by path…</option>
          </select>
        </label>
        {projectId === "__new__" && (
          <label>
            Git repository path
            <input value={repoPath} onChange={(event) => setRepoPath(event.target.value)} placeholder="/path/to/your/repo" />
          </label>
        )}
        <label>
          Task for the coordinator
          <textarea
            value={task}
            onChange={(event) => setTask(event.target.value)}
            rows={4}
            placeholder="Example: [workers=2] Add a hello file for each platform team."
          />
        </label>
        <div className="form-row">
          <label>
            Maximum workers
            <input type="number" min={1} max={8} value={workers} onChange={(event) => setWorkers(Math.max(1, Math.min(8, Number(event.target.value) || 1)))} />
          </label>
          <label>
            Agent command
            <select value={agentId} onChange={(event) => setAgentId(event.target.value)}>
              {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </select>
          </label>
        </div>
        <p className="form-hint">
          The agent must reply with JSON in the form <code>{'{"workers":[{"title":"…","prompt":"…"}]}'}</code>. The fake demo agent does this when the
          prompt starts with “You are the coordinator”. Real agents usually follow the instruction in the coordinator prompt.
        </p>
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !task.trim()}>
            <Icon name="split" size={14} />
            {busy ? "Starting…" : "Start orchestration"}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

// Quick open ------------------------------------------------------------------

export interface QuickOpenItem {
  id: string;
  label: string;
  subtitle: string;
  state?: string;
  run: () => void;
}

interface QuickOpenProps {
  items: QuickOpenItem[];
  onClose: () => void;
}

export function QuickOpen({ items, onClose }: QuickOpenProps) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item) => `${item.label} ${item.subtitle} ${item.state ?? ""}`.toLowerCase().includes(needle));
  }, [items, query]);

  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  useEffect(() => {
    setIndex(0);
  }, [query]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  useEffect(() => {
    listRef.current?.querySelector(".quick-item.is-active")?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const choose = (item: QuickOpenItem | undefined): void => {
    if (!item) return;
    onClose();
    item.run();
  };

  return (
    <div className="modal-backdrop quick-backdrop" onMouseDown={onClose}>
      <div className="quick-open" role="dialog" aria-modal="true" aria-label="Quick open" onMouseDown={(event) => event.stopPropagation()}>
        <div className="quick-input-wrap">
          <Icon name="search" size={17} />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Jump to a workspace, page or action…"
            aria-label="Quick open search"
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setIndex((current) => Math.min(filtered.length - 1, current + 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setIndex((current) => Math.max(0, current - 1));
              } else if (event.key === "Enter") {
                event.preventDefault();
                choose(filtered[index]);
              } else if (event.key === "Escape") {
                onClose();
              }
            }}
          />
          <kbd>Esc</kbd>
        </div>
        <div className="quick-list" role="listbox" aria-label="Quick open results" ref={listRef}>
          {filtered.length === 0 && <div className="empty-hint">Nothing matches “{query}”.</div>}
          {filtered.map((item, itemIndex) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={itemIndex === index}
              className={`quick-item ${itemIndex === index ? "is-active" : ""}`}
              onMouseEnter={() => setIndex(itemIndex)}
              onClick={() => choose(item)}
            >
              <span className={`state-dot dot-${item.state ?? "action"}`} />
              <span className="quick-main">
                <strong>{item.label}</strong>
                <span>{item.subtitle}</span>
              </span>
              {item.state && <span className="quick-state">{item.state.replace("_", " ")}</span>}
            </button>
          ))}
        </div>
        <div className="quick-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> move</span>
          <span><kbd>Enter</kbd> open</span>
          <span><kbd>Ctrl</kbd> <kbd>K</kbd> anywhere</span>
        </div>
      </div>
    </div>
  );
}

// Settings --------------------------------------------------------------------

interface SettingsResponse {
  github: { configured: boolean };
  linear: { configured: boolean };
  home: string;
  idleTimeoutSec: number;
  version: string;
}

interface SettingsModalProps {
  onClose: () => void;
  onSaved: () => void;
}

export function SettingsModal({ onClose, onSaved }: SettingsModalProps) {
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [agentEdits, setAgentEdits] = useState<Record<string, { name: string; command: string; description: string }>>({});
  const [newAgent, setNewAgent] = useState({ name: "", command: "", description: "" });
  const [githubToken, setGithubToken] = useState("");
  const [linearToken, setLinearToken] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [permission, setPermission] = useState<string>(typeof Notification === "undefined" ? "unsupported" : Notification.permission);

  const load = async (): Promise<void> => {
    try {
      const [settingsResult, agentResult] = await Promise.all([
        api<SettingsResponse>("/api/settings"),
        api<{ agents: AgentConfig[] }>("/api/agents"),
      ]);
      setSettings(settingsResult);
      setAgents(agentResult.agents);
      setAgentEdits(
        Object.fromEntries(agentResult.agents.map((agent) => [agent.id, { name: agent.name, command: agent.command, description: agent.description ?? "" }])),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load settings");
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const saveAgent = async (id: string): Promise<void> => {
    const edit = agentEdits[id];
    if (!edit) return;
    setBusy(`agent-${id}`);
    setError(null);
    setNotice(null);
    try {
      const result = await api<{ agent: AgentConfig }>(`/api/agents/${id}`, { method: "PATCH", body: edit });
      setAgents((current) => current.map((agent) => (agent.id === id ? result.agent : agent)));
      setAgentEdits((current) => ({
        ...current,
        [id]: { name: result.agent.name, command: result.agent.command, description: result.agent.description ?? "" },
      }));
      setNotice("Agent command saved.");
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the agent command");
    } finally {
      setBusy(null);
    }
  };

  const deleteAgent = async (agent: AgentConfig): Promise<void> => {
    if (!window.confirm(`Delete the agent command "${agent.name}"?`)) return;
    setBusy(`agent-${agent.id}`);
    setError(null);
    setNotice(null);
    try {
      await api(`/api/agents/${agent.id}`, { method: "DELETE" });
      setNotice(`Agent "${agent.name}" removed.`);
      await load();
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete the agent command");
    } finally {
      setBusy(null);
    }
  };

  const addAgent = async (): Promise<void> => {
    setBusy("agent-new");
    setError(null);
    setNotice(null);
    try {
      await api("/api/agents", { method: "POST", body: newAgent });
      setNewAgent({ name: "", command: "", description: "" });
      setNotice("Agent command added. It is available in the agent picker.");
      await load();
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not add the agent command");
    } finally {
      setBusy(null);
    }
  };

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      const body: Record<string, string> = {};
      if (githubToken.trim()) body.githubToken = githubToken.trim();
      if (linearToken.trim()) body.linearToken = linearToken.trim();
      if (Object.keys(body).length > 0) await api("/api/settings", { method: "PUT", body });
      setGithubToken("");
      setLinearToken("");
      setNotice("Settings saved. Tokens are never returned by the API.");
      await load();
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save settings");
    } finally {
      setBusy(null);
    }
  };

  const clearToken = async (key: "githubToken" | "linearToken"): Promise<void> => {
    setBusy(key);
    setError(null);
    try {
      await api("/api/settings", { method: "PUT", body: { [key]: "" } });
      setNotice(`${key === "githubToken" ? "GitHub" : "Linear"} token removed.`);
      await load();
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update settings");
    } finally {
      setBusy(null);
    }
  };

  const requestAlerts = async (): Promise<void> => {
    if (typeof Notification === "undefined") return;
    const result = await Notification.requestPermission();
    setPermission(result);
  };

  return (
    <ModalShell title="Settings" onClose={onClose}>
      <form className="form-grid" onSubmit={(event) => void save(event)}>
        <section className="settings-section">
          <h3>GitHub</h3>
          <p className="form-hint">
            Used to list issues and pull requests, open PRs, and fetch failing checks or review comments. The token is stored on the server in SQLite and
            is never sent back to the browser. {settings?.github.configured ? "A token is configured." : "No token configured."}
          </p>
          <label>
            {settings?.github.configured ? "Replace GitHub token" : "GitHub token"}
            <input type="password" autoComplete="off" value={githubToken} onChange={(event) => setGithubToken(event.target.value)} placeholder={settings?.github.configured ? "Configured — leave blank to keep" : "ghp_… or fine-grained token"} />
          </label>
          {settings?.github.configured && (
            <button type="button" className="btn btn-ghost btn-small" onClick={() => void clearToken("githubToken")} disabled={busy !== null}>
              Remove GitHub token
            </button>
          )}
        </section>

        <section className="settings-section">
          <h3>Linear</h3>
          <p className="form-hint">
            Used to list Linear issues and start workspaces from them. {settings?.linear.configured ? "A token is configured." : "No token configured."}
          </p>
          <label>
            {settings?.linear.configured ? "Replace Linear token" : "Linear API token"}
            <input type="password" autoComplete="off" value={linearToken} onChange={(event) => setLinearToken(event.target.value)} placeholder={settings?.linear.configured ? "Configured — leave blank to keep" : "lin_api_…"} />
          </label>
          {settings?.linear.configured && (
            <button type="button" className="btn btn-ghost btn-small" onClick={() => void clearToken("linearToken")} disabled={busy !== null}>
              Remove Linear token
            </button>
          )}
        </section>

        <section className="settings-section">
          <h3>Agent commands</h3>
          <p className="form-hint">
            Run any CLI agent. Every command must include <code>{"{prompt}"}</code>; Berth replaces it with a shell-quoted argument, so task text is
            passed as data. Claude Code and Codex are seeded as editable commands so you can match your installed CLI versions. The fake demo agent needs only Node.
          </p>
          <div className="agent-list">
            {agents.map((agent) => {
              const edit = agentEdits[agent.id] ?? { name: agent.name, command: agent.command, description: agent.description ?? "" };
              const isPluginAgent = agent.id.startsWith("plugin:");
              return (
                <div className="agent-edit-row" key={agent.id}>
                  <label>
                    Name
                    <input
                      aria-label={`Name for ${agent.id}`}
                      value={edit.name}
                      disabled={isPluginAgent}
                      onChange={(event) => setAgentEdits((current) => ({ ...current, [agent.id]: { ...edit, name: event.target.value } }))}
                    />
                  </label>
                  <label>
                    Command
                    <input
                      aria-label={`Command for ${agent.id}`}
                      value={edit.command}
                      spellCheck={false}
                      disabled={isPluginAgent}
                      onChange={(event) => setAgentEdits((current) => ({ ...current, [agent.id]: { ...edit, command: event.target.value } }))}
                    />
                  </label>
                  <div className="agent-edit-actions">
                    {agent.id.startsWith("plugin:") ? (
                      <span className="pill">plugin</span>
                    ) : (
                      <>
                        <button type="button" className="btn btn-ghost btn-small" onClick={() => void saveAgent(agent.id)} disabled={busy !== null}>
                          Save
                        </button>
                        {agent.builtin !== 1 && (
                          <button type="button" className="icon-btn" aria-label={`Delete agent ${agent.name}`} title="Delete agent" onClick={() => void deleteAgent(agent)} disabled={busy !== null}>
                            <Icon name="trash" size={13} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="agent-add">
            <div className="form-row">
              <label>
                New agent name
                <input value={newAgent.name} onChange={(event) => setNewAgent({ ...newAgent, name: event.target.value })} placeholder="My agent" />
              </label>
              <label>
                Command <span className="optional">(with {"{prompt}"})</span>
                <input value={newAgent.command} onChange={(event) => setNewAgent({ ...newAgent, command: event.target.value })} placeholder="my-agent --print {prompt}" spellCheck={false} />
              </label>
            </div>
            <label>
              Description <span className="optional">(optional)</span>
              <input value={newAgent.description} onChange={(event) => setNewAgent({ ...newAgent, description: event.target.value })} placeholder="What this agent is for" />
            </label>
            <div className="form-actions">
              <button type="button" className="btn btn-ghost btn-small" onClick={() => void addAgent()} disabled={busy !== null || !newAgent.name.trim() || !newAgent.command.trim()}>
                <Icon name="plus" size={13} /> {busy === "agent-new" ? "Adding…" : "Add agent command"}
              </button>
            </div>
          </div>
        </section>

        <section className="settings-section">
          <h3>Alerts</h3>
          <p className="form-hint">
            When a workspace switches to “Needs you”, Berth updates the app badge and shows a browser notification if you allow it. Alerts arrive while
            this app is open or installed; background push is not included.
          </p>
          <div className="form-actions">
            <button type="button" className="btn btn-ghost btn-small" onClick={() => void requestAlerts()} disabled={permission === "granted" || permission === "unsupported"}>
              <Icon name="bell" size={13} />
              {permission === "granted" ? "Alerts allowed" : permission === "denied" ? "Alerts blocked in browser" : permission === "unsupported" ? "Notifications not supported" : "Allow browser alerts"}
            </button>
          </div>
        </section>

        <section className="settings-section">
          <h3>Server</h3>
          <dl className="kv">
            <dt>Version</dt><dd>{settings?.version ?? "…"}</dd>
            <dt>Data folder</dt><dd><code>{settings?.home ?? "…"}</code></dd>
            <dt>Idle alert</dt><dd>{settings ? `${settings.idleTimeoutSec}s without output marks a task as “Needs you”` : "…"}</dd>
          </dl>
          <p className="form-hint">
            The server binds to loopback by default. For remote access set <code>BERTH_TOKEN</code> and bind to a non-loopback host, or pair over SSH.
          </p>
        </section>

        {error && <div className="form-error" role="alert">{error}</div>}
        {notice && <div className="panel-notice" role="status">{notice}</div>}
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy !== null}>Close</button>
          <button type="submit" className="btn btn-primary" disabled={busy !== null}>
            {busy === "save" ? "Saving…" : "Save settings"}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

// Usage -----------------------------------------------------------------------

interface UsagePanelProps {
  onClose: () => void;
}

export function UsagePanel({ onClose }: UsagePanelProps) {
  const [rows, setRows] = useState<UsageRow[] | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const [usage, list] = await Promise.all([api<{ items: UsageRow[] }>("/api/usage"), api<{ workspaces: Workspace[] }>("/api/workspaces")]);
        setRows(usage.items);
        setWorkspaces(list.workspaces);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not load usage");
        setRows([]);
      }
    })();
  }, []);

  return (
    <ModalShell title="Usage" onClose={onClose} wide>
      <p className="modal-sub">
        These numbers come from lines the agent itself printed. Berth does not estimate or fill gaps: an agent that reports nothing shows as Unknown.
        Supported lines include <code>[berth:usage] {"{…}"}</code>, <code>usage: 42/100 requests</code>, <code>rate limit: 40/100</code>, <code>tokens used: 12,345</code> and
        <code> token usage: total=12345</code>.
      </p>
      {error && <div className="form-error" role="alert">{error}</div>}
      {rows === null && <div className="panel-loading">Reading usage snapshots…</div>}
      {rows !== null && rows.length === 0 && (
        <div className="panel-empty">
          <Icon name="usage" size={28} />
          <h3>Unknown</h3>
          <p>No agent has reported usage or rate-limit numbers yet. Berth will not guess them. When an agent prints a supported line, it appears here with the reset time if one was included.</p>
          <p className="muted">Workspace agents without reported numbers stay “Unknown”.</p>
        </div>
      )}
      {rows !== null && rows.length > 0 && (
        <>
          <div className="usage-list">
            {rows.map((row) => {
              const display = usageDisplay(row);
              const workspace = workspaces.find((entry) => entry.id === row.workspace_id);
              return (
                <div className="usage-row" key={row.id}>
                  <div className="usage-row-head">
                    <div>
                      <strong>{workspace?.title ?? row.workspace_id}</strong>
                      <span className="muted"> · {row.agent} · {row.metric}</span>
                    </div>
                    <span className="muted">reported {formatRelative(row.created_at)}</span>
                  </div>
                  <div className="usage-text">{display.text}</div>
                  {display.percent !== null && (
                    <div className="usage-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={display.percent} aria-label={`${row.metric} usage`}>
                      <span style={{ width: `${display.percent}%` }} />
                    </div>
                  )}
                  <div className="usage-meta">
                    {display.resets ? `Resets ${formatDateTime(row.resets_at)}` : "Reset time unknown"} · source <code>{row.source}</code>
                  </div>
                </div>
              );
            })}
          </div>
          <div className="unknown-note">
            <strong>Unknown:</strong> workspaces that never printed a usage line are not listed here. Berth shows “Unknown” instead of an estimate.
          </div>
        </>
      )}
    </ModalShell>
  );
}

// Machines --------------------------------------------------------------------

interface MachinesResponse {
  current: { name: string; kind: string; hostname: string; online: boolean };
  remotes: MachineInfo[];
}

interface MachinesModalProps {
  connection: Connection;
  onConnect: (connection: Connection) => void;
  onClose: () => void;
}

export function MachinesModal({ connection, onConnect, onClose }: MachinesModalProps) {
  const [data, setData] = useState<MachinesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api<MachinesResponse>("/api/machines")
      .then(setData)
      .catch((cause) => setError(cause instanceof Error ? cause.message : "Could not list machines"));
  }, []);

  const connectRemote = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    let clean = url.trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(clean)) {
      setError("Enter the full URL of the remote Berth server, for example https://work.example.com or http://192.168.1.20:4317.");
      return;
    }
    try {
      clean = new URL(clean).origin + new URL(clean).pathname.replace(/\/+$/, "");
    } catch {
      setError("That URL is not valid.");
      return;
    }
    setBusy(true);
    try {
      const label = name.trim() || new URL(clean).host;
      saveRemoteConnection({ url: clean, token: token.trim(), name: label });
      onConnect({ baseUrl: clean, token: token.trim(), label, remote: true });
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const useLocal = (): void => {
    saveRemoteConnection(null);
    onConnect(loadConnection());
    onClose();
  };

  return (
    <ModalShell title="Machines" onClose={onClose}>
      <p className="modal-sub">
        A machine is a Berth server. Agents keep running on a remote machine when this laptop sleeps. Use <code>berth pair</code> to add a remote server or
        SSH host, or connect to any Berth URL below.
      </p>
      <div className="machine-current">
        <span className={`state-dot dot-${connection.remote ? "review" : "working"}`} />
        <div>
          <strong>{connection.remote ? `Connected to ${connection.label}` : "Connected to this server (local)"}</strong>
          <span className="muted">{connection.baseUrl || "same origin as this page"}</span>
        </div>
        {connection.remote && (
          <button type="button" className="btn btn-ghost btn-small" onClick={useLocal}>
            Use this server (local)
          </button>
        )}
      </div>
      {error && <div className="form-error" role="alert">{error}</div>}
      {data && (
        <div className="machine-list">
          <div className="machine-row">
            <Icon name="server" size={16} />
            <div>
              <strong>{data.current.name} · {data.current.hostname}</strong>
              <span className="muted">This Berth server · workspaces run here as machine “local”</span>
            </div>
            <span className="pill">online</span>
          </div>
          {data.remotes.length === 0 && <div className="empty-hint">No remotes paired with this server. Run <code>berth pair work ssh://you@host</code> on this machine to add one.</div>}
          {data.remotes.map((machine) => (
            <div className="machine-row" key={machine.name}>
              <Icon name={machine.kind === "ssh" ? "terminal" : "globe"} size={16} />
              <div>
                <strong>{machine.name} · {machine.target}</strong>
                <span className="muted">{machine.kind === "ssh" ? `SSH tunnel${machine.port ? `, port ${machine.port}` : ""} · remote server at 127.0.0.1:${machine.remotePort ?? 4317}` : "Remote Berth URL"} · {machine.configured ? "token saved" : "no token"}</span>
              </div>
              <span className="pill">{machine.kind === "ssh" ? "paired" : "ready"}</span>
            </div>
          ))}
        </div>
      )}
      <form className="form-grid connect-form" onSubmit={(event) => void connectRemote(event)}>
        <h3>Connect to a remote Berth URL</h3>
        <div className="form-row">
          <label>
            Label
            <input value={name} onChange={(event) => setName(event.target.value)} placeholder="work-laptop" />
          </label>
          <label>
            Server URL
            <input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://work.example.com" />
          </label>
        </div>
        <label>
          Bearer token <span className="optional">(if the server requires one)</span>
          <input type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} placeholder="BERTH_TOKEN on the remote server" />
        </label>
        <p className="form-hint">The remote server must be reachable from this browser (HTTPS is strongly recommended outside your LAN) and list this page's origin in <code>BERTH_CORS_ORIGINS</code>. That URL and token are stored only in this browser.</p>
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            <Icon name="plug" size={14} /> {busy ? "Connecting…" : "Connect"}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

// Integrations ----------------------------------------------------------------

type IntegrationTab = "github-issues" | "github-pulls" | "linear";

interface IntegrationsPanelProps {
  onClose: () => void;
  onStartFromIssue: (prefill: NewWorkspacePrefill) => void;
  onOpenSettings: () => void;
}

export function IntegrationsPanel({ onClose, onStartFromIssue, onOpenSettings }: IntegrationsPanelProps) {
  const [tab, setTab] = useState<IntegrationTab>("github-issues");
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [items, setItems] = useState<(GitHubIssue | GitHubPull | LinearIssue)[]>([]);
  const [repositories, setRepositories] = useState<string[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const path = tab === "github-issues" ? "/api/integrations/github/issues" : tab === "github-pulls" ? "/api/integrations/github/pulls" : "/api/integrations/linear/issues";
    void api<{ configured: boolean; items: (GitHubIssue | GitHubPull | LinearIssue)[]; repositories?: string[]; errors?: string[] }>(path)
      .then((result) => {
        if (cancelled) return;
        setConfigured(result.configured);
        setItems(result.items);
        setRepositories(result.repositories ?? []);
        setWarnings(result.errors ?? []);
      })
      .catch((cause) => {
        if (cancelled) return;
        setConfigured(true);
        setItems([]);
        setWarnings([]);
        setError(cause instanceof Error ? cause.message : "Could not load items");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab]);

  const provider = tab === "linear" ? "Linear" : "GitHub";

  return (
    <ModalShell title="Issues & pull requests" onClose={onClose} wide>
      <div className="seg-control integration-tabs" role="tablist" aria-label="Integration source">
        {([
          ["github-issues", "GitHub issues"],
          ["github-pulls", "GitHub pull requests"],
          ["linear", "Linear issues"],
        ] as [IntegrationTab, string][]).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "is-active" : ""} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>
      {loading && <div className="panel-loading">Loading {provider} items…</div>}
      {!loading && warnings.length > 0 && (
        <div className="panel-warning" role="status">
          <Icon name="alert" size={14} /> Some repositories could not be loaded: {warnings.join("; ")}
        </div>
      )}
      {error && <div className="panel-error" role="alert"><Icon name="alert" size={15} />{error}</div>}
      {!loading && !error && configured === false && (
        <div className="panel-empty">
          <Icon name="plug" size={28} />
          <h3>No {provider} token configured</h3>
          <p>Add a {provider} token in Settings to list {tab === "github-pulls" ? "open pull requests" : "open issues"} here and start a workspace from any of them. Nothing is fetched without a token.</p>
          <button type="button" className="btn btn-primary" onClick={onOpenSettings}>
            <Icon name="settings" size={14} /> Open settings
          </button>
        </div>
      )}
      {!loading && !error && configured && items.length === 0 && (
        <div className="panel-empty">
          <Icon name={tab !== "linear" && repositories.length === 0 ? "server" : "check"} size={28} />
          <h3>{tab !== "linear" && repositories.length === 0 ? "No GitHub projects yet" : "Nothing open"}</h3>
          <p>
            {tab !== "linear" && repositories.length === 0
              ? "Add a project whose origin remote points at GitHub, then reopen this panel to see its open issues and pull requests."
              : `${provider} returned no open items for this token.`}
          </p>
        </div>
      )}
      {!loading && items.length > 0 && (
        <div className="integration-list">
          {tab === "github-issues" && (items as GitHubIssue[]).map((issue) => (
            <div className="integration-item" key={`${issue.repository ?? ""}#${issue.number}`}>
              <div className="integration-main">
                <strong>#{issue.number} {issue.title}</strong>
                <span className="muted">{issue.repository ? `${issue.repository} · ` : ""}by {issue.author} · updated {formatRelative(issue.updatedAt)} {issue.labels.length > 0 ? `· ${issue.labels.join(", ")}` : ""}</span>
                {issue.body && <p>{issue.body.slice(0, 180)}{issue.body.length > 180 ? "…" : ""}</p>}
              </div>
              <div className="integration-actions">
                <a href={issue.url} target="_blank" rel="noreferrer" className="btn btn-ghost btn-small">View</a>
                <button type="button" className="btn btn-primary btn-small" onClick={() => onStartFromIssue({ title: `#${issue.number} ${issue.title}`, task: `${issue.body}\n\nFrom GitHub issue: ${issue.url}`.trim(), source: "github", sourceRef: issue.url, projectId: issue.projectId })}>
                  Start workspace
                </button>
              </div>
            </div>
          ))}
          {tab === "github-pulls" && (items as GitHubPull[]).map((pull) => (
            <div className="integration-item" key={`${pull.repository ?? ""}#${pull.number}`}>
              <div className="integration-main">
                <strong>#{pull.number} {pull.title}</strong>
                <span className="muted">{pull.repository ? `${pull.repository} · ` : ""}by {pull.author} · {pull.head} → {pull.base}{pull.draft ? " · draft" : ""}</span>
              </div>
              <div className="integration-actions">
                <a href={pull.url} target="_blank" rel="noreferrer" className="btn btn-ghost btn-small">View</a>
                <button type="button" className="btn btn-primary btn-small" onClick={() => onStartFromIssue({ title: `PR #${pull.number}: ${pull.title}`, task: `Address pull request #${pull.number}: ${pull.title}\n\nPull request: ${pull.url}`, source: "github-pr", sourceRef: pull.url, projectId: pull.projectId })}>
                  Start workspace
                </button>
              </div>
            </div>
          ))}
          {tab === "linear" && (items as LinearIssue[]).map((issue) => (
            <div className="integration-item" key={issue.id}>
              <div className="integration-main">
                <strong>{issue.identifier} · {issue.title}</strong>
                <span className="muted">{issue.state || "unknown state"} · updated {formatRelative(issue.updatedAt)}</span>
                {issue.description && <p>{issue.description.slice(0, 180)}{issue.description.length > 180 ? "…" : ""}</p>}
              </div>
              <div className="integration-actions">
                <a href={issue.url} target="_blank" rel="noreferrer" className="btn btn-ghost btn-small">View</a>
                <button type="button" className="btn btn-primary btn-small" onClick={() => onStartFromIssue({ title: `${issue.identifier} ${issue.title}`, task: `${issue.description}\n\nFrom Linear issue: ${issue.url}`.trim(), source: "linear", sourceRef: issue.url })}>
                  Start workspace
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </ModalShell>
  );
}

