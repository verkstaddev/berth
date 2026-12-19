import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, apiBase } from "../api.js";
import { formatRelative } from "../lib/format.js";
import { renderMarkdown } from "../lib/markdown.js";
import type { AgentConfig, Automation, Bot, BotFile, BotRun, Project } from "../types.js";
import { Icon } from "./Icon.js";

interface BotsPanelProps {
  projects: Project[];
  agents: AgentConfig[];
  onBack: () => void;
  onOpenWorkspace: (workspaceId: string) => void;
  onOpenSettings: () => void;
}

const PROVIDERS: Bot["provider"][] = ["generic", "slack", "github", "linear"];
const RUN_STATUS_LABEL: Record<string, string> = {
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  needs_input: "Needs you",
};

function webhookUrl(path: string): string {
  const base = apiBase();
  return base ? `${base}${path}` : `${window.location.origin}${path}`;
}

export function BotsPanel({ projects, agents, onBack, onOpenWorkspace, onOpenSettings }: BotsPanelProps) {
  const [bots, setBots] = useState<Bot[]>([]);
  const [runs, setRuns] = useState<BotRun[]>([]);
  const [automations, setAutomations] = useState<Automation[]>([]);
  const [autoRuns, setAutoRuns] = useState<any[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [files, setFiles] = useState<BotFile[]>([]);
  const [activeFile, setActiveFile] = useState<"SOUL.md" | "MEMORY.md">("SOUL.md");
  const [fileContent, setFileContent] = useState("");
  const [fileDirty, setFileDirty] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [secretInfo, setSecretInfo] = useState<{ label: string; url: string; secret: string } | null>(null);
  const [runTask, setRunTask] = useState("Add a short note about the project to agent-notes.md.");
  const [busy, setBusy] = useState<string | null>(null);

  const [newBot, setNewBot] = useState({
    name: "",
    projectId: projects[0]?.id ?? "",
    provider: "generic" as Bot["provider"],
    agentId: "fake-agent",
    autoPr: true,
  });

  const [newSchedule, setNewSchedule] = useState({ name: "Weekday morning", botId: "", prompt: "Review open changes and summarize what needs attention.", mode: "weekdays", hour: "9", cron: "0 9 * * 1-5" });
  const [newTrigger, setNewTrigger] = useState({ name: "On new pull request", botId: "", event: "pr_opened" as "pr_opened" | "check_failed" | "webhook", prompt: "Review this change and suggest the next step.\n\n{{summary}}\n\n{{payload}}" });

  const load = useCallback(async (quiet = false) => {
    try {
      if (!quiet) setError(null);
      const [botsResult, automationsResult] = await Promise.all([
        api<{ bots: Bot[]; runs: BotRun[] }>("/api/bots"),
        api<{ automations: Automation[]; runs: any[] }>("/api/automations"),
      ]);
      setBots(botsResult.bots);
      setRuns(botsResult.runs);
      setAutomations(automationsResult.automations);
      setAutoRuns(automationsResult.runs);
      setSelectedId((current) => current ?? botsResult.bots[0]?.id ?? null);
      setNewBot((current) => ({ ...current, projectId: current.projectId || projects[0]?.id || "", agentId: current.agentId || agents[0]?.id || "fake-agent" }));
      setNewSchedule((current) => ({ ...current, botId: current.botId || botsResult.bots[0]?.id || "" }));
      setNewTrigger((current) => ({ ...current, botId: current.botId || botsResult.bots[0]?.id || "" }));
    } catch (cause) {
      if (!quiet) setError(cause instanceof Error ? cause.message : "Could not load bots");
    }
  }, [agents, projects]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const timer = window.setInterval(() => void load(true), 2500);
    return () => window.clearInterval(timer);
  }, [load]);

  const loadFiles = useCallback(async (botId: string) => {
    try {
      const result = await api<{ files: BotFile[] }>(`/api/bots/${botId}/files`);
      setFiles(result.files);
      const file = result.files.find((entry) => entry.name === activeFile) ?? result.files[0];
      if (file) {
        setActiveFile(file.name as "SOUL.md" | "MEMORY.md");
        setFileContent(file.content);
        setFileDirty(false);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load the bot files");
    }
  }, [activeFile]);

  useEffect(() => {
    // File switches are handled by switchFile; only reload when the bot changes.
    if (selectedId) void loadFiles(selectedId);
  }, [selectedId]);

  const selected = bots.find((bot) => bot.id === selectedId) ?? null;

  const switchFile = (name: "SOUL.md" | "MEMORY.md"): void => {
    const file = files.find((entry) => entry.name === name);
    setActiveFile(name);
    setFileContent(file?.content ?? "");
    setFileDirty(false);
  };

  const saveFile = async (): Promise<void> => {
    if (!selectedId) return;
    setBusy("save-file");
    setError(null);
    setNotice(null);
    try {
      const result = await api<{ name: string; content: string }>(`/api/bots/${selectedId}/files/${encodeURIComponent(activeFile)}`, {
        method: "PUT",
        body: { content: fileContent },
      });
      setFiles((current) => current.map((entry) => (entry.name === activeFile ? { ...entry, content: result.content } : entry)));
      setFileDirty(false);
      setNotice(`${activeFile} saved. The next run uses it.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the file");
    } finally {
      setBusy(null);
    }
  };

  const createBot = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy("create-bot");
    setError(null);
    setNotice(null);
    setSecretInfo(null);
    try {
      const result = await api<{ bot: Bot; webhookSecret: string }>("/api/bots", {
        method: "POST",
        body: {
          name: newBot.name.trim(),
          projectId: newBot.projectId,
          provider: newBot.provider,
          agentConfigId: newBot.agentId,
          autoPr: newBot.autoPr,
        },
      });
      setNewBot((current) => ({ ...current, name: "" }));
      setSecretInfo({ label: "Bot created", url: webhookUrl(result.bot.webhook_url), secret: result.webhookSecret });
      setSelectedId(result.bot.id);
      setNotice(`Bot "${result.bot.name}" created.`);
      await load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create the bot");
    } finally {
      setBusy(null);
    }
  };

  const toggleBot = async (bot: Bot): Promise<void> => {
    setBusy("toggle-bot");
    setError(null);
    setNotice(null);
    try {
      const result = await api<{ bot: Bot }>(`/api/bots/${bot.id}`, { method: "PATCH", body: { enabled: !bot.enabled } });
      setNotice(result.bot.enabled ? `Bot "${bot.name}" resumed. Webhooks, schedules and manual runs work again.` : `Bot "${bot.name}" paused. Webhooks and schedules skip it.`);
      await load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update the bot");
    } finally {
      setBusy(null);
    }
  };

  const deleteBot = async (bot: Bot): Promise<void> => {
    if (!window.confirm(`Delete bot "${bot.name}" and its Markdown files?`)) return;
    try {
      await api(`/api/bots/${bot.id}`, { method: "DELETE" });
      if (selectedId === bot.id) setSelectedId(null);
      setNotice(`Bot "${bot.name}" deleted.`);
      await load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete the bot");
    }
  };

  const runBot = async (): Promise<void> => {
    if (!selectedId || !runTask.trim()) return;
    setBusy("run-bot");
    setError(null);
    setNotice(null);
    try {
      const result = await api<{ run: BotRun; workspace_id: string | null }>(`/api/bots/${selectedId}/run`, { method: "POST", body: { task: runTask.trim() } });
      setNotice(`Run ${result.run.id.slice(0, 12)} started${result.workspace_id ? ` in workspace ${result.workspace_id}` : ""}.`);
      await load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start the bot run");
    } finally {
      setBusy(null);
    }
  };

  const addSchedule = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy("add-schedule");
    setError(null);
    try {
      const cron = newSchedule.mode === "weekdays" ? `0 ${Number(newSchedule.hour)} * * 1-5` : newSchedule.cron.trim();
      await api("/api/automations", { method: "POST", body: { name: newSchedule.name, botId: newSchedule.botId, kind: "schedule", cron, prompt: newSchedule.prompt } });
      setNotice(`Schedule "${newSchedule.name}" added (${cron}).`);
      setNewSchedule((current) => ({ ...current, name: "" }));
      await load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not add the schedule");
    } finally {
      setBusy(null);
    }
  };

  const addTrigger = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy("add-trigger");
    setError(null);
    try {
      const result = await api<{ automation: Automation; webhookSecret: string | null }>("/api/automations", {
        method: "POST",
        body: { name: newTrigger.name, botId: newTrigger.botId, kind: "trigger", event: newTrigger.event, prompt: newTrigger.prompt },
      });
      setNotice(`Trigger "${newTrigger.name}" added for ${newTrigger.event}.`);
      if (result.webhookSecret) {
        setSecretInfo({ label: "Webhook trigger created", url: webhookUrl(`/api/webhooks/${bots.find((bot) => bot.id === newTrigger.botId)?.provider ?? "generic"}/${newTrigger.botId}`), secret: result.webhookSecret });
      }
      setNewTrigger((current) => ({ ...current, name: "" }));
      await load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not add the trigger");
    } finally {
      setBusy(null);
    }
  };

  const runAutomation = async (automation: Automation): Promise<void> => {
    setBusy(`run-${automation.id}`);
    setError(null);
    try {
      await api(`/api/automations/${automation.id}/run`, { method: "POST", body: { summary: "Manual run from the dashboard." } });
      setNotice(`Automation "${automation.name}" started.`);
      await load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not run the automation");
    } finally {
      setBusy(null);
    }
  };

  const deleteAutomation = async (automation: Automation): Promise<void> => {
    if (!window.confirm(`Delete automation "${automation.name}"?`)) return;
    try {
      await api(`/api/automations/${automation.id}`, { method: "DELETE" });
      await load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete the automation");
    }
  };

  const botName = (id: string): string => bots.find((bot) => bot.id === id)?.name ?? id;
  const noProjects = projects.length === 0;

  return (
    <div className="page bots-page">
      <div className="page-head">
        <div>
          <button type="button" className="btn btn-ghost btn-small back-btn" onClick={onBack}>← Fleet</button>
          <h1>Bots &amp; automations</h1>
          <p>Ask a bot from Slack, Linear or GitHub, run it by hand, or put it on a schedule. Bot behavior lives in editable Markdown files.</p>
        </div>
        <button type="button" className="btn btn-ghost btn-small" onClick={() => void load()}>
          <Icon name="refresh" size={13} /> Refresh
        </button>
      </div>

      {error && <div className="panel-error" role="alert"><Icon name="alert" size={15} />{error}</div>}
      {notice && <div className="panel-notice" role="status"><Icon name="check" size={15} />{notice}</div>}
      {secretInfo && (
        <div className="secret-card">
          <strong>{secretInfo.label}.</strong> Signing secrets are shown once. Save them now.
          <div><span>Webhook URL</span><code>{secretInfo.url}</code></div>
          <div><span>Signing secret</span><code>{secretInfo.secret}</code></div>
          <button type="button" className="btn btn-ghost btn-small" onClick={() => setSecretInfo(null)}>Hide</button>
        </div>
      )}

      {noProjects ? (
        <div className="panel-empty card">
          <Icon name="bot" size={28} />
          <h3>Add a repository first</h3>
          <p>Bots run in workspaces created from a project. Create a workspace from a git repository, then come back here.</p>
          <button type="button" className="btn btn-primary" onClick={onBack}>Go to fleet</button>
        </div>
      ) : (
        <>
          <div className="bots-grid">
            <section className="card">
              <h2>Bots</h2>
              <div className="bot-list">
                {bots.length === 0 && <div className="empty-hint">No bots yet. Create one below.</div>}
                {bots.map((bot) => (
                  <button key={bot.id} type="button" className={`bot-item ${selectedId === bot.id ? "is-selected" : ""}`} onClick={() => setSelectedId(bot.id)}>
                    <span className={`state-dot dot-${bot.enabled ? "working" : "dropped"}`} />
                    <span className="bot-item-main">
                      <strong>{bot.name}</strong>
                      <span>{bot.provider} · {projects.find((project) => project.id === bot.project_id)?.name ?? "project"} · auto PR {bot.auto_pr ? "on" : "off"}</span>
                    </span>
                    <span className="bot-item-arrow"><Icon name="chevron" size={14} /></span>
                  </button>
                ))}
              </div>
              <form className="form-grid" onSubmit={(event) => void createBot(event)}>
                <h3>New bot</h3>
                <label>
                  Name
                  <input value={newBot.name} onChange={(event) => setNewBot({ ...newBot, name: event.target.value })} placeholder="Triage bot" required />
                </label>
                <div className="form-row">
                  <label>
                    Project
                    <select value={newBot.projectId} onChange={(event) => setNewBot({ ...newBot, projectId: event.target.value })}>
                      {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                    </select>
                  </label>
                  <label>
                    Provider
                    <select value={newBot.provider} onChange={(event) => setNewBot({ ...newBot, provider: event.target.value as Bot["provider"] })}>
                      {PROVIDERS.map((provider) => <option key={provider} value={provider}>{provider}</option>)}
                    </select>
                  </label>
                </div>
                <label>
                  Agent
                  <select value={newBot.agentId} onChange={(event) => setNewBot({ ...newBot, agentId: event.target.value })}>
                    {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                  </select>
                </label>
                <label className="check-label">
                  <input type="checkbox" checked={newBot.autoPr} onChange={(event) => setNewBot({ ...newBot, autoPr: event.target.checked })} />
                  Open a pull request when the agent finishes with changes
                </label>
                <div className="form-actions">
                  <button type="submit" className="btn btn-primary btn-small" disabled={busy === "create-bot" || !newBot.name.trim() || !newBot.projectId}>
                    <Icon name="plus" size={13} /> {busy === "create-bot" ? "Creating…" : "Create bot"}
                  </button>
                  <button type="button" className="btn btn-ghost btn-small" onClick={onOpenSettings}>
                    <Icon name="settings" size={13} /> Tokens &amp; settings
                  </button>
                </div>
                <p className="form-hint">
                  Webhook URL: <code>{webhookUrl("/api/webhooks/")}&lt;provider&gt;/&lt;bot id&gt;</code>. Write prompts with <code>{"{{summary}}"}</code> or <code>{"{{payload}}"}</code> for trigger runs.
                </p>
              </form>
            </section>

            <section className="card bot-detail">
              {!selected ? (
                <div className="panel-empty">
                  <Icon name="bot" size={26} />
                  <h3>Select or create a bot</h3>
                  <p>Each bot has a SOUL.md (how it works), a MEMORY.md (what it learned), a webhook, and an optional automatic pull request.</p>
                </div>
              ) : (
                <>
                  <div className="bot-detail-head">
                    <div>
                      <h2>{selected.name}</h2>
                      <p className="muted">
                        {selected.provider} · {selected.enabled ? "enabled" : "paused"} · webhook <code>{selected.webhook_url}</code> · {selected.has_webhook_secret ? "signing secret set" : "no signing secret"}
                      </p>
                    </div>
                    <div className="bot-detail-actions">
                      <button type="button" className="btn btn-ghost btn-small" onClick={() => void toggleBot(selected)} disabled={busy !== null}>
                        <Icon name={selected.enabled ? "stop" : "refresh"} size={13} /> {selected.enabled ? "Pause bot" : "Resume bot"}
                      </button>
                      <button type="button" className="btn btn-danger btn-small" onClick={() => void deleteBot(selected)}>
                        <Icon name="trash" size={13} /> Delete bot
                      </button>
                    </div>
                  </div>
                  <div className="bot-run-row">
                    <label>
                      Run now with task
                      <input value={runTask} onChange={(event) => setRunTask(event.target.value)} placeholder="What should the bot do?" />
                    </label>
                    <button type="button" className="btn btn-primary btn-small" onClick={() => void runBot()} disabled={busy === "run-bot" || !runTask.trim() || !selected.enabled}>
                      <Icon name="send" size={13} /> {busy === "run-bot" ? "Starting…" : "Run bot"}
                    </button>
                  </div>
                  <div className="bot-files-head">
                    <div className="seg-control" role="tablist" aria-label="Bot Markdown files">
                      {(["SOUL.md", "MEMORY.md"] as const).map((name) => (
                        <button key={name} type="button" role="tab" aria-selected={activeFile === name} className={activeFile === name ? "is-active" : ""} onClick={() => switchFile(name)}>
                          {name}
                        </button>
                      ))}
                    </div>
                    <label className="check-label compact">
                      <input type="checkbox" checked={showPreview} onChange={(event) => setShowPreview(event.target.checked)} /> Preview
                    </label>
                    <button type="button" className="btn btn-primary btn-small" onClick={() => void saveFile()} disabled={!fileDirty || busy === "save-file"}>
                      <Icon name="check" size={13} /> {busy === "save-file" ? "Saving…" : fileDirty ? "Save file" : "Saved"}
                    </button>
                  </div>
                  <div className={`bot-editor ${showPreview ? "with-preview" : ""}`}>
                    <textarea
                      aria-label={`${activeFile} content`}
                      value={fileContent}
                      onChange={(event) => {
                        setFileContent(event.target.value);
                        setFileDirty(true);
                      }}
                      rows={16}
                      spellCheck={false}
                    />
                    {showPreview && <div className="md bot-preview" dangerouslySetInnerHTML={{ __html: renderMarkdown(fileContent) }} />}
                  </div>
                  <p className="form-hint">Stored at <code>{"<data folder>"}/bots/{selected.id}/{activeFile}</code>. You can also edit these files directly on disk.</p>
                </>
              )}
            </section>
          </div>

          <section className="card">
            <h2>Recent bot runs</h2>
            {runs.length === 0 ? (
              <div className="empty-hint">No runs yet. Run a bot by hand or send a signed webhook to its URL.</div>
            ) : (
              <div className="table-scroll">
                <table className="data-table">
                  <thead><tr><th>Bot</th><th>Trigger</th><th>Status</th><th>Result</th><th>When</th><th /></tr></thead>
                  <tbody>
                    {runs.slice(0, 20).map((run) => (
                      <tr key={run.id}>
                        <td>{botName(run.bot_id)}</td>
                        <td><code>{run.trigger}</code></td>
                        <td><span className={`state-badge state-${run.status === "needs_input" ? "needs_input" : run.status === "failed" ? "needs_input" : run.status === "running" ? "working" : "review"}`}>{RUN_STATUS_LABEL[run.status] ?? run.status}</span></td>
                        <td className="cell-wrap">{run.error ? <span className="text-danger">{run.error}</span> : run.note ?? "…"}{run.pr_url && <> · <a href={run.pr_url} target="_blank" rel="noreferrer">PR</a></>}</td>
                        <td>{formatRelative(run.created_at)}</td>
                        <td>{run.workspace_id && <button type="button" className="btn btn-ghost btn-small" onClick={() => onOpenWorkspace(run.workspace_id!)}>Open</button>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="card">
            <h2>Schedules &amp; triggers</h2>
            <div className="automation-forms">
              <form className="form-grid" onSubmit={(event) => void addSchedule(event)}>
                <h3><Icon name="clock" size={15} /> Schedule</h3>
                <label>
                  Name
                  <input value={newSchedule.name} onChange={(event) => setNewSchedule({ ...newSchedule, name: event.target.value })} required />
                </label>
                <label>
                  Bot
                  <select value={newSchedule.botId} onChange={(event) => setNewSchedule({ ...newSchedule, botId: event.target.value })} required>
                    <option value="">Choose a bot…</option>
                    {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
                  </select>
                </label>
                <div className="form-row">
                  <label>
                    When
                    <select value={newSchedule.mode} onChange={(event) => setNewSchedule({ ...newSchedule, mode: event.target.value })}>
                      <option value="weekdays">Every weekday at…</option>
                      <option value="cron">Custom cron</option>
                    </select>
                  </label>
                  {newSchedule.mode === "weekdays" ? (
                    <label>
                      Hour (0–23, server time)
                      <input type="number" min={0} max={23} value={newSchedule.hour} onChange={(event) => setNewSchedule({ ...newSchedule, hour: event.target.value })} />
                    </label>
                  ) : (
                    <label>
                      Cron (minute hour day month weekday)
                      <input value={newSchedule.cron} onChange={(event) => setNewSchedule({ ...newSchedule, cron: event.target.value })} placeholder="0 9 * * 1-5" />
                    </label>
                  )}
                </div>
                <label>
                  Prompt
                  <textarea value={newSchedule.prompt} onChange={(event) => setNewSchedule({ ...newSchedule, prompt: event.target.value })} rows={2} required />
                </label>
                <div className="form-actions">
                  <button type="submit" className="btn btn-primary btn-small" disabled={busy === "add-schedule" || !newSchedule.botId}>
                    <Icon name="plus" size={13} /> Add schedule
                  </button>
                </div>
              </form>

              <form className="form-grid" onSubmit={(event) => void addTrigger(event)}>
                <h3><Icon name="plug" size={15} /> Trigger</h3>
                <label>
                  Name
                  <input value={newTrigger.name} onChange={(event) => setNewTrigger({ ...newTrigger, name: event.target.value })} required />
                </label>
                <div className="form-row">
                  <label>
                    Bot
                    <select value={newTrigger.botId} onChange={(event) => setNewTrigger({ ...newTrigger, botId: event.target.value })} required>
                      <option value="">Choose a bot…</option>
                      {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
                    </select>
                  </label>
                  <label>
                    Event
                    <select value={newTrigger.event} onChange={(event) => setNewTrigger({ ...newTrigger, event: event.target.value as typeof newTrigger.event })}>
                      <option value="pr_opened">Pull request opened (GitHub webhook)</option>
                      <option value="check_failed">Check failed (GitHub webhook)</option>
                      <option value="webhook">Generic webhook</option>
                    </select>
                  </label>
                </div>
                <label>
                  Prompt template
                  <textarea value={newTrigger.prompt} onChange={(event) => setNewTrigger({ ...newTrigger, prompt: event.target.value })} rows={3} required />
                </label>
                <div className="form-actions">
                  <button type="submit" className="btn btn-primary btn-small" disabled={busy === "add-trigger" || !newTrigger.botId}>
                    <Icon name="plus" size={13} /> Add trigger
                  </button>
                </div>
              </form>
            </div>

            {automations.length === 0 ? (
              <div className="empty-hint">No automations yet.</div>
            ) : (
              <div className="table-scroll">
                <table className="data-table">
                  <thead><tr><th>Name</th><th>Kind</th><th>When</th><th>Bot</th><th>Last run</th><th>Result</th><th /></tr></thead>
                  <tbody>
                    {automations.map((automation) => {
                      const lastRun = autoRuns.find((run) => run.automation_id === automation.id);
                      const lastWorkspace = lastRun?.workspace_id ? workspacesFromBotRuns(runs, lastRun.workspace_id) : null;
                      return (
                        <tr key={automation.id}>
                          <td>{automation.name}</td>
                          <td>{automation.kind}</td>
                          <td><code>{automation.kind === "schedule" ? automation.cron : automation.event}</code></td>
                          <td>{botName(automation.bot_id)}</td>
                          <td>{formatRelative(automation.last_run_at)}</td>
                          <td>{lastRun ? (lastWorkspace ? <button type="button" className="btn btn-ghost btn-small" onClick={() => onOpenWorkspace(lastRun.workspace_id)}>Open workspace</button> : <span className={`state-badge state-${lastRun.status === "running" ? "working" : lastRun.status === "needs_input" || lastRun.status === "failed" ? "needs_input" : "review"}`}>{RUN_STATUS_LABEL[lastRun.status] ?? lastRun.status}</span>) : "—"}</td>
                          <td className="row-actions">
                            <button type="button" className="btn btn-ghost btn-small" onClick={() => void runAutomation(automation)} disabled={busy === `run-${automation.id}`}>Run now</button>
                            <button type="button" className="icon-btn" aria-label={`Delete automation ${automation.name}`} onClick={() => void deleteAutomation(automation)}><Icon name="trash" size={13} /></button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function workspacesFromBotRuns(runs: BotRun[], workspaceId: string): BotRun | null {
  return runs.find((run) => run.workspace_id === workspaceId) ?? null;
}
