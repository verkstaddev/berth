import { clampRatio } from "./format.js";

export type TabKind = "chat" | "terminal" | "diff" | "files" | "browser";

export interface PaneTab {
  id: string;
  kind: TabKind;
}

export interface PaneNode {
  type: "pane";
  id: string;
  tabs: PaneTab[];
  activeTabId: string | null;
}

export interface SplitNode {
  type: "split";
  id: string;
  direction: "row" | "col";
  ratio: number;
  first: LayoutNode;
  second: LayoutNode;
}

export type LayoutNode = PaneNode | SplitNode;

export const TAB_KINDS: TabKind[] = ["chat", "terminal", "diff", "files", "browser"];

export const TAB_TITLES: Record<TabKind, string> = {
  chat: "Chat",
  terminal: "Terminal",
  diff: "Diff",
  files: "Files",
  browser: "Browser",
};

function collectIds(node: LayoutNode, prefix: string): string[] {
  const own = node.id.startsWith(`${prefix}-`) ? [node.id] : [];
  if (node.type === "pane") return own;
  return [...own, ...collectIds(node.first, prefix), ...collectIds(node.second, prefix)];
}

function nextId(root: LayoutNode, prefix: string): string {
  const ids = new Set(collectIds(root, prefix));
  let index = 1;
  while (ids.has(`${prefix}-${index}`)) index += 1;
  return `${prefix}-${index}`;
}

function nextTabId(pane: PaneNode, kind: TabKind): string {
  const ids = new Set(pane.tabs.map((tab) => tab.id));
  if (!ids.has(`tab-${kind}`)) return `tab-${kind}`;
  let index = 2;
  while (ids.has(`tab-${kind}-${index}`)) index += 1;
  return `tab-${kind}-${index}`;
}

function makePane(id: string, kind: TabKind): PaneNode {
  const tab: PaneTab = { id: `tab-${kind}`, kind };
  return { type: "pane", id, tabs: [tab], activeTabId: tab.id };
}

export function defaultLayout(): LayoutNode {
  return {
    type: "pane",
    id: "pane-1",
    tabs: [
      { id: "tab-chat", kind: "chat" },
      { id: "tab-diff", kind: "diff" },
      { id: "tab-files", kind: "files" },
      { id: "tab-browser", kind: "browser" },
    ],
    activeTabId: "tab-chat",
  };
}

export function listPanes(node: LayoutNode): PaneNode[] {
  if (node.type === "pane") return [node];
  return [...listPanes(node.first), ...listPanes(node.second)];
}

export function findPane(node: LayoutNode, paneId: string): PaneNode | null {
  return listPanes(node).find((pane) => pane.id === paneId) ?? null;
}

/** Add a tab to a pane, or focus the existing tab of that kind in the same pane. */
export function openTab(root: LayoutNode, paneId: string, kind: TabKind): LayoutNode {
  const visit = (node: LayoutNode): LayoutNode => {
    if (node.type === "pane") {
      if (node.id !== paneId) return node;
      const existing = node.tabs.find((tab) => tab.kind === kind);
      if (existing) return { ...node, activeTabId: existing.id };
      const tab: PaneTab = { id: nextTabId(node, kind), kind };
      return { ...node, tabs: [...node.tabs, tab], activeTabId: tab.id };
    }
    return { ...node, first: visit(node.first), second: visit(node.second) };
  };
  return visit(root);
}

export function setActiveTab(root: LayoutNode, paneId: string, tabId: string): LayoutNode {
  const visit = (node: LayoutNode): LayoutNode => {
    if (node.type === "pane") {
      if (node.id !== paneId || !node.tabs.some((tab) => tab.id === tabId)) return node;
      return { ...node, activeTabId: tabId };
    }
    return { ...node, first: visit(node.first), second: visit(node.second) };
  };
  return visit(root);
}

