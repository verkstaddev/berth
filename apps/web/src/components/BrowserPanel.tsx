import { useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { Icon } from "./Icon.js";

interface BrowserPanelProps {
  onInsertPrompt: (text: string) => void;
}

interface DesignPick {
  selector?: string;
  html?: string;
  styles?: Record<string, string>;
}

const STYLE_ORDER = [
  "display",
  "position",
  "color",
  "background-color",
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "padding",
  "margin",
  "border",
  "border-radius",
  "width",
  "height",
  "gap",
  "flex-direction",
  "justify-content",
  "align-items",
  "text-align",
];

export function formatDesignPick(pick: DesignPick): string {
  const selector = (pick.selector ?? "").trim() || "unknown element";
  const html = (pick.html ?? "").trim().slice(0, 4000);
  const styles = pick.styles ?? {};
  const keys = [...STYLE_ORDER.filter((key) => styles[key]), ...Object.keys(styles).filter((key) => !STYLE_ORDER.includes(key))];
  const styleText = keys
    .filter((key) => typeof styles[key] === "string" && styles[key]!.trim() !== "")
    .slice(0, 30)
    .map((key) => `${key}: ${styles[key]};`)
    .join(" ");
  return [
    "Design pick from the browser preview",
    `Selector: ${selector}`,
    `HTML: ${html}`,
    `Styles: ${styleText || "none reported"}`,
  ].join("\n");
}

export function BrowserPanel({ onInsertPrompt }: BrowserPanelProps) {
  const [url, setUrl] = useState("http://localhost:5173");
  const [html, setHtml] = useState("");
  const [loadedUrl, setLoadedUrl] = useState("");
  const [design, setDesign] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingPick, setPendingPick] = useState<DesignPick | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const designRef = useRef(design);
  const tokenRef = useRef("");
  useEffect(() => {
    designRef.current = design;
  }, [design]);

  const sendDesignMode = (enabled: boolean): void => {
    if (!tokenRef.current) return;
    frameRef.current?.contentWindow?.postMessage({ type: "berth:design-mode", enabled, token: tokenRef.current }, "*");
  };

  useEffect(() => {
    const listener = (event: MessageEvent): void => {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      // Only accept picks while design mode is on, so page scripts cannot inject text at will.
      if (!designRef.current) return;
      const data = event.data as { type?: string; token?: string; payload?: DesignPick };
      // Require the per-load token so content from another page cannot forge a pick.
      if (!tokenRef.current || data?.token !== tokenRef.current) return;
      if (data?.type !== "berth:design-pick" || !data.payload) return;
      // Previewed pages are untrusted. Hold the pick until the user confirms it.
      setPendingPick(data.payload);
      setNotice("A picked element is ready. Insert it into the prompt or discard it.");
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [onInsertPrompt]);

  useEffect(() => {
    if (design) sendDesignMode(true);
  }, [design, html]);

  const load = async (): Promise<void> => {
    const target = url.trim();
    if (!target) {
      setError("Enter an http(s) URL to preview.");
      return;
    }
    setLoading(true);
    setError(null);
    setNotice(null);
    setPendingPick(null);
    setDesign(false);
    try {
      const result = await api<{ html: string; url: string; token: string }>(`/api/browser/preview?url=${encodeURIComponent(target)}`);
      tokenRef.current = result.token;
      setHtml(result.html);
      setLoadedUrl(result.url);
    } catch (cause) {
      tokenRef.current = "";
      setPendingPick(null);
      setHtml("");
      setLoadedUrl("");
      setError(cause instanceof Error ? cause.message : "Could not load the preview");
    } finally {
      setLoading(false);
    }
  };

  const toggleDesign = (): void => {
    const next = !design;
    setDesign(next);
    sendDesignMode(next);
    setNotice(next ? "Design mode on. Click an element in the page to send it to the chat prompt." : null);
  };

  return (
    <div className="browser-panel">
      <div className="browser-bar">
        <input
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void load();
          }}
          placeholder="http://localhost:5173"
          aria-label="Preview URL"
        />
        <button type="button" className="btn btn-primary btn-small" onClick={() => void load()} disabled={loading}>
          <Icon name="globe" size={13} />
          {loading ? "Loading…" : "Load"}
        </button>
        <button
          type="button"
          className={`btn btn-small ${design ? "btn-primary" : "btn-ghost"}`}
          onClick={toggleDesign}
          disabled={!html}
          aria-pressed={design}
          title="Click an element in the preview to send its selector, HTML and styles to the chat prompt"
        >
          <Icon name="search" size={13} />
          {design ? "Design mode: on" : "Design mode"}
        </button>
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
      {pendingPick && (
        <div className="panel-notice" role="status">
          <button
            type="button"
            className="btn btn-primary btn-small"
            onClick={() => {
              onInsertPrompt(`${formatDesignPick(pendingPick)}\n`);
              setPendingPick(null);
              setNotice("Element selector, HTML and styles were added to the chat prompt.");
            }}
          >
            Insert into prompt
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-small"
            onClick={() => {
              setPendingPick(null);
              setNotice(null);
            }}
          >
            Discard
          </button>
        </div>
      )}
      {!html && !loading && (
        <div className="panel-empty">
          <Icon name="globe" size={26} />
          <h3>Preview a page next to the agent</h3>
          <p>
            Enter the URL of a local dev server. Berth fetches the page on the server, so it works even when the page is on another localhost port. Turn
            on Design mode, click any element, and its selector, HTML and styles go into the agent prompt.
          </p>
        </div>
      )}
      {html && (
        <div className="browser-frame-wrap">
          <iframe
            ref={frameRef}
            className="browser-frame"
            title="Browser preview"
            data-testid="browser-preview"
            sandbox="allow-scripts allow-forms"
            srcDoc={html}
            onLoad={() => {
              if (design) sendDesignMode(true);
            }}
          />
          <div className="browser-url">{loadedUrl}</div>
        </div>
      )}
    </div>
  );
}
