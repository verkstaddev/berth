import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ApiError, api, apiUrl, authHeaders, configureApi, loadConnection, saveLocalToken, saveRemoteConnection, type Connection } from "./api.js";
import { BotsPanel } from "./components/BotsPanel.js";
import { Icon, Logo } from "./components/Icon.js";
import {
  IntegrationsPanel,
  MachinesModal,
  NewWorkspaceModal,
  OrchestrateModal,
  QuickOpen,
  SettingsModal,
  UsagePanel,
  type QuickOpenItem,
} from "./components/Modals.js";
import { WorkspaceView } from "./components/WorkspaceView.js";
import { formatRelative, isActiveState, stateLabel } from "./lib/format.js";
import { BUILTIN_THEMES, allThemes, themeVariables } from "./lib/themes.js";
import type { AgentConfig, NewWorkspacePrefill, PluginTheme, Project, Workspace } from "./types.js";

type Page = "fleet" | "bots";
type Filter = "all" | "needs_input" | "working" | "review";

interface Route {
  workspaceId: string | null;
  page: Page;
}

function parseHash(): Route {
  const hash = window.location.hash;
  const match = /^#\/w\/([^/?#]+)/.exec(hash);
  if (match?.[1]) return { workspaceId: decodeURIComponent(match[1]), page: "fleet" };
  if (hash.startsWith("#/bots")) return { workspaceId: null, page: "bots" };
  return { workspaceId: null, page: "fleet" };
}

function initialTheme(): string {
  try {
    return localStorage.getItem("berth.theme") ?? "harbor";
  } catch {
    return "harbor";
  }
}

const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "needs_input", label: "Needs you" },
  { id: "working", label: "Working" },
  { id: "review", label: "Review" },
];

function notificationPermission(): string {
  return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}

