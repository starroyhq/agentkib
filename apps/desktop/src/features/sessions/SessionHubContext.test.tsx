// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationSessionSummary, RuntimeInfo } from "@/core/types";
import { SESSION_COLLECTIONS } from "@agentkib/runtime-protocol";
import { ApiError } from "@agentkib/web-client";
import { useAppStore } from "@/stores/app-store";
import { useSessionViewStore } from "./session-view-store";
import { SessionHubProvider, useSessionHub } from "./SessionHubContext";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  bridge: true,
  indexed: [] as ConversationSessionSummary[],
  controlled: [] as ConversationSessionSummary[],
  controlledReady: true,
  controlledUsable: true,
  controlledComplete: true,
  controlledAccessDenied: false,
  incompleteSources: [] as Array<{ workspaceId: string; agent: string }>,
  controlledError: undefined as unknown,
  codexRuntimeReason: undefined as "codex-cli-version-too-old" | null | undefined,
  search: {} as { sessionId?: string },
  workspaces: [{ id: "workspace", name: "Project", path: "/project" }],
  remote: { hosts: [], sessions: [], workspaces: [], errors: {} },
  refresh: vi.fn(),
  refreshControlled: vi.fn(),
}));
vi.mock("@/core/useI18n", () => ({
  useI18n: () => ({ tr: String, localizeMessage: String, locale: "zh-CN" }),
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useSearch: () => mocks.search,
}));
vi.mock("@/features/home/home-query", () => ({
  useHomeWorkspaces: () => ({ data: mocks.workspaces, isPending: false, refetch: mocks.refresh }),
}));
vi.mock("@/core/conversation-bridge", () => ({ hasDesktopConversation: () => mocks.bridge }));
vi.mock("./useSessionCatalog", () => ({
  useSessionCatalog: (
    _workspaces: unknown,
    _enabled: boolean,
    afterRefresh?: () => Promise<unknown>,
  ) => ({
    sessions: mocks.indexed,
    ready: true,
    refreshing: false,
    errors: {},
    statuses: [],
    refresh: async () => {
      if (!Array.isArray(_workspaces) || !_workspaces.length) return;
      await mocks.refresh();
      await afterRefresh?.();
    },
  }),
}));
vi.mock("./conversation-catalog", () => ({
  useConversationCatalog: () => ({
    sessions: mocks.controlled,
    ready: mocks.controlledReady,
    usable: mocks.controlledUsable,
    complete: mocks.controlledComplete,
    accessDenied: mocks.controlledAccessDenied,
    incompleteSources: mocks.incompleteSources,
    error: mocks.controlledError,
    codexRuntimeReason: mocks.codexRuntimeReason,
  }),
  refreshConversationCatalog: mocks.refreshControlled,
}));
vi.mock("@/features/remote/remote-catalog-store", () => ({
  useRemoteCatalogEntries: () => mocks.remote,
  refreshRemoteCatalog: mocks.refresh,
}));

function Directory({ filtered = false }: { filtered?: boolean } = {}) {
  const hub = useSessionHub();
  return (
    <>
      {hub.catalogError && <p role="alert">{hub.catalogError}</p>}
      {hub.hiddenSessionNotice && <p>Hidden record notice</p>}
      <button onClick={() => void hub.refresh()}>Refresh</button>
      <output data-workspace={hub.selectedWorkspace?.id}>{hub.selected?.id ?? "none"}</output>
      {(filtered ? hub.filtered : hub.sessions).map((session) => (
        <button
          key={session.id}
          data-runtime-reason={session.continuation?.reason ?? undefined}
          onClick={() => hub.select(session.id)}
        >
          {session.id}
        </button>
      ))}
    </>
  );
}
const session = (id: string): ConversationSessionSummary => ({
  id,
  workspace_id: "workspace",
  agent: "codex",
  title: "Same native thread",
  availability: "readable",
  archived: false,
  sidechain: false,
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.refresh.mockResolvedValue(undefined);
  mocks.refreshControlled.mockResolvedValue([]);
  mocks.bridge = true;
  mocks.indexed = [session("indexed-alias"), session("unmanaged")];
  mocks.controlled = [session("managed-id"), session("unmanaged")];
  mocks.controlledReady = true;
  mocks.controlledUsable = true;
  mocks.controlledComplete = true;
  mocks.controlledAccessDenied = false;
  mocks.incompleteSources = [];
  mocks.controlledError = undefined;
  mocks.codexRuntimeReason = undefined;
  mocks.search = {};
  mocks.workspaces = [{ id: "workspace", name: "Project", path: "/project" }];
  useAppStore.getState().setRuntime({ session_index_enabled: true } as RuntimeInfo);
  useSessionViewStore.getState().resetFilters();
  useSessionViewStore.getState().setCreatingConversation(false);
});
afterEach(cleanup);

