// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { SESSION_COLLECTIONS } from "@agentkib/runtime-protocol";
import { initializeI18n } from "@/core/i18n";
import { api } from "@/core/api";
import type { ConversationSessionSummary, RuntimeInfo, WorkspaceSummary } from "@/core/types";
import { homeKeys } from "@/features/home/home-query";
import { useAppStore } from "@/stores/app-store";
import { deferred } from "@/test/deferred";
import type { DesktopAccountStatus } from "../../../electron/main/account/state";
import { useDesktopReadScope } from "./read-state-scope";
import { SessionHubProvider, useSessionHub } from "./SessionHubContext";
import { groupSessions } from "./session-catalog";
import { useSessionViewStore } from "./session-view-store";
import { useSessionCatalog } from "./useSessionCatalog";

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn(), useSearch: () => ({}) }));
vi.mock("@/core/conversation-bridge", () => ({ hasDesktopConversation: () => true }));
vi.mock("@/core/api", () => ({
  api: {
    workspaceSessions: vi.fn(),
    workspaceSessionStatus: async () => [],
    refreshWorkspaceSessions: vi.fn(),
  },
}));
vi.mock("./conversation-catalog", () => ({
  useConversationCatalog: () => ({ ready: true, usable: true, complete: true, sessions: [] }),
  refreshConversationCatalog: async () => [],
}));

const collection = SESSION_COLLECTIONS.projectless;
const workspace = { id: "project", name: "Project", path: "/project" } as WorkspaceSummary;
const time = (hour: string) => `2026-12-14T${hour}:00:00Z`;
function rows(id: string, reader: string): ConversationSessionSummary[] {
  if (id !== workspace.id && id !== collection) return [];
  const row: ConversationSessionSummary = {
    id: `${id}-mutable`,
    workspace_id: id,
    agent: "codex",
    availability: "readable",
    archived: false,
    sidechain: false,
    title: reader,
    updated_at: time(reader === "A" ? "09" : "01"),
    readState: {
      source: "agentkib",
      status: "unread",
      freshness: "current",
      version: reader,
      firstUnread: { type: "threadStart" },
      latestResult: null,
    },
  };
  return [row, { ...row, id: `${id}-steady`, updated_at: time("05") }];
}

beforeAll(() => initializeI18n("en-US"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  useSessionViewStore.getState().resetFilters();
});

it.each([
  { remount: true, strict: false },
  { remount: true, strict: true },
  { remount: false, strict: false },
])(
  "isolates the Hub and workspace subscriber across accounts (remount $remount, StrictMode $strict)",
  async ({ remount, strict }) => {
    const client = new QueryClient();
    client.setQueryData(homeKeys.workspaces(), [workspace]);
    useAppStore.getState().setRuntime({ session_index_enabled: true } as RuntimeInfo);
    useSessionViewStore.getState().setCollections(true);
    let receive!: (status: DesktopAccountStatus) => void;
    let reader = "A";
    let stored = deferred<void>();
    vi.stubGlobal("agentkibDesktop", {
      account: {
        request: () => deferred<DesktopAccountStatus>().promise,
        onStatus(listener: typeof receive) {
          receive = listener;
          return vi.fn();
        },
      },
    });
    const signIn = (id: string) =>
      act(() => {
        reader = id;
        receive({
          phase: "signed-in",
          secureStorage: true,
          account: {
            id,
            username: id,
            status: "active",
            deviceCount: 1,
            deviceLimit: 3,
            totpEnabled: false,
          },
        });
      });
    vi.mocked(api.workspaceSessions).mockImplementation(async (id) => {
      const data = rows(id, reader);
      await stored.promise;
      return data;
    });
    vi.mocked(api.refreshWorkspaceSessions).mockImplementation(async (id) => rows(id, reader));

    // The root keeps observing the account while the main route is unmounted.
    renderHook(useDesktopReadScope);
    signIn("A");
    const mount = () =>
      renderHook(
        () => ({
          hub: useSessionHub(),
          child: useSessionCatalog([workspace], true),
        }),
        {
          reactStrictMode: strict,
          wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}>
              <SessionHubProvider sessionsRoute={false}>{children}</SessionHubProvider>
            </QueryClientProvider>
          ),
        },
      );
    const first = mount();
    await act(async () => stored.resolve());
    expect(first.result.current.hub.ready).toBe(true);
    expect(first.result.current.hub.sessions[0]?.updated_at).toBe(time("09"));
    if (remount) first.unmount();

    vi.mocked(api.workspaceSessions).mockClear();
    stored = deferred<void>();
    signIn("B");
    const { result } = remount ? mount() : first;
    const { hub, child } = result.current;
    for (const sessions of [hub.sessions, child.sessions]) {
      expect(sessions).toHaveLength(2);
      for (const row of sessions) {
        expect.soft(row.updated_at).toBeUndefined();
        expect(row.readState).toBeUndefined();
      }
    }
    await act(async () => stored.resolve());
    expect(
      vi.mocked(api.workspaceSessions).mock.calls.filter(([id]) => id === workspace.id),
    ).toHaveLength(1);
    const check = (hour: "01" | "07") => {
      const { hub, child } = result.current;
      expect(hub.ready && child.ready).toBe(true);
      for (const [id, sessions] of [
        [collection, hub.sessions],
        [workspace.id, child.sessions],
      ] as const) {
        const cache = client.getQueryData<ConversationSessionSummary[]>(homeKeys.continuations(id));
        const expected = { ...rows(id, "B")[0], updated_at: time(hour) };
        expect(cache?.find((row) => row.id === expected.id)).toMatchObject(expected);
        expect.soft(sessions.find((row) => row.id === expected.id)).toMatchObject(expected);
      }
      const group = groupSessions(hub.filtered, hub.workspaces, hub.visibility)[0];
      expect
        .soft(group.sessions.map((row) => row.id))
        .toEqual(
          hour === "01"
            ? [`${collection}-steady`, `${collection}-mutable`]
            : [`${collection}-mutable`, `${collection}-steady`],
        );
    };
    check("01");
    await act(() => result.current.hub.refresh());
    expect(api.refreshWorkspaceSessions).toHaveBeenCalledWith(collection, true);
    check("01");

    // The same reader still owns activity received while a slow scan is in flight.
    const scan = deferred<void>();
    const started = deferred<void>();
    vi.mocked(api.refreshWorkspaceSessions).mockImplementation(async (id) => {
      if (id === collection) started.resolve();
      await scan.promise;
      return rows(id, "B");
    });
    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.hub.refresh();
      await started.promise;
    });
    act(() => {
      for (const id of [collection, workspace.id]) {
        const [mutable, steady] = rows(id, "B");
        client.setQueryData(homeKeys.continuations(id), [
          { ...mutable, updated_at: time("07") },
          steady,
        ]);
      }
    });
    const duringScan = result.current.hub;
    await act(async () => {
      scan.resolve();
      await pending;
    });
    expect(duringScan.refreshing).toBe(true);
    expect(duringScan.sessions[0].updated_at).toBe(time("07"));
    check("07");
  },
);