export default function App() {
  const [connection, setConnection] = useState<Connection>(() => {
    const initial = loadConnection();
    configureApi(initial);
    return initial;
  });
  const [route, setRoute] = useState<Route>(parseHash);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [pluginThemes, setPluginThemes] = useState<PluginTheme[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");

  const [newOpen, setNewOpen] = useState(false);
  const [prefill, setPrefill] = useState<NewWorkspacePrefill | null>(null);
  const [orchestrateOpen, setOrchestrateOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [machinesOpen, setMachinesOpen] = useState(false);
  const [issuesOpen, setIssuesOpen] = useState(false);

  const [themeId, setThemeId] = useState<string>(initialTheme);
  const [permission, setPermission] = useState<string>(notificationPermission);
  const [toast, setToast] = useState<string | null>(null);

  const themedVars = useRef<string[]>([]);
  const previousStates = useRef<Map<string, string> | null>(null);
  const refreshTimer = useRef<number | null>(null);
  const toastTimer = useRef<number | null>(null);

  const flashToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 5000);
  }, []);

  const changeConnection = useCallback((next: Connection) => {
    configureApi(next);
    setConnection(next);
    setWorkspaces([]);
    setProjects([]);
    setLoaded(false);
    setLoadError(null);
    setAuthRequired(false);
    setRoute(parseHash());
    setSidebarOpen(false);
  }, []);

  const navigate = useCallback((workspaceId: string | null, page: Page = "fleet") => {
    const hash = workspaceId ? `#/w/${encodeURIComponent(workspaceId)}` : page === "bots" ? "#/bots" : "#/";
    if (window.location.hash !== hash) window.location.hash = hash;
    setRoute({ workspaceId, page });
    setSidebarOpen(false);
  }, []);

  useEffect(() => {
    const onHash = (): void => setRoute(parseHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const refreshWorkspaces = useCallback(async (): Promise<void> => {
    try {
      const result = await api<{ workspaces: Workspace[] }>("/api/workspaces");
      setWorkspaces(result.workspaces);
      setLoadError(null);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) setAuthRequired(true);
      else setLoadError(cause instanceof Error ? cause.message : "Could not load workspaces");
    } finally {
      setLoaded(true);
    }
  }, []);

  const refreshMeta = useCallback(async (): Promise<void> => {
    try {
      const [projectResult, agentResult, themeResult] = await Promise.all([
        api<{ projects: Project[] }>("/api/projects"),
        api<{ agents: AgentConfig[] }>("/api/agents"),
        api<{ themes: PluginTheme[] }>("/api/themes").catch(() => ({ themes: [] as PluginTheme[] })),
      ]);
      setProjects(projectResult.projects);
      setAgents(agentResult.agents);
      setPluginThemes(themeResult.themes);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) setAuthRequired(true);
    }
  }, []);

  useEffect(() => {
    void refreshMeta();
    void refreshWorkspaces();
  }, [refreshMeta, refreshWorkspaces, connection]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) return;
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      void refreshWorkspaces();
    }, 80);
  }, [refreshWorkspaces]);

  // Server-sent events keep the fleet list live.
  useEffect(() => {
    let aborted = false;
    let controller: AbortController | null = null;
    let timer: number | null = null;
    const loop = async (): Promise<void> => {
      if (aborted) return;
      controller = new AbortController();
      try {
        const response = await fetch(apiUrl("/api/events"), { headers: authHeaders(), signal: controller.signal });
        if (!response.ok) {
          if (response.status === 401) {
            setAuthRequired(true);
            return;
          }
          throw new Error(`SSE HTTP ${response.status}`);
        }
        const reader = response.body?.getReader();
        if (!reader) throw new Error("No SSE stream");
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf("\n\n");
          while (boundary >= 0) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            boundary = buffer.indexOf("\n\n");
            const data = block
              .split("\n")
              .filter((line) => line.startsWith("data: "))
              .map((line) => line.slice(6))
              .join("\n");
            if (!data) continue;
            try {
              const event = JSON.parse(data) as { type?: string };
              if (event.type === "workspace" || event.type === "bot_run" || event.type === "automation" || event.type === "orchestration") scheduleRefresh();
              if (event.type === "hello") void refreshMeta();
            } catch {
              // Ignore malformed events.
            }
          }
        }
      } catch {
        // The loop reconnects below unless the effect was cleaned up.
      }
      if (!aborted) timer = window.setTimeout(() => void loop(), 1500);
    };
    void loop();
    return () => {
      aborted = true;
      controller?.abort();
      if (timer) window.clearTimeout(timer);
    };
  }, [connection, scheduleRefresh, refreshMeta]);

  useEffect(() => {
    return () => {
      if (refreshTimer.current) window.clearTimeout(refreshTimer.current);
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    };
  }, []);

  // Theme application.
  useEffect(() => {
    const root = document.documentElement;
    const theme = allThemes(pluginThemes).find((entry) => entry.id === themeId) ?? BUILTIN_THEMES[0]!;
    root.dataset.theme = theme.builtin ? theme.id : "";
    for (const key of themedVars.current) root.style.removeProperty(key);
    themedVars.current = [];
    if (!theme.builtin && theme.colors) {
      const vars = themeVariables(theme.colors);
      for (const [key, value] of Object.entries(vars)) {
        root.style.setProperty(key, value);
        themedVars.current.push(key);
      }
    }
    try {
      localStorage.setItem("berth.theme", theme.id);
    } catch {
      // Ignore storage failures.
    }
  }, [themeId, pluginThemes]);

  // Badge and notifications when a workspace starts to need a human.
  useEffect(() => {
    if (!loaded) return;
    const needs = workspaces.filter((workspace) => workspace.state === "needs_input");
    const navigatorWithBadge = navigator as Navigator & { setAppBadge?: (count?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    try {
      if (needs.length > 0) void navigatorWithBadge.setAppBadge?.(needs.length).catch(() => undefined);
      else void navigatorWithBadge.clearAppBadge?.().catch(() => undefined);
    } catch {
      // Badge API is optional.
    }
    const previous = previousStates.current;
    if (previous) {
      for (const workspace of needs) {
        const before = previous.get(workspace.id);
        if (before && before !== "needs_input" && permission === "granted") {
          const title = `Berth: ${workspace.title}`;
          const options = { body: workspace.needs_reason ?? "Agent needs you.", tag: workspace.id };
          void (async () => {
            try {
              // Installed PWAs on Android need the service worker to show notifications.
              const registration = await navigator.serviceWorker?.getRegistration();
              if (registration?.showNotification) {
                await registration.showNotification(title, options);
                return;
              }
            } catch {
              // Fall back to the page Notification API below.
            }
            try {
              new Notification(title, options);
            } catch {
              // Notification construction can fail on some browsers; the badge still updates.
            }
          })();
        }
      }
    }
    previousStates.current = new Map(workspaces.map((workspace) => [workspace.id, workspace.state]));
  }, [workspaces, loaded, permission]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setQuickOpen((current) => !current);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!sidebarOpen) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setSidebarOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sidebarOpen]);

  const activeWorkspace = route.workspaceId ? (workspaces.find((workspace) => workspace.id === route.workspaceId) ?? null) : null;
  const activeRouteMissing = Boolean(route.workspaceId && loaded && !activeWorkspace && !loadError);

  const handleWorkspaceUpdated = useCallback(
    (updated: Workspace) => {
      setWorkspaces((current) => {
        const index = current.findIndex((workspace) => workspace.id === updated.id);
        if (index === -1) return [updated, ...current];
        const next = [...current];
        next[index] = updated;
        return next;
      });
      scheduleRefresh();
    },
    [scheduleRefresh],
  );

  const handleCreated = async (workspace: Workspace): Promise<void> => {
    setNewOpen(false);
    setPrefill(null);
    setIssuesOpen(false);
    await refreshMeta();
    await refreshWorkspaces();
    navigate(workspace.id, "fleet");
  };

  const requestAlerts = async (): Promise<void> => {
    if (typeof Notification === "undefined") {
      flashToast("This browser does not support notifications. The app badge still updates.");
      return;
    }
    const result = await Notification.requestPermission();
    setPermission(result);
    if (result === "granted") flashToast("Alerts are on. You will be notified when a workspace needs you.");
    else if (result === "denied") flashToast("Alerts are blocked in the browser settings for this site.");
  };

  const openSettings = (): void => {
    setIssuesOpen(false);
    setSettingsOpen(true);
  };

  const startFromIssue = (next: NewWorkspacePrefill): void => {
    setIssuesOpen(false);
    setPrefill(next);
    setNewOpen(true);
  };

  const quickItems: QuickOpenItem[] = useMemo(() => {
    const workspaceItems: QuickOpenItem[] = workspaces.map((workspace) => ({
      id: `ws-${workspace.id}`,
      label: workspace.title,
      subtitle: `${workspace.project_name} · ${workspace.branch} · runs on ${connection.label}`,
      state: workspace.state,
      run: () => navigate(workspace.id, "fleet"),
    }));
    const actions: QuickOpenItem[] = [
      { id: "action-new", label: "New workspace", subtitle: "Create a workspace or orchestrate a task", run: () => setNewOpen(true) },
      { id: "action-bots", label: "Bots & automations", subtitle: "Webhooks, schedules, triggers and Markdown bot files", run: () => navigate(null, "bots") },
      { id: "action-issues", label: "Issues & pull requests", subtitle: "GitHub and Linear panels", run: () => setIssuesOpen(true) },
      { id: "action-usage", label: "Usage", subtitle: "Reported limits and reset times", run: () => setUsageOpen(true) },
      { id: "action-machines", label: "Machines", subtitle: "Connect to a remote Berth server", run: () => setMachinesOpen(true) },
      { id: "action-settings", label: "Settings", subtitle: "Tokens, alerts and server details", run: () => setSettingsOpen(true) },
    ];
    return [...workspaceItems, ...actions];
  }, [workspaces, connection.label, navigate]);

  const filteredWorkspaces = workspaces.filter((workspace) => filter === "all" || workspace.state === filter);
  const grouped = useMemo(() => {
    const map = new Map<string, Workspace[]>();
    for (const workspace of filteredWorkspaces) {
      const list = map.get(workspace.project_id) ?? [];
      list.push(workspace);
      map.set(workspace.project_id, list);
    }
    return [...map.entries()].map(([projectId, list]) => ({
      projectId,
      name: projects.find((project) => project.id === projectId)?.name ?? list[0]?.project_name ?? "Project",
      workspaces: list,
    }));
  }, [filteredWorkspaces, projects]);

  const counts = useMemo(
    () => ({
      needs: workspaces.filter((workspace) => workspace.state === "needs_input").length,
      working: workspaces.filter((workspace) => workspace.state === "working").length,
      review: workspaces.filter((workspace) => workspace.state === "review").length,
      active: workspaces.filter((workspace) => isActiveState(workspace.state)).length,
    }),
    [workspaces],
  );

  const pageTitle = route.workspaceId ? activeWorkspace?.title ?? "Workspace" : route.page === "bots" ? "Bots & automations" : "Fleet";

  useEffect(() => {
    document.title = pageTitle === "Fleet" ? "Berth — agent fleet workspace" : `${pageTitle} · Berth`;
  }, [pageTitle]);

  if (authRequired) {
    return <AuthGate connection={connection} onConnect={changeConnection} />;
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <button
          type="button"
          className="icon-btn mobile-menu"
          aria-label={sidebarOpen ? "Close sidebar" : "Open sidebar"}
          aria-expanded={sidebarOpen}
          aria-controls="sidebar"
          onClick={() => setSidebarOpen((current) => !current)}
        >
          <Icon name="menu" size={19} />
        </button>
        <button type="button" className="brand" onClick={() => navigate(null, "fleet")} aria-label="Berth home">
          <Logo size={30} />
          <span className="brand-name">Berth</span>
        </button>
        <button type="button" className="quick-trigger" onClick={() => setQuickOpen(true)} aria-label="Quick open">
          <Icon name="search" size={15} />
          <span className="quick-label">Jump to a workspace…</span>
          <kbd>Ctrl K</kbd>
        </button>
        <div className="topbar-spacer" />
        <div className="topbar-actions">
          <button type="button" className="top-btn" onClick={() => setMachinesOpen(true)} title="Connected machines" aria-label="Connected machines">
            <Icon name="server" size={15} />
            <span className="top-btn-label">{connection.label}</span>
            <span className={`conn-dot ${connection.remote ? "is-remote" : ""}`} />
          </button>
          <button type="button" className="top-btn" onClick={() => setIssuesOpen(true)} title="Issues and pull requests" aria-label="Issues and pull requests">
            <Icon name="plug" size={15} />
            <span className="top-btn-label">Issues &amp; PRs</span>
          </button>
          <button type="button" className="top-btn" onClick={() => navigate(null, "bots")} title="Bots and automations" aria-label="Bots and automations">
            <Icon name="bot" size={15} />
            <span className="top-btn-label">Bots</span>
          </button>
          <button type="button" className="top-btn" aria-label="Usage" onClick={() => setUsageOpen(true)} title="Usage">
            <Icon name="usage" size={15} />
            <span className="top-btn-label">Usage</span>
          </button>
          <button type="button" className={`icon-btn top-icon alerts-btn ${permission === "granted" ? "is-on" : ""}`} onClick={() => void requestAlerts()} title={permission === "granted" ? "Browser alerts are on" : "Enable browser alerts"} aria-label="Enable browser alerts">
            <Icon name="bell" size={16} />
            {counts.needs > 0 && <span className="needs-count">{counts.needs}</span>}
          </button>
          <label className="theme-select-wrap" title="Theme">
            <Icon name="sun" size={15} />
            <select aria-label="Theme" value={themeId} onChange={(event) => setThemeId(event.target.value)}>
              {allThemes(pluginThemes).map((theme) => (
                <option key={theme.id} value={theme.id}>{theme.name}</option>
              ))}
            </select>
          </label>
          <button type="button" className="icon-btn top-icon" onClick={() => setSettingsOpen(true)} title="Settings" aria-label="Settings">
            <Icon name="settings" size={16} />
          </button>
        </div>
      </header>

      <div className="app-body">
        {sidebarOpen && <div className="sidebar-overlay" onClick={() => setSidebarOpen(false)} />}
        <aside className={`sidebar ${sidebarOpen ? "is-open" : ""}`} aria-label="Workspaces">
          <div className="sidebar-head">
            <div>
              <div className="sidebar-title">Fleet</div>
              <div className="sidebar-sub">{counts.active} active · {counts.needs} need you</div>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-small"
              onClick={() => {
                setPrefill(null);
                setNewOpen(true);
                setSidebarOpen(false);
              }}
            >
              <Icon name="plus" size={14} /> New
            </button>
          </div>
          <div className="filter-row" role="tablist" aria-label="Filter workspaces">
            {FILTERS.map((entry) => (
              <button key={entry.id} type="button" role="tab" aria-selected={filter === entry.id} className={`filter-chip ${filter === entry.id ? "is-active" : ""}`} onClick={() => setFilter(entry.id)}>
                {entry.label}
                {entry.id !== "all" && <span>{workspaces.filter((workspace) => workspace.state === entry.id).length}</span>}
              </button>
            ))}
          </div>
          <nav className="workspace-list">
            {!loaded && <div className="empty-hint">Loading fleet…</div>}
            {loaded && loadError && (
              <div className="sidebar-error">
                <Icon name="alert" size={15} />
                <span>{loadError}</span>
                <button type="button" className="btn btn-ghost btn-small" onClick={() => void refreshWorkspaces()}>Retry</button>
              </div>
            )}
            {loaded && !loadError && grouped.length === 0 && (
              <div className="empty-hint">
                {filter === "all" ? "No workspaces yet. Create one to give an agent its own berth." : `No workspaces are in “${FILTERS.find((entry) => entry.id === filter)?.label}”.`}
              </div>
            )}
            {grouped.map((group) => (
              <section key={group.projectId} className="project-group">
                <div className="project-name">
                  <span>{group.name}</span>
                  <span className="project-count">{group.workspaces.length}</span>
                </div>
                {group.workspaces.map((workspace) => (
                  <button
                    key={workspace.id}
                    type="button"
                    className={`ws-item ${route.workspaceId === workspace.id ? "is-selected" : ""}`}
                    onClick={() => navigate(workspace.id, "fleet")}
                    title={`${workspace.title} — ${stateLabel(workspace.state)}`}
                  >
                    <span className={`state-dot dot-${workspace.state}`} />
                    <span className="ws-item-main">
                      <span className="ws-item-title">{workspace.title}</span>
                      <span className="ws-item-sub">
                        {stateLabel(workspace.state)} · {formatRelative(workspace.updated_at)}
                        {workspace.pr_url ? " · PR" : ""}
                      </span>
                    </span>
                    <span className="ws-item-arrow"><Icon name="chevron" size={13} /></span>
                  </button>
                ))}
              </section>
            ))}
          </nav>
          <div className="sidebar-foot">
            <button type="button" className="side-link" onClick={() => navigate(null, "bots")}>
              <Icon name="bot" size={15} /> Bots &amp; automations
            </button>
            <button type="button" className="side-link" onClick={() => setUsageOpen(true)}>
              <Icon name="usage" size={15} /> Usage
            </button>
            <button type="button" className="side-link" onClick={() => setSettingsOpen(true)}>
              <Icon name="settings" size={15} /> Settings
            </button>
          </div>
        </aside>

        <main className="main-area">
          {route.page === "bots" && !route.workspaceId ? (
            <BotsPanel
              projects={projects}
              agents={agents}
              onBack={() => navigate(null, "fleet")}
              onOpenWorkspace={(workspaceId) => {
                void refreshWorkspaces().finally(() => navigate(workspaceId, "fleet"));
              }}
              onOpenSettings={() => setSettingsOpen(true)}
            />
          ) : route.workspaceId ? (
            activeWorkspace ? (
              <WorkspaceView
                key={activeWorkspace.id}
                workspace={activeWorkspace}
                agents={agents}
                connectionLabel={connection.label}
                onWorkspaceUpdated={handleWorkspaceUpdated}
                onBack={() => navigate(null, "fleet")}
              />
            ) : loadError ? (
              <div className="panel-empty card not-found" role="alert">
                <Icon name="alert" size={28} />
                <h3>Could not load workspaces</h3>
                <p>{loadError}</p>
                <button type="button" className="btn btn-primary" onClick={() => void refreshWorkspaces()}>Retry</button>
              </div>
            ) : activeRouteMissing ? (
              <div className="panel-empty card not-found">
                <Icon name="alert" size={28} />
                <h3>Workspace not found</h3>
                <p>It may have been removed, or it belongs to another server. Press Fleet to return to your workspaces.</p>
                <button type="button" className="btn btn-primary" onClick={() => navigate(null, "fleet")}>Back to fleet</button>
              </div>
            ) : (
              <div className="panel-loading">Opening workspace…</div>
            )
          ) : (
            <FleetHome
              workspaces={workspaces}
              loaded={loaded}
              loadError={loadError}
              counts={counts}
              connectionLabel={connection.label}
              filter={filter}
              onFilter={setFilter}
              onOpen={(id) => navigate(id, "fleet")}
              onNew={() => {
                setPrefill(null);
                setNewOpen(true);
              }}
              onOrchestrate={() => setOrchestrateOpen(true)}
              onQuickOpen={() => setQuickOpen(true)}
              onRetry={() => void refreshWorkspaces()}
              onBots={() => navigate(null, "bots")}
              onIssues={() => setIssuesOpen(true)}
              onUsage={() => setUsageOpen(true)}
            />
          )}
        </main>
      </div>

      {toast && (
        <div className="toast" role="status">
          <Icon name="bell" size={15} /> {toast}
        </div>
      )}

      {newOpen && (
        <NewWorkspaceModal
          projects={projects}
          agents={agents}
          prefill={prefill}
          onClose={() => {
            setNewOpen(false);
            setPrefill(null);
          }}
          onCreated={(workspace) => void handleCreated(workspace)}
        />
      )}
      {orchestrateOpen && (
        <OrchestrateModal
          projects={projects}
          agents={agents}
          onClose={() => setOrchestrateOpen(false)}
          onStarted={(workspaceId) => {
            setOrchestrateOpen(false);
            void refreshMeta();
            void refreshWorkspaces().then(() => navigate(workspaceId, "fleet"));
          }}
        />
      )}
      {quickOpen && <QuickOpen items={quickItems} onClose={() => setQuickOpen(false)} />}
      {settingsOpen && (
        <SettingsModal
          onClose={() => {
            setSettingsOpen(false);
            setPermission(notificationPermission());
            void refreshMeta();
          }}
          onSaved={() => void refreshMeta()}
        />
      )}
      {usageOpen && <UsagePanel onClose={() => setUsageOpen(false)} />}
      {machinesOpen && <MachinesModal connection={connection} onConnect={changeConnection} onClose={() => setMachinesOpen(false)} />}
      {issuesOpen && (
        <IntegrationsPanel
          onClose={() => setIssuesOpen(false)}
          onStartFromIssue={startFromIssue}
          onOpenSettings={openSettings}
        />
      )}
    </div>
  );
}

