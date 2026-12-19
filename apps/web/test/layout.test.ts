import { describe, expect, it } from "vitest";
import {
  TAB_KINDS,
  TAB_TITLES,
  closePane,
  closeTab,
  defaultLayout,
  findPane,
  listPanes,
  openTab,
  parseStoredLayout,
  setActiveTab,
  setSplitRatio,
  splitPane,
  type LayoutNode,
  type PaneNode,
} from "../src/lib/layout.js";

function ids(layout: LayoutNode): string[] {
  return listPanes(layout).map((pane) => pane.id);
}

function customPane(overrides: Partial<PaneNode> = {}): PaneNode {
  return {
    type: "pane",
    id: "pane-1",
    tabs: [{ id: "tab-chat", kind: "chat" }],
    activeTabId: "tab-chat",
    ...overrides,
  };
}

describe("default layout and metadata", () => {
  it("starts with one pane holding chat, diff, files and browser tabs", () => {
    const layout = defaultLayout();
    expect(layout.type).toBe("pane");
    if (layout.type !== "pane") throw new Error("expected pane");
    expect(layout.id).toBe("pane-1");
    expect(layout.tabs.map((tab) => tab.kind)).toEqual(["chat", "diff", "files", "browser"]);
    expect(layout.activeTabId).toBe("tab-chat");
  });

  it("returns an independent default layout on every call", () => {
    const first = defaultLayout();
    if (first.type !== "pane") throw new Error("expected pane");
    first.tabs.pop();
    first.activeTabId = "tab-diff";
    const second = defaultLayout();
    if (second.type !== "pane") throw new Error("expected pane");
    expect(second.tabs).toHaveLength(4);
    expect(second.activeTabId).toBe("tab-chat");
  });

  it("lists every tab kind with a title", () => {
    expect(TAB_KINDS).toEqual(["chat", "terminal", "diff", "files", "browser"]);
    for (const kind of TAB_KINDS) expect(TAB_TITLES[kind].length).toBeGreaterThan(0);
    expect(TAB_TITLES.terminal).toBe("Terminal");
    expect(TAB_TITLES.browser).toBe("Browser");
  });

  it("lists panes and finds them by id", () => {
    const split = splitPane(defaultLayout(), "pane-1", "terminal");
    expect(ids(split)).toEqual(["pane-1", "pane-2"]);
    expect(findPane(split, "pane-2")?.tabs.map((tab) => tab.kind)).toEqual(["terminal"]);
    expect(findPane(split, "pane-9")).toBeNull();
    expect(findPane(split, "pane-1")?.tabs).toHaveLength(4);
  });
});

