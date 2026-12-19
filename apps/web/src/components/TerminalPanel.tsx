import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { wsUrl } from "../api.js";
import { TERMINAL_THEME } from "../lib/themes.js";
import { Icon } from "./Icon.js";

interface TerminalPanelProps {
  sessionId: string | null;
  sessionTitle?: string;
}

export function TerminalPanel({ sessionId, sessionTitle }: TerminalPanelProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [connected, setConnected] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !sessionId) return undefined;
    let disposed = false;
    let retryTimer: number | null = null;
    setError(null);
    const terminal = new Terminal({
      cursorBlink: true,
      convertEol: true,
      fontSize: 12.5,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      theme: TERMINAL_THEME,
      scrollback: 5000,
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    try {
      fit.fit();
    } catch {
      // The host can have zero size during first layout; ResizeObserver fits again.
    }
    terminal.writeln("\x1b[38;5;108mConnecting to the session stream…\x1b[0m");

    const socket = new WebSocket(wsUrl(sessionId));
    socket.onopen = () => {
      setConnected(true);
      setError(null);
      try {
        fit.fit();
      } catch {
        // Ignore.
      }
    };
    socket.onmessage = (event) => {
      try {
        const message = JSON.parse(String(event.data)) as { type?: string; data?: string; running?: boolean; status?: string };
        if (message.type === "replay") {
          terminal.reset();
          if (message.data) terminal.write(message.data);
          else terminal.writeln("\x1b[2mNo output yet. Send a message and the raw output appears here.\x1b[0m");
        } else if (message.type === "output" && typeof message.data === "string") {
          terminal.write(message.data);
        } else if (message.type === "status") {
          setRunning(Boolean(message.running ?? message.status === "running"));
        }
      } catch {
        // Ignore malformed frames.
      }
    };
    socket.onerror = () => {
      if (!disposed) setError("The terminal stream closed. Reconnecting…");
    };
    socket.onclose = (event) => {
      setConnected(false);
      if (disposed) return;
      if (event.code === 1000 || event.code === 1005) return;
      if (event.code === 1008) {
        setError(event.reason || "The terminal stream was refused. Check the access token.");
        return;
      }
      setError(event.reason || "The terminal stream closed. Reconnecting…");
      retryTimer = window.setTimeout(() => setAttempt((current) => current + 1), 1500);
    };
    const disposable = terminal.onData((data) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "input", data }));
    });
    const observer = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        // Ignore.
      }
    });
    observer.observe(host);

    return () => {
      disposed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      observer.disconnect();
      disposable.dispose();
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.close();
      terminal.dispose();
    };
  }, [sessionId, attempt]);

  if (!sessionId) {
    return (
      <div className="panel-empty">
        <Icon name="terminal" size={26} />
        <h3>No terminal yet</h3>
        <p>Send a message in Chat first. Chat and Terminal are two views of the same agent session, so the raw output starts here as soon as there is a session.</p>
      </div>
    );
  }

  return (
    <div className="terminal-panel">
      <div className="terminal-bar">
        <span className={`terminal-dot ${running ? "is-live" : connected ? "is-idle" : "is-off"}`} />
        <span className="terminal-title">{sessionTitle ?? "Session"} · raw output</span>
        <span className="terminal-state">{running ? "agent running" : connected ? "connected · idle" : "disconnected"}</span>
      </div>
      {error && <div className="form-error terminal-error" role="alert">{error}</div>}
      <div className="terminal-host" ref={hostRef} data-testid="terminal-host" />
      <div className="terminal-note">
        Keyboard input goes to the agent's stdin. Berth runs agents without a pseudo-terminal, so full-screen TUI apps may not draw their interface here; chat input always works.
      </div>
    </div>
  );
}