describe("desktop authoritative session directory", () => {
  it("keeps the directory on the authoritative controlled catalog when it is ready", () => {
    mocks.indexed = [session("unverified-index-row")];
    mocks.controlled = [session("owned-row")];

    render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );

    expect(screen.getByRole("button", { name: "owned-row" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "unverified-index-row" })).toBeNull();
  });

  it("keeps the catalog boundary across pending, failed, recovered and denied reads", () => {
    mocks.indexed = [session("indexed-fallback")];
    mocks.controlled = [];
    mocks.controlledReady = false;
    mocks.controlledUsable = false;
    const view = render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(screen.getByRole("button", { name: "indexed-fallback" })).toBeTruthy();

    mocks.controlled = [session("trusted-stale")];
    mocks.controlledReady = false;
    mocks.controlledUsable = true;
    mocks.controlledError = new ApiError(504, "catalog_read_timeout");
    view.rerender(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(screen.getByRole("button", { name: "trusted-stale" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "indexed-fallback" })).toBeNull();

    mocks.controlled = [session("recovered")];
    mocks.controlledReady = true;
    mocks.controlledUsable = true;
    mocks.controlledError = undefined;
    view.rerender(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(screen.getByRole("button", { name: "recovered" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "trusted-stale" })).toBeNull();

    mocks.controlled = [];
    mocks.controlledReady = false;
    mocks.controlledUsable = false;
    mocks.controlledAccessDenied = true;
    mocks.controlledError = new ApiError(403, "permission_denied");
    view.rerender(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(screen.queryByRole("button", { name: "recovered" })).toBeNull();
    expect(screen.queryByRole("button", { name: "indexed-fallback" })).toBeNull();
  });

  it("keeps the detail and route while list filters hide its row", () => {
    mocks.search = { sessionId: "unmanaged" };
    mocks.controlled = [{ ...session("unmanaged"), origin: "execution" }];
    useSessionViewStore.getState().setExecution(true);
    render(
      <SessionHubProvider>
        <Directory filtered />
      </SessionHubProvider>,
    );
    const assertHiddenRow = () => {
      expect(screen.getByRole("status").textContent).toBe("unmanaged");
      expect(screen.queryByRole("button", { name: "unmanaged" })).toBeNull();
      expect(mocks.navigate).not.toHaveBeenCalled();
    };
    const store = useSessionViewStore.getState();
    act(() => store.setAgent("claude-code"));
    assertHiddenRow();
    act(() => {
      store.setAgent("all");
      store.setHost("another-host");
    });
    assertHiddenRow();
    act(() => {
      store.setHost("all");
      store.setFilter("archived");
    });
    assertHiddenRow();
    act(() => {
      store.setFilter("current");
      store.setExecution(false);
    });
    assertHiddenRow();
    act(() => store.setExecution(true));
    expect(screen.getByRole("button", { name: "unmanaged" })).toBeTruthy();
  });

  it("removes a stopped local Agent from cached rows and the current detail", async () => {
    const devin = { ...session("devin-session"), agent: "devin" as const };
    mocks.indexed = [devin];
    mocks.controlled = [devin, session("codex-session")];
    mocks.search = { sessionId: devin.id };
    const result = { providers: [{ agent: "devin", enabled: false, forcedOff: false }] };
    vi.stubGlobal("agentkibDesktop", {
      home: { providerPolicy: vi.fn().mockResolvedValue(result) },
    });
    const cache = new QueryClient();
    let snapshot: ReturnType<typeof useSessionHub> | undefined;
    function Probe() {
      snapshot = useSessionHub();
      return null;
    }
    try {
      render(
        <QueryClientProvider client={cache}>
          <SessionHubProvider>
            <Probe />
          </SessionHubProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => {
        expect(snapshot?.sessions.map(({ id }) => id)).toEqual(["codex-session"]);
        expect(snapshot?.selected).toBeUndefined();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the selected reader when unread filtering is active and its result becomes read", () => {
    const unread: NonNullable<ConversationSessionSummary["readState"]> = {
      source: "codex-native",
      status: "unread",
      freshness: "current",
      version: "native:unread",
      firstUnread: { type: "threadStart" },
      latestResult: null,
    };
    mocks.search = { sessionId: "unmanaged" };
    mocks.controlled = [session("managed-id"), { ...session("unmanaged"), readState: unread }];
    useSessionViewStore.setState({ unreadOnly: true });
    let snapshot: ReturnType<typeof useSessionHub> | undefined;
    function Probe() {
      snapshot = useSessionHub();
      return <Directory />;
    }
    const view = render(
      <SessionHubProvider>
        <Probe />
      </SessionHubProvider>,
    );
    expect(snapshot?.selected?.id).toBe("unmanaged");
    mocks.controlled = [
      session("managed-id"),
      { ...session("unmanaged"), readState: { ...unread, status: "read", firstUnread: null } },
    ];
    view.rerender(
      <SessionHubProvider>
        <Probe />
      </SessionHubProvider>,
    );
    expect(snapshot?.selected?.id).toBe("unmanaged");
    expect(snapshot?.selected?.readState?.status).toBe("read");
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(useSessionViewStore.getState().unreadOnly).toBe(true);
  });

  it("does not revive workspace cache after a controlled directory authorization denial", () => {
    mocks.controlled = [];
    mocks.controlledUsable = false;
    mocks.controlledReady = false;
    mocks.controlledAccessDenied = true;
    mocks.controlledError = new ApiError(403, "permission_denied");
    let snapshot: ReturnType<typeof useSessionHub> | undefined;
    function Probe() {
      snapshot = useSessionHub();
      return <Directory />;
    }
    render(
      <SessionHubProvider>
        <Probe />
      </SessionHubProvider>,
    );
    expect(snapshot?.sessions).toEqual([]);
    expect(snapshot?.usable).toBe(false);
    expect(snapshot?.loading).toBe(false);
    expect(screen.getByRole("alert").textContent).toBe("sessions.catalogReadDenied");
    expect(screen.queryByRole("button", { name: "indexed-alias" })).toBeNull();
  });

  it("shows trusted workspace cache while the first controlled read is pending", () => {
    mocks.search = { sessionId: "unmanaged" };
    mocks.controlled = [];
    mocks.controlledReady = false;
    mocks.controlledUsable = false;
    let snapshot: ReturnType<typeof useSessionHub> | undefined;
    function Probe() {
      snapshot = useSessionHub();
      return <Directory />;
    }
    const view = render(
      <SessionHubProvider>
        <Probe />
      </SessionHubProvider>,
    );
    expect(snapshot?.usable).toBe(true);
    expect(snapshot?.loading).toBe(false);
    expect(snapshot?.ready).toBe(false);
    expect(snapshot?.selected?.id).toBe("unmanaged");
    expect(screen.getByRole("button", { name: "indexed-alias" })).toBeTruthy();
    expect(mocks.navigate).not.toHaveBeenCalled();
    mocks.controlled = [
      { ...session("managed-id"), indexedSessionIds: ["indexed-alias"] },
      session("unmanaged"),
    ];
    mocks.controlledReady = true;
    mocks.controlledUsable = true;
    view.rerender(
      <SessionHubProvider>
        <Probe />
      </SessionHubProvider>,
    );
    expect(snapshot?.selected?.id).toBe("unmanaged");
    expect(screen.queryByRole("button", { name: "indexed-alias" })).toBeNull();
    expect(screen.getByRole("button", { name: "managed-id" })).toBeTruthy();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("does not restore workspace rows after a trusted empty controlled snapshot", () => {
    mocks.controlled = [];
    render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(screen.queryByRole("button", { name: "indexed-alias" })).toBeNull();
    expect(screen.queryByRole("button", { name: "unmanaged" })).toBeNull();
  });

  it("keeps cached selection usable while a newer directory read is pending", () => {
    mocks.search = { sessionId: "unmanaged" };
    mocks.controlledReady = false;
    let snapshot: ReturnType<typeof useSessionHub> | undefined;
    function Probe() {
      snapshot = useSessionHub();
      return <Directory />;
    }
    render(
      <SessionHubProvider>
        <Probe />
      </SessionHubProvider>,
    );
    expect(snapshot?.usable).toBe(true);
    expect(snapshot?.loading).toBe(false);
    expect(snapshot?.selected?.id).toBe("unmanaged");
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("does not erase the selection for an incomplete source, but accepts deletion in a completed source", () => {
    mocks.search = { sessionId: "unmanaged" };
    const view = render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(screen.getByText("unmanaged", { selector: "output" })).toBeTruthy();
    mocks.controlled = [session("managed-id")];
    mocks.controlledComplete = false;
    mocks.incompleteSources = [{ workspaceId: "workspace", agent: "codex" }];
    view.rerender(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    mocks.incompleteSources = [{ workspaceId: "workspace", agent: "claude-code" }];
    view.rerender(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({ replace: true }));
  });

  it("waits for a complete directory before discarding an unknown deep link", () => {
    mocks.search = { sessionId: "not-yet-verified" };
    mocks.controlledComplete = false;
    mocks.incompleteSources = [{ workspaceId: "workspace", agent: "codex" }];
    const view = render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    mocks.controlledComplete = true;
    mocks.incompleteSources = [];
    view.rerender(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({ replace: true }));
  });

  it("finishes creation when selecting the already committed conversation", () => {
    mocks.search = { sessionId: "managed-id" };
    useSessionViewStore.getState().setCreatingConversation(true);
    render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "managed-id" }));
    expect(useSessionViewStore.getState().creatingConversation).toBe(false);
  });

  it("waits for the latest selected creation target to commit", () => {
    useSessionViewStore.getState().setCreatingConversation(true);
    const content = (
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>
    );
    const view = render(content);
    fireEvent.click(screen.getByRole("button", { name: "managed-id" }));
    fireEvent.click(screen.getByRole("button", { name: "unmanaged" }));
    mocks.search = { sessionId: "managed-id" };
    view.rerender(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(useSessionViewStore.getState().creatingConversation).toBe(true);
    mocks.search = { sessionId: "unmanaged" };
    view.rerender(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(useSessionViewStore.getState().creatingConversation).toBe(false);
  });

  it("does not finish a later creation from a cancelled selection", () => {
    useSessionViewStore.getState().setCreatingConversation(true);
    const view = render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "managed-id" }));
    act(() => useSessionViewStore.getState().setCreatingConversation(false));
    act(() => useSessionViewStore.getState().setCreatingConversation(true));
    mocks.search = { sessionId: "managed-id" };
    view.rerender(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(useSessionViewStore.getState().creatingConversation).toBe(true);
  });

  it("preserves a new creation when its entry clears an older pending selection", () => {
    function NewCreation() {
      const hub = useSessionHub();
      return (
        <button
          onClick={() => {
            useSessionViewStore.getState().setCreatingConversation(true);
            hub.select();
          }}
        >
          Begin another creation
        </button>
      );
    }
    useSessionViewStore.getState().setCreatingConversation(true);
    const content = (
      <SessionHubProvider>
        <Directory />
        <NewCreation />
      </SessionHubProvider>
    );
    const view = render(content);
    fireEvent.click(screen.getByRole("button", { name: "managed-id" }));
    fireEvent.click(screen.getByRole("button", { name: "Begin another creation" }));
    mocks.search = { sessionId: "managed-id" };
    view.rerender(
      <SessionHubProvider>
        <Directory />
        <NewCreation />
      </SessionHubProvider>,
    );
    expect(useSessionViewStore.getState().creatingConversation).toBe(true);
  });

  it.each(
    Object.values(SESSION_COLLECTIONS).flatMap((workspaceId) =>
      [true, false].map((bridge) => ({ workspaceId, bridge })),
    ),
  )(
    "keeps ordinary collection conversations visible and excludes internal records (collection: $workspaceId, bridge: $bridge)",
    ({ workspaceId, bridge }) => {
      useSessionViewStore.getState().setCollections(true);
      mocks.bridge = bridge;
      mocks.search = { sessionId: "ordinary" };
      const records: ConversationSessionSummary[] = [
        { ...session("ordinary"), workspace_id: workspaceId, origin: "interactive" },
        { ...session("execution"), workspace_id: workspaceId, origin: "execution" },
        { ...session("auxiliary"), workspace_id: workspaceId, origin: "auxiliary" },
      ];
      mocks.indexed = [...records, session("indexed-workspace")];
      mocks.controlled = [session("managed-id")];
      const view = render(
        <SessionHubProvider>
          <Directory />
        </SessionHubProvider>,
      );
      expect(screen.getByRole("status").textContent).toBe("ordinary");
      expect(screen.getByRole("button", { name: "ordinary" })).toBeTruthy();
      if (bridge) {
        expect(screen.getByRole("button", { name: "managed-id" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "indexed-workspace" })).toBeNull();
      }
      expect(screen.queryByRole("button", { name: "execution" })).toBeNull();
      expect(screen.queryByRole("button", { name: "auxiliary" })).toBeNull();
      expect(mocks.navigate).not.toHaveBeenCalled();
      mocks.search = { sessionId: "execution" };
      view.rerender(
        <SessionHubProvider>
          <Directory />
        </SessionHubProvider>,
      );
      expect(screen.getByText("Hidden record notice")).toBeTruthy();
      expect(mocks.navigate).toHaveBeenCalledOnce();
      expect(mocks.navigate.mock.calls[0][0].search(mocks.search)).toEqual({
        sessionId: undefined,
      });
    },
  );

  it("hides conversation-only collection sessions until their option is enabled", () => {
    mocks.indexed = [
      {
        ...session("rootless"),
        workspace_id: SESSION_COLLECTIONS.unclassified,
        origin: "interactive",
      },
      session("indexed-workspace"),
    ];
    mocks.controlled = [session("managed-id")];
    const view = render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(screen.queryByRole("button", { name: "rootless" })).toBeNull();
    act(() => useSessionViewStore.getState().setCollections(true));
    view.rerender(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(screen.getByRole("button", { name: "rootless" })).toBeTruthy();
  });

  it("keeps an open collection session when its directory filter is switched off", () => {
    const record = { ...session("rootless"), workspace_id: SESSION_COLLECTIONS.unclassified };
    mocks.indexed = [record];
    mocks.controlled = [];
    mocks.search = { sessionId: record.id };
    useSessionViewStore.getState().setCollections(true);
    render(
      <SessionHubProvider>
        <Directory filtered />
      </SessionHubProvider>,
    );
    expect(screen.getByRole("button", { name: record.id })).toBeTruthy();
    act(() => useSessionViewStore.getState().setCollections(false));
    expect(screen.queryByRole("button", { name: record.id })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe(record.id);
    expect(screen.getByRole("status").getAttribute("data-workspace")).toBe(record.workspace_id);
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("prefers the controlled catalog on a duplicate collection identity", () => {
    const ordinary = { ...session("ordinary"), workspace_id: SESSION_COLLECTIONS.projectless };
    mocks.indexed = [ordinary];
    mocks.controlled = [{ ...ordinary, origin: "execution" }];
    mocks.search = { sessionId: ordinary.id };
    render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(screen.queryByRole("button", { name: ordinary.id })).toBeNull();
    expect(screen.getByText("Hidden record notice")).toBeTruthy();
  });

  it("hides only proven native aliases across Codex collections", () => {
    useSessionViewStore.getState().setCollections(true);
    mocks.indexed = [
      { ...session("proven-native"), workspace_id: SESSION_COLLECTIONS.projectless },
      { ...session("unproven-native"), workspace_id: SESSION_COLLECTIONS.unclassified },
    ];
    mocks.controlled = [{ ...session("managed-id"), indexedSessionIds: ["proven-native"] }];
    render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(screen.queryByRole("button", { name: "proven-native" })).toBeNull();
    expect(screen.getByRole("button", { name: "managed-id" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "unproven-native" })).toBeTruthy();
  });

  it.each([false, true])(
    "does not promote a legacy scalar alias across collections (mixed plural: %s)",
    (mixed) => {
      useSessionViewStore.getState().setCollections(true);
      mocks.indexed = [
        { ...session("legacy-native"), workspace_id: SESSION_COLLECTIONS.projectless },
      ];
      const legacy = {
        ...session("legacy-managed"),
        indexedSessionId: "legacy-native",
        ...(mixed ? { indexedSessionIds: ["legacy-native"] } : {}),
      };
      mocks.controlled = [legacy];
      render(
        <SessionHubProvider>
          <Directory />
        </SessionHubProvider>,
      );
      expect(screen.getByRole("button", { name: "legacy-native" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "legacy-managed" })).toBeTruthy();
    },
  );

  it("projects a verified global Codex runtime floor onto raw collection rows", () => {
    useSessionViewStore.getState().setCollections(true);
    mocks.indexed = [{ ...session("raw-native"), workspace_id: SESSION_COLLECTIONS.projectless }];
    mocks.codexRuntimeReason = "codex-cli-version-too-old";
    const view = render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(
      screen.getByRole("button", { name: "raw-native" }).getAttribute("data-runtime-reason"),
    ).toBe("codex-cli-version-too-old");
    mocks.codexRuntimeReason = null;
    view.rerender(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(
      screen.getByRole("button", { name: "raw-native" }).getAttribute("data-runtime-reason"),
    ).toBeNull();
  });

  it.each(["auxiliary", "execution"] as const)(
    "rejects a legacy %s link without selecting or exposing the record",
    (origin) => {
      mocks.search = { sessionId: "hidden" };
      useSessionViewStore.getState().setCreatingConversation(true);
      mocks.controlled = [{ ...session("hidden"), origin }, session("ordinary")];
      render(
        <SessionHubProvider>
          <Directory />
        </SessionHubProvider>,
      );
      expect(screen.queryByRole("button", { name: "hidden" })).toBeNull();
      expect(screen.getByRole("status").textContent).toBe("none");
      expect(screen.getByText("Hidden record notice")).toBeTruthy();
      expect(useSessionViewStore.getState().creatingConversation).toBe(false);
      expect(mocks.navigate).toHaveBeenCalledOnce();
      expect(mocks.navigate.mock.calls[0][0].search(mocks.search)).toEqual({
        sessionId: undefined,
      });
    },
  );

  it("retains a valid deep link after a catalog error and recovers after retry", () => {
    mocks.search = { sessionId: "unmanaged" };
    mocks.controlled = [];
    mocks.controlledError = new ApiError(504, "outcome_unknown");
    const view = render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe("sessions.catalogReadTimeout");
    mocks.controlledError = undefined;
    mocks.controlled = [session("unmanaged")];
    view.rerender(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "unmanaged" })).toBeTruthy();
  });

  it("can retry the directory read when there are no workspaces to scan", async () => {
    mocks.workspaces = [];
    mocks.controlledError = new ApiError(504, "catalog_read_timeout");
    render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(screen.getByRole("alert").textContent).toBe("sessions.catalogReadTimeout");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
    expect(mocks.refreshControlled).toHaveBeenCalledOnce();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("only clears a missing deep link after the authoritative catalog succeeds", () => {
    mocks.search = { sessionId: "missing" };
    mocks.controlled = [];
    mocks.controlledReady = false;
    const view = render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    mocks.controlledReady = true;
    view.rerender(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(mocks.navigate).toHaveBeenCalledOnce();
    expect(mocks.navigate.mock.calls[0][0].search(mocks.search)).toEqual({
      sessionId: undefined,
    });
  });

  it("does not restore an indexed alias removed by the controlled catalog", () => {
    render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(screen.queryByRole("button", { name: "indexed-alias" })).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "managed-id" }));
    const navigation = mocks.navigate.mock.calls.at(-1)![0];
    expect(navigation.search({})).toEqual({ sessionId: "managed-id" });
  });

  it("keeps the existing indexed directory when the desktop bridge is unavailable", () => {
    mocks.bridge = false;
    render(
      <SessionHubProvider>
        <Directory />
      </SessionHubProvider>,
    );
    expect(screen.getByRole("button", { name: "indexed-alias" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "managed-id" })).toBeNull();
  });

  it.each(["codex", "claude-code"] as const)(
    "routes a legacy %s search link to its verified managed identity without duplicating it",
    (agent) => {
      mocks.search = { sessionId: "indexed-alias" };
      mocks.controlled = [
        { ...session("managed-id"), agent, indexedSessionIds: ["indexed-alias"] },
      ];
      render(
        <SessionHubProvider>
          <Directory />
        </SessionHubProvider>,
      );
      expect(screen.getByRole("status").textContent).toBe("managed-id");
      expect(mocks.navigate).toHaveBeenCalledOnce();
      const navigation = mocks.navigate.mock.calls[0][0];
      expect(navigation.replace).toBe(true);
      expect(navigation.search(mocks.search)).toEqual({ sessionId: "managed-id" });
      expect(screen.queryByRole("button", { name: "indexed-alias" })).toBeNull();
    },
  );

  it.each([false, true])(
    "scans before the only controlled catalog read on manual refresh (prior error: %s)",
    async (failed) => {
      if (failed) mocks.controlledError = new ApiError(504, "catalog_read_timeout");
      let finish!: () => void;
      mocks.refresh.mockReturnValue(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      render(
        <SessionHubProvider>
          <Directory />
        </SessionHubProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      expect(mocks.refresh).toHaveBeenCalledOnce();
      expect(mocks.refreshControlled).not.toHaveBeenCalled();
      await act(async () => finish());
      expect(mocks.refreshControlled).toHaveBeenCalledOnce();
    },
  );
});
