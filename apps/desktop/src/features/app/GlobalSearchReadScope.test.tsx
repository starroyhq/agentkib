// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { api } from "@/core/api";
import { initializeI18n } from "@/core/i18n";
import type { ConversationSessionSummary, RuntimeInfo, WorkspaceSummary } from "@/core/types";
import { homeKeys } from "@/features/home/home-query";
import { useDesktopReadScope } from "@/features/sessions/read-state-scope";
import { useSessionCatalog } from "@/features/sessions/useSessionCatalog";
import { useAppStore } from "@/stores/app-store";
import { deferred } from "@/test/deferred";
import type { DesktopAccountStatus } from "../../../electron/main/account/state";
import { GlobalSearchDialog } from "./GlobalSearchDialog";

vi.mock("@/core/api", () => ({
  api: {
    workspaceSessions: vi.fn(),
    workspaceSessionStatus: async () => [],
    refreshWorkspaceSessions: vi.fn(),
  },
}));
vi.mock("./useSearchAssets", () => ({
  SEARCH_ASSET_LIMIT: 500,
  useSearchAssets: () => ({
    assets: [],
    loading: false,
    error: "",
    limited: false,
    retry: vi.fn(),
  }),
}));
vi.mock("@/features/sessions/conversation-catalog", () => ({
  useConversationCatalog: () => ({ ready: true, sessions: [] }),
}));

const workspace = { id: "project", name: "Project", path: "/project" } as WorkspaceSummary;
const workspaces = [workspace];
const listKey = homeKeys.continuations(workspace.id);
const time = (hour: string) => `2026-12-14T${hour}:00:00Z`;
function rows(label: string, hour: string): ConversationSessionSummary[] {
  const row: ConversationSessionSummary = {
    id: "mutable",
    workspace_id: workspace.id,
    title: `Mutable ${label}`,
    agent: "codex",
    availability: "readable",
    archived: false,
    sidechain: false,
    updated_at: time(hour),
    readState: {
      source: "agentkib",
      status: "unread",
      freshness: "current",
      version: label,
      firstUnread: { type: "threadStart" },
      latestResult: null,
    },
  };
  return [row, { ...row, id: "steady", title: "Steady", updated_at: time("05") }];
}

function setup() {
  useAppStore.getState().setRuntime({ session_index_enabled: true } as RuntimeInfo);
  let receive!: (status: DesktopAccountStatus) => void;
  vi.stubGlobal("agentkibDesktop", {
    account: {
      request: () => deferred<DesktopAccountStatus>().promise,
      onStatus(listener: typeof receive) {
        receive = listener;
        return vi.fn();
      },
    },
  });
  const publish = (id: string, deviceId: string) =>
    act(() =>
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
        device: { deviceId, ownership: "owned" },
      }),
    );
  const client = new QueryClient();
  const props = {
    entries: [],
    workspaces,
    onOpenChange: vi.fn(),
    onNavigate: vi.fn(),
    onOpenWorkspace: vi.fn(),
    onOpenSession: vi.fn(),
    onSessionSettings: vi.fn(),
  };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const dialog = (open: boolean) => <GlobalSearchDialog {...props} open={open} />;
  // The application root observes account changes while route components come and go.
  renderHook(useDesktopReadScope);
  publish("A", "desktop");
  return { client, publish, wrapper, dialog };
}

function expectOrder(first: string, second: string) {
  expect(
    screen.getAllByRole("option", { name: /Mutable |Steady/ }).map((row) => row.textContent),
  ).toEqual([expect.stringContaining(first), expect.stringContaining(second)]);
}

beforeAll(() => initializeI18n("en-US"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each([
  { source: "directory", id: "B", device: "desktop", elapsed: 31_000 },
  { source: "search", id: "A", device: "new-device", elapsed: 31_000 },
  { source: "search", id: "B", device: "desktop", elapsed: 0, remount: true },
])(
  "searches after switching to $id/$device with cache from $source ($elapsed ms)",
  async ({ source, id, device, elapsed, remount }) => {
    const { client, publish, wrapper, dialog } = setup();
    const previous = deferred<ConversationSessionSummary[]>();
    vi.mocked(api.workspaceSessions).mockReturnValue(previous.promise);
    vi.mocked(api.refreshWorkspaceSessions).mockResolvedValue(rows("A", "09"));
    const view = render(dialog(source === "search"), { wrapper });
    const directory =
      source === "directory"
        ? renderHook(() => useSessionCatalog(workspaces, true), { wrapper })
        : undefined;
    await act(async () => previous.resolve(rows("A", "09")));
    expect(client.getQueryData(listKey)).toEqual(rows("A", "09"));
    if (source === "search") expectOrder("Mutable A", "Steady");
    directory?.unmount();
    if (remount) view.unmount();
    else view.rerender(dialog(false));

    const current = deferred<ConversationSessionSummary[]>();
    vi.mocked(api.workspaceSessions).mockClear().mockReturnValue(current.promise);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + elapsed);
    publish(id, device);
    if (remount) render(dialog(true), { wrapper, reactStrictMode: true });
    else view.rerender(dialog(true));
    expect
      .soft(client.getQueryData<ConversationSessionSummary[]>(listKey)?.[0]?.updated_at)
      .toBeUndefined();
    expect
      .soft(client.getQueryData<ConversationSessionSummary[]>(listKey)?.[0]?.readState)
      .toBeUndefined();
    await act(async () => current.resolve(rows("B", "01")));
    expect(api.workspaceSessions).toHaveBeenCalledExactlyOnceWith(workspace.id);
    expect.soft(client.getQueryData(listKey)).toEqual(rows("B", "01"));
    expectOrder("Steady", "Mutable B");
  },
);

it("refetches an open search on scope change and ignores the previous reader's late result", async () => {
  const { client, publish, wrapper, dialog } = setup();
  const previous = deferred<ConversationSessionSummary[]>();
  const current = deferred<ConversationSessionSummary[]>();
  vi.mocked(api.workspaceSessions)
    .mockReturnValueOnce(previous.promise)
    .mockReturnValueOnce(current.promise);
  render(dialog(true), { wrapper });
  expect(api.workspaceSessions).toHaveBeenCalledTimes(1);
  publish("B", "desktop");
  await act(async () => current.resolve(rows("B", "01")));
  expect(api.workspaceSessions).toHaveBeenCalledTimes(2);
  expectOrder("Steady", "Mutable B");
  await act(async () => previous.resolve(rows("A", "09")));
  expect(client.getQueryData(listKey)).toEqual(rows("B", "01"));
  expectOrder("Steady", "Mutable B");

  vi.mocked(api.workspaceSessions).mockResolvedValueOnce(rows("B", "00"));
  await act(async () => client.refetchQueries({ queryKey: listKey, exact: true }));
  expect(client.getQueryData(listKey)).toEqual(rows("B", "01"));
  expectOrder("Steady", "Mutable B");
});
