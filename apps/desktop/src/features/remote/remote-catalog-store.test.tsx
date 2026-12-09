// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { SESSION_HISTORY_LIMITS, SESSION_MESSAGE_LIMITS } from "@agentkib/runtime-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RemoteCatalog,
  RemoteCatalogResponse,
  RemoteConnection,
  RemoteStatus,
} from "@/core/remote-types";
import type { ConversationEventPage, WorkspaceSummary } from "@/core/types";
import { useRemoteStore } from "./remote-store";
import { filterSessions, groupSessions } from "@agentkib/session-catalog";
import { sessionCatalogStats } from "@/features/sessions/session-catalog";
import {
  RemoteCatalogBridge,
  readRemoteHistory,
  refreshRemoteCatalog,
  useRemoteCatalogEntries,
  useRemoteCatalogStore,
  remoteRecordId,
  invalidateRemoteHost,
} from "./remote-catalog-store";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/core/api", () => ({ api: { remoteRequest: request } }));
const host = (id = "host-a", status: RemoteConnection["status"] = "online"): RemoteConnection => ({
  id,
  name: "Laptop",
  address: "192.168.1.3:42987",
  status,
  last_seen: 1,
  error: null,
});
const snapshot = (connections: RemoteConnection[]): RemoteStatus => ({
  local: { id: "local-id", name: "Desktop", enabled: false, address: null },
  interfaces: [],
  discovered: [],
  pending: [],
  authorized: [],
  connections,
  pairing_code: null,
  pairing_expires_at: null,
});
const catalog: RemoteCatalog = {
  workspaces: [{ id: "workspace", name: "Design", path: "/projects/design" } as WorkspaceSummary],
  sessions: [
    {
      id: "session",
      workspace_id: "workspace",
      title: "Review",
      agent: "codex",
      availability: "readable",
      archived: false,
      sidechain: false,
    },
  ],
};
const catalogVersion = "ab".repeat(32);
const page: ConversationEventPage = {
  events: [
    {
      id: "event",
      kind: "user-message",
      content: "Synthetic history",
      attachment_count: 0,
      truncated: false,
    },
  ],
  warnings: [],
};
const session = {
  ...catalog.sessions[0],
  id: remoteRecordId("host-a", "session"),
  remote: {
    host_id: "host-a",
    host_name: "Laptop",
    original_id: "session",
    online: true,
    last_synced_at: "2026-09-07T00:00:00Z",
  },
};