describe("tabs", () => {
  it("focuses an existing tab kind in the same pane instead of duplicating it", () => {
    const layout = defaultLayout();
    const next = openTab(layout, "pane-1", "diff");
    const pane = findPane(next, "pane-1")!;
    expect(pane.tabs).toHaveLength(4);
    expect(pane.activeTabId).toBe("tab-diff");
    expect(findPane(layout, "pane-1")?.activeTabId).toBe("tab-chat");
  });

  it("adds a missing tab kind and makes it active", () => {
    const next = openTab(defaultLayout(), "pane-1", "terminal");
    const pane = findPane(next, "pane-1")!;
    expect(pane.tabs.map((tab) => tab.kind)).toEqual(["chat", "diff", "files", "browser", "terminal"]);
    expect(pane.activeTabId).toBe("tab-terminal");
    expect(pane.tabs).toHaveLength(5);
  });

  it("ignores openTab for an unknown pane", () => {
    const layout = defaultLayout();
    expect(openTab(layout, "pane-99", "terminal")).toEqual(layout);
  });

  it("creates a numbered tab id when the default id is already taken by another kind", () => {
    const root = customPane({
      tabs: [
        { id: "tab-chat", kind: "chat" },
        { id: "tab-terminal", kind: "diff" },
        { id: "tab-terminal-2", kind: "files" },
      ],
      activeTabId: "tab-chat",
    });
    const next = openTab(root, "pane-1", "terminal");
    const pane = next as PaneNode;
    expect(pane.tabs).toHaveLength(4);
    const added = pane.tabs[3]!;
    expect(added.kind).toBe("terminal");
    expect(added.id).toBe("tab-terminal-3");
    expect(pane.activeTabId).toBe("tab-terminal-3");
  });

  it("sets the active tab only when the tab exists in that pane", () => {
    const layout = defaultLayout();
    const active = setActiveTab(layout, "pane-1", "tab-files");
    expect(findPane(active, "pane-1")?.activeTabId).toBe("tab-files");
    expect(setActiveTab(layout, "pane-1", "tab-nope")).toEqual(layout);
    expect(setActiveTab(layout, "pane-2", "tab-diff")).toEqual(layout);
  });

  it("picks the neighbour tab when the active tab is closed", () => {
    const layout = setActiveTab(defaultLayout(), "pane-1", "tab-diff");
    const next = closeTab(layout, "pane-1", "tab-diff");
    const pane = findPane(next, "pane-1")!;
    expect(pane.tabs.map((tab) => tab.kind)).toEqual(["chat", "files", "browser"]);
    expect(pane.activeTabId).toBe("tab-files");
  });

  it("keeps the active tab when a different tab is closed", () => {
    const layout = setActiveTab(defaultLayout(), "pane-1", "tab-chat");
    const pane = findPane(closeTab(layout, "pane-1", "tab-browser"), "pane-1")!;
    expect(pane.activeTabId).toBe("tab-chat");
    expect(pane.tabs.map((tab) => tab.kind)).toEqual(["chat", "diff", "files"]);
  });

  it("falls back to the last remaining tab when the active last tab is closed", () => {
    const layout = setActiveTab(defaultLayout(), "pane-1", "tab-browser");
    const pane = findPane(closeTab(layout, "pane-1", "tab-browser"), "pane-1")!;
    expect(pane.activeTabId).toBe("tab-files");
    expect(pane.tabs).toHaveLength(3);
  });

  it("ignores closing an unknown tab", () => {
    const layout = defaultLayout();
    expect(closeTab(layout, "pane-1", "tab-missing")).toEqual(layout);
  });

  it("keeps the final tab of the final pane open", () => {
    const root = customPane();
    expect(closeTab(root, "pane-1", "tab-chat")).toEqual(root);
  });

  it("removes a pane when its only tab is closed while another pane exists", () => {
    const split = splitPane(defaultLayout(), "pane-1", "terminal");
    const next = closeTab(split, "pane-2", "tab-terminal");
    expect(ids(next)).toEqual(["pane-1"]);
    expect(next.type).toBe("pane");
  });
});

describe("splitting and resizing", () => {
  it("splits a pane to the right with a fresh pane and 50/50 ratio", () => {
    const layout = defaultLayout();
    const split = splitPane(layout, "pane-1", "terminal");
    expect(split.type).toBe("split");
    if (split.type !== "split") throw new Error("expected split");
    expect(split.id).toBe("split-1");
    expect(split.direction).toBe("row");
    expect(split.ratio).toBe(0.5);
    expect(split.first).toEqual(layout);
    expect(split.second).toEqual({ type: "pane", id: "pane-2", tabs: [{ id: "tab-terminal", kind: "terminal" }], activeTabId: "tab-terminal" });
    expect(layout.type).toBe("pane");
  });

  it("supports vertical splits and nested splits without reusing ids", () => {
    const once = splitPane(defaultLayout(), "pane-1", "terminal", "row");
    const twice = splitPane(once, "pane-2", "diff", "col");
    expect(ids(twice)).toEqual(["pane-1", "pane-2", "pane-3"]);
    const paneIds = listPanes(twice).map((pane) => pane.id);
    expect(new Set(paneIds).size).toBe(3);
    const splitIds: string[] = [];
    const walk = (node: LayoutNode): void => {
      if (node.type === "split") {
        splitIds.push(node.id);
        walk(node.first);
        walk(node.second);
      }
    };
    walk(twice);
    expect(new Set(splitIds).size).toBe(splitIds.length);
    expect(splitIds).toHaveLength(2);
    const firstSplit = twice.type === "split" ? twice : null;
    expect(firstSplit?.second.type).toBe("split");
    if (firstSplit?.second.type === "split") expect(firstSplit.second.direction).toBe("col");
  });

  it("ignores splitting an unknown pane", () => {
    const layout = defaultLayout();
    expect(splitPane(layout, "pane-42", "terminal")).toEqual(layout);
  });

  it("clamps split ratios when resizing", () => {
    const split = splitPane(defaultLayout(), "pane-1", "terminal");
    const splitId = split.type === "split" ? split.id : "";
    const wider = setSplitRatio(split, splitId, 0.1);
    expect(wider.type === "split" ? wider.ratio : null).toBeCloseTo(0.2);
    const narrower = setSplitRatio(split, splitId, 0.95);
    expect(narrower.type === "split" ? narrower.ratio : null).toBeCloseTo(0.8);
    const normal = setSplitRatio(split, splitId, 0.62);
    expect(normal.type === "split" ? normal.ratio : null).toBeCloseTo(0.62);
    const bad = setSplitRatio(split, splitId, Number.NaN);
    expect(bad.type === "split" ? bad.ratio : null).toBeCloseTo(0.5);
  });

  it("resizes nested splits and leaves other splits untouched", () => {
    const once = splitPane(defaultLayout(), "pane-1", "terminal");
    const twice = splitPane(once, "pane-2", "diff", "col");
    const innerId = twice.type === "split" && twice.second.type === "split" ? twice.second.id : "";
    const resized = setSplitRatio(twice, innerId, 0.33);
    expect(resized.type === "split" ? resized.ratio : null).toBe(0.5);
    expect(resized.type === "split" && resized.second.type === "split" ? resized.second.ratio : null).toBeCloseTo(0.33);
    expect(ids(resized)).toEqual(["pane-1", "pane-2", "pane-3"]);
  });
});

