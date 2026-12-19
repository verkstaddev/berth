import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { api, base64FromFile } from "../api.js";
import { formatRelative } from "../lib/format.js";
import { renderMarkdown } from "../lib/markdown.js";
import type { AgentConfig, Message, SessionDetail, Workspace } from "../types.js";
import { Icon } from "./Icon.js";

interface ChatPanelProps {
  workspace: Workspace;
  agents: AgentConfig[];
  agentId: string;
  onAgentChange: (id: string) => void;
  detail: SessionDetail | null;
  loading: boolean;
  onSend: (content: string, attachments: string[]) => Promise<void>;
  onStop: () => Promise<void>;
  injected: { text: string; nonce: number } | null;
  onInjectedConsumed?: (nonce: number) => void;
}

function MessageView({ message }: { message: Message }) {
  if (message.role === "system") {
    let kind = "";
    try {
      kind = String((JSON.parse(message.meta ?? "{}") as { kind?: string }).kind ?? "");
    } catch {
      kind = "";
    }
    if (!message.content.trim()) return null;
    return (
      <div className={`msg msg-system ${kind ? `msg-${kind}` : ""}`}>
        <div className="msg-role">Berth</div>
        <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(message.content) }} />
      </div>
    );
  }
  return (
    <div className={`msg msg-${message.role}`}>
      <div className="msg-role">
        {message.role === "user" ? "You" : "Agent"}
        <span className="msg-time">{formatRelative(message.created_at)}</span>
      </div>
      {message.role === "assistant" ? (
        <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(message.content) }} />
      ) : (
        <div className="msg-plain">{message.content}</div>
      )}
    </div>
  );
}

export function ChatPanel({ workspace, agents, agentId, onAgentChange, detail, loading, onSend, onStop, injected, onInjectedConsumed }: ChatPanelProps) {
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [stopping, setStopping] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const onInjectedConsumedRef = useRef(onInjectedConsumed);
  onInjectedConsumedRef.current = onInjectedConsumed;
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  const running = Boolean(detail?.running) || workspace.state === "working";
  const messages = useMemo(() => detail?.messages ?? [], [detail?.messages]);
  const visibleMessages = messages.filter((message) => message.role !== "assistant" || message.content.trim() !== "");
  const lastMessage = messages[messages.length - 1];
  const lastLength = lastMessage?.content.length ?? 0;

  useEffect(() => {
    if (injected && injected.text) {
      setText((current) => {
        const separator = current.trim() === "" ? "" : current.endsWith("\n") ? "" : "\n";
        return `${current}${separator}${injected.text}`;
      });
      inputRef.current?.focus();
      onInjectedConsumedRef.current?.(injected.nonce);
    }
  }, [injected]);

  useEffect(() => {
    const element = scrollRef.current;
    if (element && stickToBottom.current) element.scrollTop = element.scrollHeight;
  }, [messages.length, lastLength, workspace.id, detail?.session.id]);

  const submit = async (): Promise<void> => {
    const content = text.trim();
    if (!content || sending) return;
    setSending(true);
    setError(null);
    try {
      await onSend(content, attachments);
      setText("");
      setAttachments([]);
      stickToBottom.current = true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send the message");
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  };

  const stop = async (): Promise<void> => {
    setStopping(true);
    setError(null);
    try {
      await onStop();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not stop the agent");
    } finally {
      setStopping(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  };

  const onDrop = async (event: DragEvent<HTMLDivElement>): Promise<void> => {
    event.preventDefault();
    setDragging(false);
    const fromTree = event.dataTransfer.getData("application/x-berth-file");
    if (fromTree) {
      setAttachments((current) => [...new Set([...current, ...fromTree.split("\n").filter(Boolean)])]);
      return;
    }
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length === 0) return;
    try {
      const uploaded: string[] = [];
      for (const file of files.slice(0, 8)) {
        const dataBase64 = await base64FromFile(file);
        const result = await api<{ path: string }>(`/api/workspaces/${workspace.id}/attachments`, {
          method: "POST",
          body: { name: file.name, dataBase64 },
        });
        uploaded.push(result.path);
      }
      setAttachments((current) => [...current, ...uploaded]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not attach the dropped file");
    }
  };

  return (
    <div className="chat-panel">
      {workspace.state === "needs_input" && (
        <div className="needs-banner" role="status">
          <Icon name="alert" size={18} />
          <div>
            <strong>Needs you.</strong> {workspace.needs_reason ?? "The agent is waiting for input."}
          </div>
        </div>
      )}
      <div
        className="chat-scroll"
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget;
          stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
        }}
      >
        {loading && messages.length === 0 && <div className="empty-hint">Loading conversation…</div>}
        {!loading && messages.length === 0 && (
          <div className="chat-empty">
            <div className="chat-empty-mark">
              <Icon name="chat" size={24} />
            </div>
            <h3>Give this berth a task.</h3>
            <p>
              The agent runs as a CLI command in its own git worktree. Ask a question, describe a change, or let it explain the repo. Messages and
              output stay here, and the Terminal tab shows the same session as raw output.
            </p>
            <div className="chat-prompts">
              {["Read the repository and list the main files.", "Add a small improvement and explain the change."].map((prompt) => (
                <button key={prompt} type="button" className="chip-btn" onClick={() => setText(prompt)}>
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        )}
        {visibleMessages.map((message) => (
          <MessageView key={message.id} message={message} />
        ))}
        {running && (lastMessage?.role !== "assistant" || lastMessage.content.trim() === "") && (
          <div className="typing" aria-label="Agent is working">
            <span />
            <span />
            <span />
          </div>
        )}
      </div>

      <div
        className={`composer ${dragging ? "composer-drag" : ""}`}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => void onDrop(event)}
      >
        {attachments.length > 0 && (
          <div className="attachment-row">
            {attachments.map((path) => (
              <span className="attachment-chip" key={path} title={path}>
                <Icon name="files" size={12} />
                {path.split(/[\\/]/).pop()}
                <button type="button" aria-label={`Remove attachment ${path}`} onClick={() => setAttachments((current) => current.filter((entry) => entry !== path))}>
                  <Icon name="x" size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={inputRef}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={running ? "Send input to the running agent…" : "Describe the task. Enter sends, Shift+Enter adds a line."}
          rows={3}
          aria-label="Message the agent"
        />
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="composer-row">
          <label className="composer-agent">
            <span>Agent</span>
            <select value={agentId} onChange={(event) => onAgentChange(event.target.value)} aria-label="Agent command">
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </label>
          <span className="composer-hint">Drop files or images here to attach them.</span>
          <div className="composer-actions">
            {running && (
              <button type="button" className="btn btn-ghost" onClick={() => void stop()} disabled={stopping}>
                <Icon name="stop" size={14} />
                {stopping ? "Stopping…" : "Stop"}
              </button>
            )}
            <button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={sending || text.trim() === ""}>
              <Icon name="send" size={14} />
              {sending ? "Sending…" : running ? "Send input" : "Send"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
