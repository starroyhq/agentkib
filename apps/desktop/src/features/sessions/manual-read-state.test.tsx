// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationReadState } from "@agentkib/web-client";
import { manualReadStateTarget } from "@agentkib/session-ui";
import { initializeI18n } from "@/core/i18n";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import type { ConversationSessionSummary } from "@/core/types";
import { api } from "@/core/api";
import { useRemoteCatalogStore } from "@/features/remote/remote-catalog-store";
import { remoteReadStateClient } from "@/features/remote/remote-read-state";
import { sessionCopy } from "./conversation/session-copy";
import { SessionRowMenu } from "./SessionRowMenu";

const { client, createConversationClient, applyDesktopReadStateMock, readScopeMock } = vi.hoisted(
  () => ({
    client: {
      sessionCapabilities: vi.fn(),
      access: vi.fn(),
      live: vi.fn(),
      sessionAction: vi.fn(),
      setSessionPinned: vi.fn(),
      markReadState: vi.fn(),
      readState: vi.fn(),
    },
    createConversationClient: vi.fn(),
    applyDesktopReadStateMock: vi.fn(),
    readScopeMock: {
      current: { key: "local-scope:1", ready: true, identityKey: "local-scope" },
    },
  }),
);

vi.mock("@/core/conversation-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/conversation-bridge")>()),
  createDesktopConversationClient: createConversationClient,
}));
vi.mock("./conversation-catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./conversation-catalog")>()),
  applyDesktopReadState: applyDesktopReadStateMock,
}));
vi.mock("./read-state-scope", () => ({
  desktopReadScope: () => readScopeMock.current,
  useDesktopReadScope: () => readScopeMock.current,
}));
vi.mock("@/core/api", () => ({
  api: {
    remoteRequest: vi.fn(),
  },
}));

const copy = sessionCopy["zh-CN"];

const makeReadState = (overrides: Partial<ConversationReadState> = {}): ConversationReadState => ({
  source: "agentkib",
  status: "unread",
  freshness: "current",
  version: "agentkib:v1",
  firstUnread: { type: "result", resultId: "res-1", turnId: "turn-1" },
  latestResult: {
    id: "res-1",
    turnId: "turn-1",
    itemId: "item-1",
    outcome: "completed",
    completedAt: "2026-11-28T00:00:00Z",
  },
  ...overrides,
});

const makeSession = (
  agent: ConversationSessionSummary["agent"],
  overrides: Partial<ConversationSessionSummary> = {},
): ConversationSessionSummary => ({
  id: "session-1",
  agent,
  title: "测试会话",
  workspace_id: "ws-1",
  archived: false,
  sidechain: false,
  availability: "readable",
  readState: makeReadState(),
  ...overrides,
});

beforeAll(() => initializeI18n("zh-CN"));
let testScopeCounter = 0;
beforeEach(() => {
  testScopeCounter += 1;
  readScopeMock.current = {
    key: `local-scope:${testScopeCounter}`,
    ready: true,
    identityKey: `local-scope:${testScopeCounter}`,
  };
  for (const mock of Object.values(client)) mock.mockReset();
  applyDesktopReadStateMock.mockReset();
  vi.mocked(api.remoteRequest).mockReset();
  createConversationClient.mockReset().mockReturnValue(client);
  client.sessionCapabilities.mockResolvedValue({ sessionId: "session-1", features: {} });
  client.access.mockResolvedValue({
    status: "approved",
    bootId: "boot",
    csrfToken: "",
    readStateVersion: 1,
    readStateMarkVersion: 1,
  });
  useRemoteCatalogStore.setState({ catalogs: {}, errors: {}, revision: 0 });
});
afterEach(() => {
  cleanup();
});