describe("closing panes", () => {
  it("collapses the remaining pane to the root when one side is closed", () => {
    const split = splitPane(defaultLayout(), "pane-1", "terminal");
    const keepFirst = closePane(split, "pane-2");
    expect(keepFirst.type).toBe("pane");
    expect(listPanes(keepFirst).map((pane) => pane.id)).toEqual(["pane-1"]);
    const keepSecond = closePane(split, "pane-1");
    expect(keepSecond.type).toBe("pane");
    expect(listPanes(keepSecond).map((pane) => pane.id)).toEqual(["pane-2"]);
  });

  it("does nothing when asked to close the only pane", () => {
    const layout = defaultLayout();
    expect(closePane(layout, "pane-1")).toEqual(layout);
    expect(listPanes(closePane(layout, "pane-1"))).toHaveLength(1);
  });

  it("handles closing a nested pane by splicing its parent", () => {
    const once = splitPane(defaultLayout(), "pane-1", "terminal");
    const twice = splitPane(once, "pane-2", "diff", "col");
    const next = closePane(twice, "pane-2");
    expect(ids(next)).toEqual(["pane-1", "pane-3"]);
    expect(next.type).toBe("split");
  });

  it("keeps the tree unchanged when closing an unknown pane", () => {
    const split = splitPane(defaultLayout(), "pane-1", "terminal");
    expect(closePane(split, "pane-77")).toEqual(split);
  });
});

describe("stored layout parsing", () => {
  it("returns the default layout for empty or malformed input", () => {
    for (const raw of [null, "", "{not json", "null", "[]", "42", '"text"', "{}"]) {
      expect(parseStoredLayout(raw)).toEqual(defaultLayout());
    }
  });

  it("rejects panes without tabs or with unknown tab kinds", () => {
    const noTabs = JSON.stringify({ type: "pane", id: "pane-1", tabs: [], activeTabId: null });
    expect(parseStoredLayout(noTabs)).toEqual(defaultLayout());
    const badKind = JSON.stringify({ type: "pane", id: "pane-1", tabs: [{ id: "t", kind: "spreadsheet" }], activeTabId: "t" });
    expect(parseStoredLayout(badKind)).toEqual(defaultLayout());
    const missingId = JSON.stringify({ type: "pane", id: "pane-1", tabs: [{ kind: "chat" }], activeTabId: "t" });
    expect(parseStoredLayout(missingId)).toEqual(defaultLayout());
  });

  it("rejects splits with a bad ratio or missing child", () => {
    const badRatio = JSON.stringify({ type: "split", id: "split-1", direction: "row", ratio: "half", first: defaultLayout(), second: defaultLayout() });
    expect(parseStoredLayout(badRatio)).toEqual(defaultLayout());
    const missingChild = JSON.stringify({ type: "split", id: "split-1", direction: "row", ratio: 0.5, first: defaultLayout() });
    expect(parseStoredLayout(missingChild)).toEqual(defaultLayout());
  });

  it("round-trips a valid split layout", () => {
    const layout = splitPane(defaultLayout(), "pane-1", "terminal");
    expect(parseStoredLayout(JSON.stringify(layout))).toEqual(layout);
  });

  it("accepts a valid single custom pane", () => {
    const pane = customPane({ tabs: [{ id: "tab-files", kind: "files" }], activeTabId: "tab-files" });
    expect(parseStoredLayout(JSON.stringify(pane))).toEqual(pane);
  });
});