/** Remove a tab or an empty pane. The final tab of the final pane stays open. */
export function closeTab(root: LayoutNode, paneId: string, tabId: string): LayoutNode {
  const removePane = (node: LayoutNode): LayoutNode | null => {
    if (node.type === "pane") return node.id === paneId ? null : node;
    const first = removePane(node.first);
    const second = removePane(node.second);
    if (!first) return second;
    if (!second) return first;
    return { ...node, first, second };
  };
  const visit = (node: LayoutNode): LayoutNode => {
    if (node.type === "pane") {
      if (node.id !== paneId) return node;
      const index = node.tabs.findIndex((tab) => tab.id === tabId);
      if (index === -1) return node;
      if (node.tabs.length === 1) return node;
      const tabs = node.tabs.filter((tab) => tab.id !== tabId);
      let activeTabId = node.activeTabId;
      if (activeTabId === tabId) activeTabId = (tabs[Math.min(index, tabs.length - 1)] ?? tabs[0] ?? null)?.id ?? null;
      return { ...node, tabs, activeTabId };
    }
    return { ...node, first: visit(node.first), second: visit(node.second) };
  };
  const updated = visit(root);
  const target = findPane(updated, paneId);
  if (target && target.tabs.length === 1 && listPanes(updated).length > 1) {
    return removePane(updated) ?? updated;
  }
  return updated;
}

/** Split a pane to the right and put a new tab in the new pane. */
export function splitPane(root: LayoutNode, paneId: string, kind: TabKind, direction: "row" | "col" = "row"): LayoutNode {
  const visit = (node: LayoutNode): LayoutNode => {
    if (node.type === "pane") {
      if (node.id !== paneId) return node;
      const id = nextId(root, "pane");
      const pane: LayoutNode = { ...node, id };
      return {
        type: "split",
        id: nextId(root, "split"),
        direction,
        ratio: 0.5,
        first: node,
        second: makePane(pane.id, kind),
      };
    }
    return { ...node, first: visit(node.first), second: visit(node.second) };
  };
  return visit(root);
}

export function closePane(root: LayoutNode, paneId: string): LayoutNode {
  const removePane = (node: LayoutNode): LayoutNode | null => {
    if (node.type === "pane") return node.id === paneId ? null : node;
    const first = removePane(node.first);
    const second = removePane(node.second);
    if (!first) return second;
    if (!second) return first;
    return { ...node, first, second };
  };
  if (root.type === "pane") return root;
  return removePane(root) ?? root;
}

export function setSplitRatio(root: LayoutNode, splitId: string, ratio: number): LayoutNode {
  const next = clampRatio(ratio);
  const visit = (node: LayoutNode): LayoutNode => {
    if (node.type === "pane") return node;
    const updated = {
      ...node,
      first: visit(node.first),
      second: visit(node.second),
    };
    return node.id === splitId ? { ...updated, ratio: next } : updated;
  };
  return visit(root);
}

/** Never restore a layout with no panes from untrusted localStorage. */
export function parseStoredLayout(raw: string | null): LayoutNode {
  if (!raw) return defaultLayout();
  try {
    const data = JSON.parse(raw) as LayoutNode;
    const valid = (node: unknown): boolean => {
      if (typeof node !== "object" || node === null) return false;
      const value = node as Record<string, unknown>;
      if (value.type === "pane") {
        return (
          typeof value.id === "string" &&
          Array.isArray(value.tabs) &&
          value.tabs.length > 0 &&
          value.tabs.every((tab) => {
            const entry = tab as Record<string, unknown>;
            return typeof entry.id === "string" && TAB_KINDS.includes(entry.kind as TabKind);
          })
        );
      }
      if (value.type === "split") {
        return typeof value.id === "string" && typeof value.ratio === "number" && valid(value.first) && valid(value.second);
      }
      return false;
    };
    return valid(data) ? data : defaultLayout();
  } catch {
    return defaultLayout();
  }
}