function AuthGate({ connection, onConnect }: { connection: Connection; onConnect: (connection: Connection) => void }) {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const clean = token.trim();
    if (!clean) {
      setError("Enter the bearer token for this server.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const base = connection.remote ? connection.baseUrl : "";
      const check = await fetch(`${base}/api/workspaces`, { headers: { Authorization: `Bearer ${clean}` } });
      if (check.status === 401) {
        setError("That token was not accepted by the server.");
        return;
      }
      if (!check.ok) {
        setError(`The server answered with HTTP ${check.status}.`);
        return;
      }
      if (connection.remote) {
        saveRemoteConnection({ url: connection.baseUrl, name: connection.label, token: clean });
        onConnect({ ...connection, token: clean });
      } else {
        saveLocalToken(clean);
        onConnect({ ...loadConnection(), token: clean });
      }
    } catch {
      setError("Could not reach the server. Check that it is running and try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-gate">
      <form className="auth-card" onSubmit={(event) => void submit(event)}>
        <div className="brand big"><Logo size={40} /><span>Berth</span></div>
        <h1>This server needs a token</h1>
        <p>
          {connection.remote ? `The remote server at ${connection.baseUrl} rejected the request.` : "This Berth server was started with BERTH_TOKEN."} Enter the
          bearer token to continue. It is stored only in this browser.
        </p>
        <label>
          Bearer token
          <input type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} autoFocus />
        </label>
        {error && <div className="form-error" role="alert">{error}</div>}
        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Checking token…" : "Connect"}</button>
        {connection.remote && (
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              saveRemoteConnection(null);
              onConnect(loadConnection());
            }}
          >
            Use local server
          </button>
        )}
        <p className="form-hint">The token is sent as <code>Authorization: Bearer …</code> on API requests. It is not put in page URLs.</p>
      </form>
    </div>
  );
}

