// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationSessionSummary } from "@/core/types";
import {
  normalizeDirectoryOrder,
  normalizeSessionDirectoryOrder,
  prepareSessionNavigation,
  useSessionViewStore,
} from "./session-view-store";

const source: ConversationSessionSummary = {
  id: "source",
  workspace_id: "workspace",
  agent: "codex",
  title: "Source",
  archived: false,
  sidechain: false,
  availability: "readable",
};
const auxiliary: ConversationSessionSummary = {
  ...source,
  id: "auxiliary",
  title: "Auxiliary",
  origin: "auxiliary",
  spawned_by_session_id: source.id,
};

describe("session view source visibility", () => {
  beforeEach(() => {
    localStorage.removeItem("agentkib.session-directory-order");
    localStorage.removeItem("agentkib.session-directory-collapsed-leads");
    useSessionViewStore.setState({
      agent: "all",
      host: "all",
      filter: "current",
      unreadOnly: false,
      execution: false,
      collections: false,
      collapsed: { workspace: true },
      scrollTop: 0,
    });
  });

  it("keeps newly discovered sessions ahead of manually ordered sessions", () => {
    expect(normalizeSessionDirectoryOrder(["saved"], ["new", "saved"])).toEqual(["new", "saved"]);
  });

  it("keeps the unread filter in view state and clears it with the other filters", () => {
    const view = useSessionViewStore.getState();
    view.setUnreadOnly(true);
    expect(useSessionViewStore.getState().unreadOnly).toBe(true);
    expect(localStorage.getItem("agentkib.session-directory-order")).toBeNull();
    view.resetFilters();
    expect(useSessionViewStore.getState()).toMatchObject({
      unreadOnly: false,
      agent: "all",
      host: "all",
      filter: "current",
    });
  });

  it("leaves unread filtering to reveal an ordinary deep-linked session", () => {
    useSessionViewStore.setState({ unreadOnly: true });
    prepareSessionNavigation(source);
    expect(useSessionViewStore.getState().unreadOnly).toBe(false);
  });

  it.each(["read", "unknown"] as const)(
    "reveals a %s deep link outside the unread filter",
    (status) => {
      useSessionViewStore.setState({ unreadOnly: true });
      prepareSessionNavigation({
        ...source,
        readState: {
          source: "codex-native",
          status,
          freshness: "current",
          version: "native:known",
          firstUnread: null,
          latestResult: null,
        },
      });
      expect(useSessionViewStore.getState().unreadOnly).toBe(false);
    },
  );

  it("preserves unread filtering when a deep-linked session is unread", () => {
    useSessionViewStore.setState({ unreadOnly: true, agent: "codex", host: "local" });
    prepareSessionNavigation({
      ...source,
      readState: {
        source: "codex-native",
        status: "unread",
        freshness: "stale",
        version: "native:unread",
        firstUnread: { type: "threadStart" },
        latestResult: null,
      },
    });
    expect(useSessionViewStore.getState()).toMatchObject({
      unreadOnly: true,
      agent: "codex",
      host: "local",
    });
  });

  it.each(["auxiliary", "execution"] as const)("does not reveal a targeted %s record", (origin) => {
    useSessionViewStore.setState({ agent: "claude-code", filter: "archived" });
    const before = useSessionViewStore.getState();
    useSessionViewStore.getState().revealSession({ ...auxiliary, origin });
    expect(useSessionViewStore.getState()).toBe(before);
  });

  it("retains ordinary sidechain conversations and expands their workspace", () => {
    useSessionViewStore.getState().revealSession({ ...source, sidechain: true });
    expect(useSessionViewStore.getState().collapsed).toEqual({ workspace: false });
  });

  it("makes a deep link visible through conflicting filters and exits conversation creation", () => {
    useSessionViewStore.setState({
      agent: "claude-code",
      host: "other-computer",
      filter: "archived",
      creatingConversation: true,
    });
    prepareSessionNavigation(source);
    expect(useSessionViewStore.getState()).toMatchObject({
      agent: "all",
      host: "all",
      filter: "all",
      creatingConversation: false,
      collapsed: { workspace: false },
    });
  });

  it("preserves filters that already include a deep-linked session", () => {
    useSessionViewStore.setState({
      agent: "codex",
      host: "local",
      filter: "current",
      creatingConversation: true,
    });
    prepareSessionNavigation(source);
    expect(useSessionViewStore.getState()).toMatchObject({
      agent: "codex",
      host: "local",
      filter: "current",
      creatingConversation: false,
    });
  });

  it("keeps only other groups' manual order across a restart after a reset", async () => {
    const view = useSessionViewStore.getState();
    view.setWorkspaceOrder(["b", "a"]);
    view.setSessionOrder("a", ["2", "1"]);
    view.setSessionOrder("b", ["4", "3"]);
    view.setSessionOrder("a", []);
    vi.resetModules();
    const { useSessionViewStore: restarted } = await import("./session-view-store");
    expect(restarted.getState().workspaceOrder).toEqual(["b", "a"]);
    expect(restarted.getState().sessionOrder).toEqual({ b: ["4", "3"] });
  });

  it("restores saved order and removes stale or duplicate IDs on its next write", async () => {
    localStorage.setItem(
      "agentkib.session-directory-order",
      JSON.stringify({
        workspaceOrder: ["deleted-workspace", "workspace-b", "workspace-b"],
        sessionOrder: { workspace: ["deleted-session", "saved-session", "saved-session"] },
      }),
    );
    vi.resetModules();
    const { useSessionViewStore: restoredView } = await import("./session-view-store");
    expect(restoredView.getState().workspaceOrder).toEqual([
      "deleted-workspace",
      "workspace-b",
      "workspace-b",
    ]);
    expect(restoredView.getState().sessionOrder.workspace).toEqual([
      "deleted-session",
      "saved-session",
      "saved-session",
    ]);

    restoredView
      .getState()
      .setWorkspaceOrder(
        normalizeDirectoryOrder(restoredView.getState().workspaceOrder, [
          "workspace-a",
          "workspace-b",
        ]),
      );
    restoredView
      .getState()
      .setSessionOrder(
        "workspace",
        normalizeDirectoryOrder(restoredView.getState().sessionOrder.workspace, [
          "saved-session",
          "new-session",
        ]),
      );

    expect(JSON.parse(localStorage.getItem("agentkib.session-directory-order") ?? "{}")).toEqual({
      workspaceOrder: ["workspace-b", "workspace-a"],
      sessionOrder: { workspace: ["saved-session", "new-session"] },
    });
  });
  it("scrubs remote records and retires legacy collapsed-leads storage when the store loads", async () => {
    const orderKey = "agentkib.session-directory-order";
    const collapseKey = "agentkib.session-directory-collapsed-leads";
    const peerFolder = 'remote:["peer","folder"]';
    const peerRow = 'remote:["peer","lead"]';
    const peerRepo = 'repository:["peer","repo"]';
    const localRepo = 'repository:["","repo"]';
    localStorage.setItem(
      orderKey,
      JSON.stringify({
        workspaceOrder: [peerFolder, localRepo, peerRepo, "local-workspace"],
        sessionOrder: {
          [peerFolder]: [peerRow],
          [peerRepo]: [peerRow],
          [localRepo]: [peerRow, "local-session"],
        },
      }),
    );
    localStorage.setItem(collapseKey, JSON.stringify({ "local-lead": true, [peerRow]: true }));
    vi.resetModules();
    const { useSessionViewStore: restoredView } = await import("./session-view-store");
    const localOrder = {
      workspaceOrder: [localRepo, "local-workspace"],
      sessionOrder: { [localRepo]: ["local-session"] },
    };
    expect(restoredView.getState()).toMatchObject(localOrder);
    expect(JSON.parse(localStorage.getItem(orderKey)!)).toEqual(localOrder);
    expect(localStorage.getItem(collapseKey)).toBeNull();
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain('"peer"');
  });

  it("keeps a requested terminal panel in memory and never clears a newer destination from a stale consumer", () => {
    const view = useSessionViewStore.getState();
    view.requestPanel("first", "terminal");
    const first = useSessionViewStore.getState().requestedPanel!;
    view.requestPanel("second", "terminal");
    const second = useSessionViewStore.getState().requestedPanel!;
    view.consumePanel(first);
    expect(useSessionViewStore.getState().requestedPanel).toBe(second);
    view.consumePanel(second);
    expect(useSessionViewStore.getState().requestedPanel).toBeUndefined();
    expect(localStorage.getItem("agentkib.session-directory-order") ?? "").not.toContain(
      "terminal",
    );
  });
  it("keeps terminal menu eligibility in memory and ignores an older owner's cleanup", () => {
    const first = { sessionId: "same-session", title: "Connect terminal", open: vi.fn() };
    const second = { sessionId: "same-session", title: "Connect terminal", open: vi.fn() };
    const view = useSessionViewStore.getState();
    view.registerTerminalEntry(first);
    view.registerTerminalEntry(second);
    view.unregisterTerminalEntry(first);
    expect(useSessionViewStore.getState().terminalEntry).toBe(second);
    useSessionViewStore.getState().terminalEntry?.open();
    expect(second.open).toHaveBeenCalledOnce();
    expect(first.open).not.toHaveBeenCalled();
    view.unregisterTerminalEntry(second);
    expect(useSessionViewStore.getState().terminalEntry).toBeUndefined();
    expect(localStorage.getItem("agentkib.session-directory-order") ?? "").not.toContain(
      "terminal",
    );
  });
});