describe("remote catalog and history isolation", () => {
  beforeEach(() => {
    for (const id of ["host-a", "host-b"]) invalidateRemoteHost(id);
    useRemoteCatalogStore.setState({ catalogs: {}, errors: {}, revision: 0 });
    useRemoteStore.setState({
      snapshot: snapshot([host()]),
      refresh: vi.fn().mockResolvedValue(undefined),
    });
    request.mockReset();
    request.mockResolvedValue(catalog);
  });
  afterEach(cleanup);

  it("namespaces identical workspace/session IDs by host without mutating source records", async () => {
    useRemoteStore.setState({ snapshot: snapshot([host(), host("host-b")]) });
    await Promise.all([refreshRemoteCatalog("host-a", true), refreshRemoteCatalog("host-b", true)]);
    const { result } = renderHook(useRemoteCatalogEntries);
    expect(new Set(result.current.sessions.map((item) => item.id)).size).toBe(2);
    expect(new Set(result.current.workspaces.map((item) => item.id)).size).toBe(2);
    expect(result.current.sessions[0].workspace_id).toBe(result.current.workspaces[0].id);
    expect(catalog.sessions[0].id).toBe("session");
    expect(catalog.workspaces[0].id).toBe("workspace");
  });

  it("resolves shared native aliases only within the Worker's host", async () => {
    const scalarLead = { ...catalog.sessions[0], id: "lead", indexedSessionId: "native-lead" };
    const multiAliasLead = { ...scalarLead, indexedSessionIds: ["older-lead", "native-lead"] };
    const worker = {
      ...catalog.sessions[0],
      id: "worker",
      orchestration: { role: "worker", leadId: "native-lead", name: "api" },
    };
    useRemoteStore.setState({ snapshot: snapshot([host(), host("host-b")]) });
    request.mockImplementation(async ({ id }) => ({
      ...catalog,
      sessions: [id === "host-a" ? scalarLead : multiAliasLead, worker],
    }));
    await Promise.all([refreshRemoteCatalog("host-a", true), refreshRemoteCatalog("host-b", true)]);
    const { result } = renderHook(useRemoteCatalogEntries);
    const sessions = result.current.sessions;

    for (const hostId of ["host-a", "host-b"]) {
      const entry = sessions.find(({ id }) => id === remoteRecordId(hostId, worker.id));
      if (entry?.orchestration?.role !== "worker") throw new Error("Missing Worker entry");
      const { leadId } = entry.orchestration;
      const lead = sessions.find(({ indexedSessionIds }) => indexedSessionIds?.includes(leadId));
      expect(lead).toMatchObject({
        id: remoteRecordId(hostId, "lead"),
        indexedSessionId: remoteRecordId(hostId, "native-lead"),
        indexedSessionIds: (hostId === "host-a"
          ? ["native-lead"]
          : multiAliasLead.indexedSessionIds
        ).map((alias) => remoteRecordId(hostId, alias)),
        remote: { host_id: hostId, original_id: "lead" },
      });
    }
    expect(
      sessions.some(({ indexedSessionIds }) => indexedSessionIds?.includes("native-lead")),
    ).toBe(false);
    const cached = useRemoteCatalogStore.getState().catalogs;
    expect(cached["host-a"].sessions[0]).toMatchObject(scalarLead);
    expect(cached["host-a"].sessions[0].indexedSessionIds).toBeUndefined();
    expect(cached["host-b"].sessions[0]).toMatchObject(multiAliasLead);
  });

  it("keeps a server-projected managed native alias across parsing, namespace and directory filtering", async () => {
    const nativeId = "managed-native-index";
    // The host has already verified ownership and folded aliases into this native index record.
    // Renderer parsing must retain the display classification without changing history identity.
    const ordinary = [
      {
        ...catalog.sessions[0],
        id: nativeId,
        title: "Managed continuation",
        origin: "interactive",
      },
      { ...catalog.sessions[0], id: "conversation-a", origin: "interactive" },
      { ...catalog.sessions[0], id: "conversation-b", origin: "interactive" },
      {
        ...catalog.sessions[0],
        id: "user-fork",
        origin: "interactive",
        forked_from_session_id: nativeId,
      },
      { ...catalog.sessions[0], id: "unknown", origin: "unknown" },
    ];
    request.mockResolvedValue({
      ...catalog,
      sessions: [
        ...ordinary,
        ...Array.from({ length: 36 }, (_, index) => ({
          ...catalog.sessions[0],
          id: `unowned-exec-${index}`,
          origin: "execution",
        })),
        { ...catalog.sessions[0], id: "auxiliary", origin: "auxiliary" },
      ],
    });
    await refreshRemoteCatalog("host-a", true);
    const { result } = renderHook(useRemoteCatalogEntries);
    const { sessions: remoteSessions, workspaces } = result.current;
    const visible = filterSessions(
      remoteSessions,
      workspaces,
      { query: "", agent: "all", filter: "all" },
      "Untitled session",
    );
    expect(visible.map(({ remote }) => remote.original_id)).toEqual(ordinary.map(({ id }) => id));
    expect(sessionCatalogStats(remoteSessions)).toEqual({
      total: 5,
      readable: 5,
      archived: 0,
      metadata: 0,
    });
    expect(groupSessions(remoteSessions, workspaces)[0].sessions).toEqual(visible);
    const native = visible.find(({ id }) => id === remoteRecordId("host-a", nativeId))!;
    expect(native).toMatchObject({
      id: remoteRecordId("host-a", nativeId),
      origin: "interactive",
      remote: { host_id: "host-a", original_id: nativeId },
    });
    expect(
      filterSessions(
        remoteSessions,
        workspaces,
        { query: "Managed continuation", agent: "codex", filter: "current" },
        "Untitled session",
      ),
    ).toEqual([native]);
    request.mockResolvedValue(page);
    expect(await readRemoteHistory(native)).toEqual(page);
    expect(request).toHaveBeenLastCalledWith({
      operation: "events",
      id: "host-a",
      sessionId: nativeId,
      cursor: undefined,
      limit: 50,
    });
  });

  it("refreshes read-state hosts every five visible seconds, retains old-host cadence, and pauses in background", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get");
    visibility.mockReturnValue("visible");
    const readState = {
      source: "codex-native",
      status: "unread",
      freshness: "current",
      version: "native:v1",
      firstUnread: { type: "threadStart" },
      latestResult: null,
    };
    useRemoteStore.setState({ snapshot: snapshot([host(), host("host-b")]) });
    request.mockImplementation(async ({ id }: { id: string }) =>
      id === "host-a"
        ? { ...catalog, sessions: catalog.sessions.map((session) => ({ ...session, readState })) }
        : catalog,
    );
    const view = render(<RemoteCatalogBridge />);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(request.mock.calls.filter(([arg]) => arg.id === "host-a")).toHaveLength(1);
      expect(request.mock.calls.filter(([arg]) => arg.id === "host-b")).toHaveLength(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(request.mock.calls.filter(([arg]) => arg.id === "host-a")).toHaveLength(2);
      expect(request.mock.calls.filter(([arg]) => arg.id === "host-b")).toHaveLength(1);
      visibility.mockReturnValue("hidden");
      act(() => document.dispatchEvent(new Event("visibilitychange")));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(request.mock.calls.filter(([arg]) => arg.id === "host-a")).toHaveLength(2);
      visibility.mockReturnValue("visible");
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(request.mock.calls.filter(([arg]) => arg.id === "host-a")).toHaveLength(3);
      expect(request.mock.calls.filter(([arg]) => arg.id === "host-b")).toHaveLength(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(request.mock.calls.filter(([arg]) => arg.id === "host-b")).toHaveLength(2);
    } finally {
      view.unmount();
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("deduplicates reads and observes the 30 second snapshot interval", async () => {
    await Promise.all([refreshRemoteCatalog("host-a", true), refreshRemoteCatalog("host-a", true)]);
    await refreshRemoteCatalog("host-a");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("keeps both provenance relationships on their own host, including absent parents", async () => {
    request.mockResolvedValue({
      ...catalog,
      sessions: [
        {
          ...catalog.sessions[0],
          origin: "auxiliary",
          spawned_by_session_id: "parent",
          forked_from_session_id: "fork",
          orchestration: { role: "worker", leadId: "lead", name: "api" },
        },
      ],
    });
    useRemoteStore.setState({ snapshot: snapshot([host(), host("host-b")]) });
    await Promise.all([refreshRemoteCatalog("host-a", true), refreshRemoteCatalog("host-b", true)]);
    const { result } = renderHook(useRemoteCatalogEntries);
    for (const entry of result.current.sessions) {
      expect(entry.origin).toBe("auxiliary");
      expect(entry.spawned_by_session_id).toBe(remoteRecordId(entry.remote.host_id, "parent"));
      expect(entry.forked_from_session_id).toBe(remoteRecordId(entry.remote.host_id, "fork"));
      // A Worker's Project Agent is on the same computer.
      expect(entry.orchestration).toEqual({
        role: "worker",
        leadId: remoteRecordId(entry.remote.host_id, "lead"),
        name: "api",
      });
    }
    expect(result.current.sessions[0].spawned_by_session_id).not.toBe(
      result.current.sessions[1].spawned_by_session_id,
    );
  });

  it("retains the last valid cache when a host returns a malformed directory", async () => {
    await refreshRemoteCatalog("host-a", true);
    const cached = useRemoteCatalogStore.getState().catalogs["host-a"];
    request.mockResolvedValue({ workspaces: null, sessions: [] });
    await refreshRemoteCatalog("host-a", true);
    expect(useRemoteCatalogStore.getState().catalogs["host-a"]).toBe(cached);
    expect(useRemoteCatalogStore.getState().errors["host-a"]).toContain("REMOTE_INVALID_RESPONSE");
  });

  it("sends the cached directory version and keeps its rows and history when unchanged", async () => {
    request.mockResolvedValueOnce({ ...catalog, catalogVersion });
    await refreshRemoteCatalog("host-a", true);
    expect(request).toHaveBeenLastCalledWith({ operation: "catalog", id: "host-a" });
    request.mockResolvedValueOnce(page);
    await readRemoteHistory(session);
    const previous = useRemoteCatalogStore.getState();
    const cached = previous.catalogs["host-a"];
    useRemoteCatalogStore.setState({ errors: { "host-a": "an earlier failure" } });

    request.mockResolvedValueOnce({ notModified: true, catalogVersion });
    await refreshRemoteCatalog("host-a", true);

    expect(request).toHaveBeenLastCalledWith({
      operation: "catalog",
      id: "host-a",
      ifCatalogVersion: catalogVersion,
    });
    const updated = useRemoteCatalogStore.getState();
    expect(updated.catalogs["host-a"].workspaces).toBe(cached.workspaces);
    expect(updated.catalogs["host-a"].sessions).toBe(cached.sessions);
    expect(updated.catalogs["host-a"].catalogVersion).toBe(catalogVersion);
    expect(updated.errors["host-a"]).toBeUndefined();
    expect(updated.revision).toBe(previous.revision);
    useRemoteStore.setState({ snapshot: snapshot([host("host-a", "offline")]) });
    request.mockClear();
    await expect(readRemoteHistory(session)).resolves.toEqual(page);
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["missing", "different"] as const)(
    "rejects an unchanged response with a %s cached directory version",
    async (scenario) => {
      if (scenario === "different") {
        request.mockResolvedValueOnce({ ...catalog, catalogVersion: "cd".repeat(32) });
        await refreshRemoteCatalog("host-a", true);
      }
      const cached = useRemoteCatalogStore.getState().catalogs["host-a"];
      request.mockResolvedValueOnce({ notModified: true, catalogVersion });
      await refreshRemoteCatalog("host-a", true);

      expect(useRemoteCatalogStore.getState().catalogs["host-a"]).toBe(cached);
      expect(useRemoteCatalogStore.getState().errors["host-a"]).toContain(
        "REMOTE_INVALID_RESPONSE",
      );
    },
  );

  it("discards a late unchanged response after the host was revoked", async () => {
    request.mockResolvedValueOnce({ ...catalog, catalogVersion });
    await refreshRemoteCatalog("host-a", true);
    let resolve!: (value: RemoteCatalogResponse) => void;
    request.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const reading = refreshRemoteCatalog("host-a", true);
    useRemoteStore.setState({ snapshot: snapshot([host("host-a", "revoked")]) });
    useRemoteStore.setState({ snapshot: snapshot([host()]) });
    resolve({ notModified: true, catalogVersion });
    await reading;

    expect(useRemoteCatalogStore.getState().catalogs["host-a"]).toBeUndefined();
    expect(useRemoteCatalogStore.getState().errors["host-a"]).toBeUndefined();
  });

  it("refreshes valid directory rows without pruning their cached history on an unknown row", async () => {
    await refreshRemoteCatalog("host-a", true);
    request.mockResolvedValue(page);
    await readRemoteHistory(session);
    request.mockResolvedValue({
      ...catalog,
      sessions: [
        { ...catalog.sessions[0], id: "unknown", agent: "future-agent" },
        { ...catalog.sessions[0], title: "Updated known session" },
      ],
    });
    await refreshRemoteCatalog("host-a", true);

    expect(useRemoteCatalogStore.getState().catalogs["host-a"]?.sessions).toMatchObject([
      { id: "session", title: "Updated known session" },
    ]);
    expect(useRemoteCatalogStore.getState().errors["host-a"]).toBeUndefined();
    useRemoteStore.setState({ snapshot: snapshot([host("host-a", "offline")]) });
    request.mockClear();
    await expect(readRemoteHistory(session)).resolves.toEqual(page);
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the next cursor and cached page when every history row was skipped", async () => {
    await refreshRemoteCatalog("host-a", true);
    request.mockResolvedValueOnce({
      events: [{ ...page.events[0], kind: "future-event" }],
      next_cursor: "older",
      warnings: ["fixture-warning"],
    });
    const filtered = await readRemoteHistory(session);
    expect(filtered).toEqual({ events: [], next_cursor: "older", warnings: ["fixture-warning"] });

    request.mockResolvedValueOnce(page);
    await expect(readRemoteHistory(session, filtered.next_cursor)).resolves.toEqual(page);
    expect(request).toHaveBeenLastCalledWith({
      operation: "events",
      id: "host-a",
      sessionId: "session",
      cursor: "older",
      limit: 50,
    });
    useRemoteStore.setState({ snapshot: snapshot([host("host-a", "offline")]) });
    request.mockClear();
    await expect(readRemoteHistory(session)).resolves.toEqual(filtered);
    await expect(readRemoteHistory(session, filtered.next_cursor)).resolves.toEqual(page);
    expect(request).not.toHaveBeenCalled();
  });

  it("retains loaded history while offline and makes no offline network request", async () => {
    await refreshRemoteCatalog("host-a", true);
    request.mockResolvedValue(page);
    expect(await readRemoteHistory(session)).toEqual(page);
    expect(request).toHaveBeenLastCalledWith({
      operation: "events",
      id: "host-a",
      sessionId: "session",
      cursor: undefined,
      limit: 50,
    });
    useRemoteStore.setState({ snapshot: snapshot([host("host-a", "offline")]) });
    request.mockClear();
    expect(await readRemoteHistory(session)).toEqual(page);
    expect(request).not.toHaveBeenCalled();
    const { result } = renderHook(useRemoteCatalogEntries);
    expect(result.current.sessions[0].remote?.online).toBe(false);
    await expect(readRemoteHistory(session, "uncached-page")).rejects.toThrow("REMOTE_OFFLINE");
  });

  it("caps 300 large pages across hosts by bytes and evicts the oldest", async () => {
    useRemoteStore.setState({ snapshot: snapshot([host(), host("host-b")]) });
    await Promise.all([refreshRemoteCatalog("host-a", true), refreshRemoteCatalog("host-b", true)]);
    const pageContent = "界".repeat(Math.floor(SESSION_MESSAGE_LIMITS.bytes / 3));
    const largePage = {
      events: Array.from({ length: 3 }, (_, index) => ({
        ...page.events[0],
        id: `event-${index}`,
        content: pageContent,
      })),
      warnings: ["synthetic-history-warning"],
    };
    const inputs = Array.from({ length: 300 }, (_, index) => {
      const source =
        index % 2 === 0
          ? session
          : {
              ...session,
              id: remoteRecordId("host-b", session.remote.original_id),
              remote: { ...session.remote, host_id: "host-b" },
            };
      const cursor = `cursor-${index.toString().padStart(3, "0")}`;
      const key = JSON.stringify([source.remote.host_id, source.remote.original_id, cursor]);
      return { source, cursor, key };
    });
    request.mockResolvedValue(largePage);
    for (const { source, cursor } of inputs) await readRemoteHistory(source, cursor);

    useRemoteStore.setState({
      snapshot: snapshot([host("host-a", "offline"), host("host-b", "offline")]),
    });
    request.mockClear();
    const reads = await Promise.allSettled(
      inputs.map(({ source, cursor }) => readRemoteHistory(source, cursor)),
    );
    const encoder = new TextEncoder();
    const pageBytes = encoder.encode(JSON.stringify(largePage)).byteLength;
    const entryBytes = pageBytes + encoder.encode(inputs[0]!.key).byteLength;
    const retainedCount = Math.floor(SESSION_HISTORY_LIMITS.cacheBytes / entryBytes);
    const firstRetained = inputs.length - retainedCount;
    expect(reads.map(({ status }) => status)).toEqual(
      inputs.map((_, index) => (index < firstRetained ? "rejected" : "fulfilled")),
    );
    const retainedBytes = reads.reduce((bytes, read, index) => {
      if (read.status === "rejected") {
        expect(read.reason).toMatchObject({ message: "REMOTE_OFFLINE" });
        return bytes;
      }
      return (
        bytes +
        encoder.encode(inputs[index]!.key).byteLength +
        encoder.encode(JSON.stringify(read.value)).byteLength
      );
    }, 0);
    expect(retainedBytes).toBeLessThanOrEqual(SESSION_HISTORY_LIMITS.cacheBytes);
    expect(retainedBytes + entryBytes).toBeGreaterThan(SESSION_HISTORY_LIMITS.cacheBytes);
    expect(request).not.toHaveBeenCalled();
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)!;
      expect([key, localStorage.getItem(key)].join(" ")).not.toMatch(/host-[ab]|remote:/);
    }

    useRemoteStore.setState({ snapshot: snapshot([host(), host("host-b")]) });
    request.mockResolvedValueOnce({ ...catalog, catalogVersion, sessions: [] });
    await refreshRemoteCatalog("host-b", true);
    request.mockResolvedValueOnce(largePage);
    await readRemoteHistory(session, "cursor-new");

    useRemoteStore.setState({ snapshot: snapshot([host("host-a", "offline")]) });
    const oldestRemaining = inputs.slice(firstRetained).find(({ source }) => source === session)!;
    await expect(readRemoteHistory(session, oldestRemaining.cursor)).resolves.toEqual(largePage);
  });

  it("lets newer pages use space freed by replacing entries at the same cursor", async () => {
    await refreshRemoteCatalog("host-a", true);
    const largePage = {
      events: Array.from({ length: 3 }, (_, index) => ({
        ...page.events[0],
        id: `event-${index}`,
        content: "x".repeat(SESSION_MESSAGE_LIMITS.bytes),
      })),
      warnings: [],
    };
    const bytes = new TextEncoder().encode(JSON.stringify(largePage)).byteLength;
    const pages = Math.floor(SESSION_HISTORY_LIMITS.cacheBytes / (bytes + 128));
    request.mockResolvedValue(largePage);
    for (let index = 0; index < pages; index++) {
      await readRemoteHistory(session, `cursor-${index}`);
    }
    request.mockResolvedValueOnce(page);
    await readRemoteHistory(session, "cursor-0");
    await readRemoteHistory(session, "new-page");

    useRemoteStore.setState({ snapshot: snapshot([host("host-a", "offline")]) });
    await expect(readRemoteHistory(session, "cursor-0")).resolves.toEqual(page);
    await expect(readRemoteHistory(session, "cursor-1")).resolves.toEqual(largePage);
    await expect(readRemoteHistory(session, "new-page")).resolves.toEqual(largePage);
  });

  it.each(["removed", "metadata"])(
    "prunes %s history after a successful catalog and rejects late pages",
    async (state) => {
      await refreshRemoteCatalog("host-a", true);
      request.mockResolvedValue(page);
      await readRemoteHistory(session);
      let resolve!: (value: ConversationEventPage) => void;
      request.mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      );
      const reading = readRemoteHistory(session, "older");
      request.mockResolvedValue({
        ...catalog,
        sessions:
          state === "removed" ? [] : [{ ...catalog.sessions[0], availability: "metadata-only" }],
      });
      await refreshRemoteCatalog("host-a", true);
      resolve(page);
      await expect(reading).rejects.toThrow("REMOTE_SESSION_NOT_FOUND");
      useRemoteStore.setState({ snapshot: snapshot([host("host-a", "offline")]) });
      request.mockClear();
      await expect(readRemoteHistory(session)).rejects.toThrow("REMOTE_SESSION_NOT_FOUND");
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each(["revoked", "sharing-disabled", "index-disabled", "identity-changed"] as const)(
    "clears history and catalog on %s and rejects delayed pages",
    async (state) => {
      await refreshRemoteCatalog("host-a", true);
      let resolve!: (value: ConversationEventPage) => void;
      request.mockReturnValue(
        new Promise((done) => {
          resolve = done;
        }),
      );
      const reading = readRemoteHistory(session);
      useRemoteStore.setState({ snapshot: snapshot([host("host-a", state)]) });
      resolve(page);
      await expect(reading).rejects.toThrow("REMOTE_REVOKED");
      expect(useRemoteCatalogStore.getState().catalogs).toEqual({});
      await expect(readRemoteHistory(session)).rejects.toThrow("REMOTE_REVOKED");
      const revision = useRemoteCatalogStore.getState().revision;
      useRemoteStore.setState({ snapshot: snapshot([host("host-a", state)]) });
      expect(useRemoteCatalogStore.getState().revision).toBe(revision);
    },
  );

  it("does not restore a removed host from a late catalog response", async () => {
    let resolve!: (value: RemoteCatalog) => void;
    request.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const reading = refreshRemoteCatalog("host-a", true);
    useRemoteStore.setState({ snapshot: snapshot([]) });
    resolve(catalog);
    await reading;
    expect(useRemoteCatalogStore.getState().catalogs).toEqual({});
  });

  it("clears catalog upon an explicit permission error, not a transient network error", async () => {
    await refreshRemoteCatalog("host-a", true);
    request.mockRejectedValue(new Error("REMOTE_OFFLINE"));
    await refreshRemoteCatalog("host-a", true);
    expect(useRemoteCatalogStore.getState().catalogs["host-a"]).toBeDefined();
    request.mockRejectedValue(new Error("REMOTE_INDEX_DISABLED"));
    await refreshRemoteCatalog("host-a", true);
    expect(useRemoteCatalogStore.getState().catalogs["host-a"]).toBeUndefined();
  });

  it("loaded-only selectors do not trigger scans, reads or history requests", async () => {
    const { result } = renderHook(useRemoteCatalogEntries);
    expect(result.current.sessions).toEqual([]);
    expect(request).not.toHaveBeenCalled();
    await act(() => refreshRemoteCatalog("host-a", true));
    expect(result.current.sessions).toHaveLength(1);
    expect(request).toHaveBeenCalledExactlyOnceWith({ operation: "catalog", id: "host-a" });
  });

  it("advances per-host epochs only on that host's invalidation or reconnect, not on catalogVersion refresh", async () => {
    useRemoteStore.setState({ snapshot: snapshot([host("host-a"), host("host-b")]) });
    request.mockResolvedValueOnce({ ...catalog, catalogVersion: "aa".repeat(32) });
    await refreshRemoteCatalog("host-a", true);
    const epochA0 = useRemoteCatalogStore.getState().hostEpochs["host-a"] ?? 0;
    const epochB0 = useRemoteCatalogStore.getState().hostEpochs["host-b"] ?? 0;

    // Periodic catalog refresh changing catalogVersion does not advance hostEpochs.
    request.mockResolvedValueOnce({ ...catalog, catalogVersion: "bb".repeat(32) });
    await refreshRemoteCatalog("host-a", true);
    expect(useRemoteCatalogStore.getState().hostEpochs["host-a"] ?? 0).toBe(epochA0);

    // Invalidating host-b does not advance host-a's epoch.
    invalidateRemoteHost("host-b");
    expect(useRemoteCatalogStore.getState().hostEpochs["host-a"] ?? 0).toBe(epochA0);
    expect(useRemoteCatalogStore.getState().hostEpochs["host-b"]).toBe(epochB0 + 1);

    // Going offline then back online advances only host-a's epoch.
    useRemoteStore.setState({
      snapshot: snapshot([host("host-a", "offline"), host("host-b", "online")]),
    });
    expect(useRemoteCatalogStore.getState().hostEpochs["host-a"] ?? 0).toBe(epochA0);
    useRemoteStore.setState({
      snapshot: snapshot([host("host-a", "online"), host("host-b", "online")]),
    });
    expect(useRemoteCatalogStore.getState().hostEpochs["host-a"]).toBe(epochA0 + 1);
    expect(useRemoteCatalogStore.getState().hostEpochs["host-b"]).toBe(epochB0 + 1);
  });
});