interface FleetHomeProps {
  workspaces: Workspace[];
  loaded: boolean;
  loadError: string | null;
  counts: { needs: number; working: number; review: number; active: number };
  connectionLabel: string;
  filter: Filter;
  onFilter: (filter: Filter) => void;
  onOpen: (id: string) => void;
  onNew: () => void;
  onOrchestrate: () => void;
  onQuickOpen: () => void;
  onRetry: () => void;
  onBots: () => void;
  onIssues: () => void;
  onUsage: () => void;
}

function FleetHome({
  workspaces,
  loaded,
  loadError,
  counts,
  connectionLabel,
  filter,
  onFilter,
  onOpen,
  onNew,
  onOrchestrate,
  onQuickOpen,
  onRetry,
  onBots,
  onIssues,
  onUsage,
}: FleetHomeProps) {
  const active = workspaces.filter((workspace) => isActiveState(workspace.state));
  const closed = workspaces.filter((workspace) => !isActiveState(workspace.state));
  const shown = [...active, ...closed].filter((workspace) => filter === "all" || workspace.state === filter);

  return (
    <div className="fleet-home">
      <section className="hero">
        <div className="hero-copy">
          <div className="eyebrow">Local-first agent fleet</div>
          <h1>Give every coding agent its own berth.</h1>
          <p>
            Run Claude Code, Codex, or any CLI agent in parallel git worktrees. Watch live output, chat or use the raw terminal, annotate the diff, send
            notes back, and keep or drop the work. Your machine, your logins, your rules.
          </p>
          <div className="hero-actions">
            <button type="button" className="btn btn-primary" onClick={onNew}>
              <Icon name="plus" size={15} /> New workspace
            </button>
            <button type="button" className="btn btn-ghost" onClick={onOrchestrate}>
              <Icon name="split" size={15} /> Orchestrate a task
            </button>
            <button type="button" className="btn btn-ghost" onClick={onQuickOpen}>
              <Icon name="search" size={15} /> Quick open <kbd>Ctrl K</kbd>
            </button>
          </div>
          <div className="hero-machine">
            <span className="state-dot dot-working" /> Connected to <strong>{connectionLabel}</strong>
            <span className="hero-machine-note">Workspaces run on this machine. Pair another server in Machines.</span>
          </div>
        </div>
        <div className="hero-stats" aria-label="Fleet summary">
          <button type="button" className={`stat-card stat-needs ${counts.needs > 0 ? "is-alert" : ""}`} onClick={() => onFilter(filter === "needs_input" ? "all" : "needs_input")}>
            <span className="stat-label">Needs you</span>
            <strong>{loaded ? counts.needs : "–"}</strong>
            <span className="stat-note">waiting for a human</span>
          </button>
          <button type="button" className={`stat-card ${filter === "working" ? "is-selected" : ""}`} onClick={() => onFilter(filter === "working" ? "all" : "working")}>
            <span className="stat-label">Working</span>
            <strong>{loaded ? counts.working : "–"}</strong>
            <span className="stat-note">agents running now</span>
          </button>
          <button type="button" className={`stat-card ${filter === "review" ? "is-selected" : ""}`} onClick={() => onFilter(filter === "review" ? "all" : "review")}>
            <span className="stat-label">Ready for review</span>
            <strong>{loaded ? counts.review : "–"}</strong>
            <span className="stat-note">diffs waiting on you</span>
          </button>
          <button type="button" className={`stat-card ${filter === "all" ? "is-selected" : ""}`} onClick={() => onFilter("all")}>
            <span className="stat-label">All workspaces</span>
            <strong>{loaded ? workspaces.length : "–"}</strong>
            <span className="stat-note">active and closed</span>
          </button>
        </div>
      </section>

      {loadError && (
        <div className="panel-error" role="alert">
          <Icon name="alert" size={15} />
          {loadError}
          <button type="button" className="btn btn-ghost btn-small" onClick={onRetry}>Retry</button>
        </div>
      )}

      {!loaded && !loadError && <div className="panel-loading">Loading fleet…</div>}

      {loaded && workspaces.length === 0 && (
        <section className="start-grid">
          <div className="card start-card">
            <div className="step-number">1</div>
            <h3>Point Berth at a git repository</h3>
            <p>Each workspace gets a fresh worktree and its own branch. Your current checkout and uncommitted work stay untouched.</p>
            <button type="button" className="btn btn-primary btn-small" onClick={onNew}><Icon name="plus" size={13} /> Create a workspace</button>
          </div>
          <div className="card start-card">
            <div className="step-number">2</div>
            <h3>Pick any CLI agent</h3>
            <p>
              The command template gets the task through <code>{"{prompt}"}</code>. A fake demo agent is included, and Claude Code and Codex templates
              are ready if those CLIs are installed. Add your own commands in Settings.
            </p>
            <button type="button" className="btn btn-ghost btn-small" onClick={onBots}><Icon name="bot" size={13} /> Explore bots</button>
          </div>
          <div className="card start-card">
            <div className="step-number">3</div>
            <h3>Review, annotate, keep or drop</h3>
            <p>Read the diff, click a changed line to leave a note, send notes back as focused feedback, then merge the branch or drop it safely.</p>
            <code className="start-command">berth workspace create --repo . --title "My task" --task "..." --start</code>
          </div>
        </section>
      )}

      {loaded && workspaces.length > 0 && (
        <section className="fleet-section">
          <div className="section-head">
            <h2>{filter === "all" ? "Your berths" : FILTERS.find((entry) => entry.id === filter)?.label}</h2>
            <div className="filter-row inline">
              {FILTERS.map((entry) => (
                <button key={entry.id} type="button" className={`filter-chip ${filter === entry.id ? "is-active" : ""}`} onClick={() => onFilter(entry.id)}>
                  {entry.label}
                </button>
              ))}
            </div>
          </div>
          {shown.length === 0 ? (
            <div className="panel-empty card">
              <Icon name="search" size={26} />
              <h3>No workspaces in this view</h3>
              <p>Switch the filter to All, or create a new workspace for the next task.</p>
            </div>
          ) : (
            <div className="card-grid">
              {shown.map((workspace) => (
                <button key={workspace.id} type="button" className={`ws-card ws-card-${workspace.state}`} onClick={() => onOpen(workspace.id)}>
                  <div className="ws-card-top">
                    <span className={`state-badge state-${workspace.state}`}>
                      <span className="state-dot" />
                      {stateLabel(workspace.state)}
                    </span>
                    <span className="ws-card-time">{formatRelative(workspace.updated_at)}</span>
                  </div>
                  <h3>{workspace.title}</h3>
                  {workspace.state === "needs_input" && workspace.needs_reason && <p className="ws-card-needs">{workspace.needs_reason}</p>}
                  <div className="ws-card-meta">
                    <span><Icon name="files" size={12} /> {workspace.project_name}</span>
                    <span><Icon name="branch" size={12} /> {workspace.branch}</span>
                    <span><Icon name="server" size={12} /> {connectionLabel}</span>
                  </div>
                  <div className="ws-card-foot">
                    {workspace.summary && workspace.summary.changed ? (
                      <span className="ws-card-diff">
                        {workspace.summary.files} file(s) <b className="plus">+{workspace.summary.additions}</b> <b className="minus">−{workspace.summary.deletions}</b>
                      </span>
                    ) : (
                      <span className="muted">{workspace.pr_url ? `PR #${workspace.pr_number ?? ""}` : workspace.parent_id ? "Worker workspace" : workspace.child_count > 0 ? `Coordinator of ${workspace.child_count}` : "Open workspace"}</span>
                    )}
                    <span className="ws-card-open">Open <Icon name="chevron" size={12} /></span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      <section className="feature-grid">
        <button type="button" className="feature-card" onClick={onBots}>
          <Icon name="bot" size={19} />
          <strong>Bots &amp; automations</strong>
          <span>Slack, Linear, GitHub or generic webhooks. Schedules and triggers. SOUL.md and MEMORY.md stay editable.</span>
        </button>
        <button type="button" className="feature-card" onClick={onIssues}>
          <Icon name="plug" size={19} />
          <strong>Issues &amp; pull requests</strong>
          <span>List GitHub and Linear work when a token is set. Start a workspace from an issue in one click.</span>
        </button>
        <button type="button" className="feature-card" onClick={onUsage}>
          <Icon name="usage" size={19} />
          <strong>Honest usage</strong>
          <span>Shows reported limits and reset times. When an agent reports nothing, it says Unknown.</span>
        </button>
      </section>
    </div>
  );
}