function openRowMenu(
  session: ConversationSessionSummary,
  props: Partial<Parameters<typeof SessionRowMenu>[0]> = {},
) {
  render(
    <AppDialogProvider>
      <SessionRowMenu session={session} {...props} />
    </AppDialogProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
}

describe("manual read-state marking (desktop local and peer-remote)", () => {
  it("computes manualReadStateTarget for read, unread, manualVersion, empty, and unavailable states", () => {
    expect(manualReadStateTarget(makeReadState({ status: "unread", version: "v1" }))).toEqual({
      mark: "read",
      expectedVersion: "v1",
      seenResultId: "res-1",
    });
    expect(
      manualReadStateTarget(
        makeReadState({ status: "read", version: "v2", latestResult: null, firstUnread: null }),
      ),
    ).toEqual({
      mark: "unread",
      expectedVersion: "v2",
      seenResultId: null,
    });
    expect(
      manualReadStateTarget(
        makeReadState({ status: "unread", version: null, manualVersion: "agentkib:manual-1" }),
      ),
    ).toEqual({
      mark: "read",
      expectedVersion: "agentkib:manual-1",
      seenResultId: "res-1",
    });
    expect(manualReadStateTarget(makeReadState({ status: "unknown" }))).toBeNull();
    expect(manualReadStateTarget(makeReadState({ freshness: "stale" }))).toBeNull();
    expect(manualReadStateTarget(makeReadState({ version: null }))).toBeNull();
    expect(manualReadStateTarget(undefined)).toBeNull();
  });

  it.each(["codex", "claude-code", "devin"] as const)(
    "marks an unread %s session as read and updates the local catalog row",
    async (agent) => {
      const updated = makeReadState({ status: "read", version: "agentkib:v2", firstUnread: null });
      client.markReadState.mockResolvedValueOnce({ readState: updated, acknowledged: true });
      const onChanged = vi.fn();

      openRowMenu(makeSession(agent), { onChanged });
      const item = await screen.findByRole("menuitem", { name: "标为已读" });
      expect(item).not.toHaveAttribute("aria-disabled");
      expect(item).not.toHaveAttribute("title");

      fireEvent.click(item);
      await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
      expect(client.markReadState).toHaveBeenCalledExactlyOnceWith(
        "session-1",
        "agentkib:v1",
        "res-1",
        "read",
      );
      expect(applyDesktopReadStateMock).toHaveBeenCalledExactlyOnceWith(
        expect.any(String),
        "session-1",
        updated,
        "agentkib:v1",
        undefined,
      );
    },
  );

  it("marks a read empty session as unread with seenResultId=null", async () => {
    const readEmpty = makeReadState({
      status: "read",
      version: "codex:v1",
      source: "codex-native",
      latestResult: null,
      firstUnread: null,
    });
    const markedUnread = makeReadState({
      status: "unread",
      version: "codex:v2",
      source: "codex-native",
      latestResult: null,
      firstUnread: { type: "threadStart" },
    });
    client.markReadState.mockResolvedValueOnce({ readState: markedUnread, acknowledged: true });

    openRowMenu(makeSession("codex", { readState: readEmpty }));
    const item = await screen.findByRole("menuitem", { name: "标为未读" });
    fireEvent.click(item);

    await waitFor(() =>
      expect(client.markReadState).toHaveBeenCalledExactlyOnceWith(
        "session-1",
        "codex:v1",
        null,
        "unread",
      ),
    );
    expect(applyDesktopReadStateMock).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      "session-1",
      markedUnread,
      "codex:v1",
      undefined,
    );
  });

  it("uses manualVersion when proof is pending (version is null)", async () => {
    const pendingProof = makeReadState({
      status: "unread",
      version: null,
      manualVersion: "agentkib:pending-v1",
      canAcknowledge: false,
    });
    const updated = makeReadState({ status: "read", version: "agentkib:v2", firstUnread: null });
    client.markReadState.mockResolvedValueOnce({ readState: updated, acknowledged: true });

    openRowMenu(makeSession("claude-code", { readState: pendingProof }));
    const item = await screen.findByRole("menuitem", { name: "标为已读" });
    expect(item).not.toHaveAttribute("aria-disabled");
    fireEvent.click(item);

    await waitFor(() =>
      expect(client.markReadState).toHaveBeenCalledExactlyOnceWith(
        "session-1",
        "agentkib:pending-v1",
        "res-1",
        "read",
      ),
    );
  });

  it.each([
    ["unknown status", makeReadState({ status: "unknown" })],
    ["missing version", makeReadState({ status: "unread", version: null })],
    ["stale native state", makeReadState({ status: "read", freshness: "stale" })],
    ["missing readState", undefined],
  ])("keeps item visible and disabled without tooltip for %s (U16)", async (_, readState) => {
    openRowMenu(makeSession("codex", { readState }));
    const item = await screen.findByRole("menuitem", {
      name: readState?.status === "read" ? "标为未读" : "标为已读",
    });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).not.toHaveAttribute("title");
    fireEvent.click(item);
    expect(client.markReadState).not.toHaveBeenCalled();
  });

  it("hides manual read/unread when readStateMarkVersion is omitted or provider lacks readState", async () => {
    client.access.mockResolvedValueOnce({
      status: "approved",
      bootId: "boot",
      csrfToken: "",
      readStateVersion: 1,
    });
    openRowMenu(makeSession("codex"));
    await act(async () => {});
    expect(screen.queryByRole("menuitem", { name: /标为已读|标为未读/ })).toBeNull();

    cleanup();
    openRowMenu(makeSession("deepseek-harness", { readState: undefined }));
    await act(async () => {});
    expect(screen.queryByRole("menuitem", { name: /标为已读|标为未读/ })).toBeNull();
  });

  it("reconciles on conflict by applying read-back state without replaying the write", async () => {
    const serverState = makeReadState({
      status: "unread",
      version: "agentkib:v9",
      latestResult: {
        id: "res-9",
        turnId: "turn-9",
        itemId: "item-9",
        outcome: "completed",
        completedAt: "2026-11-28T01:00:00Z",
      },
    });
    client.markReadState.mockResolvedValueOnce({
      readState: serverState,
      acknowledged: false,
      conflict: true,
    });
    const onChanged = vi.fn();

    openRowMenu(makeSession("codex"), { onChanged });
    fireEvent.click(await screen.findByRole("menuitem", { name: "标为已读" }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(client.markReadState).toHaveBeenCalledTimes(1);
    expect(applyDesktopReadStateMock).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      "session-1",
      serverState,
      "agentkib:v1",
      undefined,
    );
  });

  it("submits peer-remote manual mark via remoteRequest and reconciles conflicts via read-state", async () => {
    const remoteState = makeReadState({ status: "read", version: "remote:v1", firstUnread: null });
    const markedUnread = makeReadState({
      status: "unread",
      version: "remote:v2",
      firstUnread: { type: "threadStart" },
    });
    useRemoteCatalogStore.setState({
      catalogs: {
        "host-1": {
          workspaces: [],
          sessions: [makeSession("codex", { id: "orig-1", readState: remoteState })],
          readStateMarkVersion: 1,
          syncedAt: "2026-11-28T00:00:00Z",
        },
      },
      errors: {},
      revision: 0,
    });
    vi.mocked(api.remoteRequest).mockResolvedValueOnce({ readState: markedUnread });

    const remoteSession = makeSession("codex", {
      id: 'remote:["host-1","orig-1"]',
      readState: remoteState,
      remote: {
        host_id: "host-1",
        host_name: "Studio Mac",
        original_id: "orig-1",
        online: true,
        last_synced_at: "2026-11-28T00:00:00Z",
      },
    });
    openRowMenu(remoteSession, { pinOnly: true, remoteReadStateMarkSupported: true });
    const item = screen.getByRole("menuitem", { name: "标为未读" });
    expect(item).not.toHaveAttribute("aria-disabled");
    fireEvent.click(item);

    await waitFor(() =>
      expect(api.remoteRequest).toHaveBeenCalledWith({
        operation: "read-state-update",
        id: "host-1",
        sessionId: "orig-1",
        expectedVersion: "remote:v1",
        seenResultId: "res-1",
        mark: "unread",
      }),
    );
    expect(useRemoteCatalogStore.getState().catalogs["host-1"]?.sessions[0]?.readState).toEqual(
      markedUnread,
    );

    // Conflict on peer-remote must read back without replaying write.
    const latestOnHost = makeReadState({ status: "unread", version: "remote:v5" });
    vi.mocked(api.remoteRequest)
      .mockReset()
      .mockRejectedValueOnce(new Error("RuntimeRequestError: REMOTE_READ_STATE_CONFLICT"))
      .mockResolvedValueOnce({ readState: latestOnHost });
    const peer = remoteReadStateClient("host-1", "orig-1");
    const reconciled = await peer.markReadState("orig-1", "remote:v2", "res-1", "read");
    expect(reconciled).toEqual({ readState: latestOnHost, acknowledged: false, conflict: true });
    expect(vi.mocked(api.remoteRequest).mock.calls.map(([arg]) => arg.operation)).toEqual([
      "read-state-update",
      "read-state",
    ]);
  });

  it("disables manual read-state item when peer-remote host is offline", () => {
    const remoteSession = makeSession("devin", {
      id: 'remote:["host-1","orig-1"]',
      readState: makeReadState({ status: "unread", version: "remote:v1" }),
      remote: {
        host_id: "host-1",
        host_name: "Studio Mac",
        original_id: "orig-1",
        online: false,
        last_synced_at: "2026-11-28T00:00:00Z",
      },
    });
    openRowMenu(remoteSession, { pinOnly: true, remoteReadStateMarkSupported: true });
    const item = screen.getByRole("menuitem", { name: "标为已读" });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).not.toHaveAttribute("title");
  });

  it("keeps a confirmed mark item visible and disabled when reopening hits a 503 capability probe failure (U16)", async () => {
    const readSession = makeSession("claude-code", {
      readState: makeReadState({ status: "read", version: "agentkib:v1", firstUnread: null }),
    });
    openRowMenu(readSession);
    const enabledItem = await screen.findByRole("menuitem", { name: "标为未读" });
    expect(enabledItem).not.toHaveAttribute("aria-disabled");

    // Close the menu.
    fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "标为未读" })).toBeNull());

    // Reopen while capability probe transiently returns 503: item must remain in place and disabled.
    client.access.mockRejectedValueOnce(new Error("503 service unavailable"));
    fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
    const disabledItem = await screen.findByRole("menuitem", { name: "标为未读" });
    await waitFor(() => expect(disabledItem).toHaveAttribute("aria-disabled", "true"));
    expect(disabledItem).not.toHaveAttribute("title");
  });

  it("drops an old reader receipt when reader scope changes while markReadState is in flight", async () => {
    let settleWrite!: (value: { readState: ConversationReadState; acknowledged: boolean }) => void;
    client.markReadState.mockImplementationOnce(
      () => new Promise((resolve) => (settleWrite = resolve)),
    );
    const pendingProof = makeReadState({
      status: "unread",
      version: null,
      manualVersion: "old-reader-v1",
      canAcknowledge: false,
    });
    const onChanged = vi.fn();
    openRowMenu(makeSession("claude-code", { readState: pendingProof }), { onChanged });
    fireEvent.click(await screen.findByRole("menuitem", { name: "标为已读" }));
    await waitFor(() => expect(client.markReadState).toHaveBeenCalledOnce());

    // Switch to a different reader scope before the old receipt resolves.
    readScopeMock.current = {
      key: "account:new-reader:99",
      ready: true,
      identityKey: "account:new-reader",
    };
    const oldReceipt = makeReadState({
      status: "read",
      version: null,
      manualVersion: "old-reader-v2",
      firstUnread: null,
    });
    await act(async () => {
      settleWrite({ readState: oldReceipt, acknowledged: true });
    });

    expect(applyDesktopReadStateMock).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });
});
