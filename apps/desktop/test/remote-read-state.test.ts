import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PEER_RESPONSE_CAPABILITIES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { Commands } from "../../../packages/backend/src/commands";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import type {
  ConversationEvent,
  ConversationEventPage,
} from "../../../packages/backend/src/session-events";
import { SessionIndex } from "../../../packages/backend/src/session-index";
import { SESSION_AGENTS, SessionReaders } from "../../../packages/backend/src/session-readers";
import { BackendStore } from "../../../packages/backend/src/store";
import type {
  exchangeRemotePeer,
  RemoteTlsRequestHandler,
} from "../../../packages/backend/src/remote-tls";
import { parseRemoteCatalog, parseRemoteEvents } from "../src/features/remote/remote-payload";
import * as parser037 from "./fixtures/remote-payload-v0.37";

const network = vi.hoisted(() => ({
  handler: undefined as RemoteTlsRequestHandler | undefined,
  exchange: vi.fn<typeof exchangeRemotePeer>(),
}));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  networkInterfaces: () => ({
    test: [{ family: "IPv4", internal: false, address: "192.168.20.10" }],
  }),
}));
vi.mock("bonjour-service", () => ({
  default: class {
    find() {
      return { on() {}, start() {}, stop() {}, update() {} };
    }
    publish() {
      return { stop() {} };
    }
    destroy() {}
  },
}));
vi.mock("../../../packages/backend/src/remote-tls", async (original) => ({
  ...(await original<typeof import("../../../packages/backend/src/remote-tls")>()),
  exchangeRemotePeer: network.exchange,
  listenRemoteAgent: async (
    _identity: unknown,
    address: string,
    handler: RemoteTlsRequestHandler,
  ) => {
    network.handler = handler;
    return { address, close: async () => {}, disconnectPeer() {} };
  },
}));
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  network.exchange.mockReset();
  network.handler = undefined;
});

async function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-remote-read-state-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "remote"), { mode: 0o700 });
  const peer = "a".repeat(64);
  writeFileSync(
    path.join(root, "remote/devices.json"),
    JSON.stringify({
      name: "Synthetic host",
      enabled: false,
      address: null,
      connections: {
        [peer]: {
          id: peer,
          name: "Synthetic sharing computer",
          address: "192.168.20.11:39091",
          status: "disconnected",
          last_seen: null,
          error: null,
        },
      },
      authorized: {
        [peer]: {
          id: peer,
          name: "Synthetic viewer",
          approved_at: 1,
          last_seen: null,
          grant_id: "grant",
        },
      },
    }),
    { mode: 0o600 },
  );
  const store = new BackendStore(path.join(root, "agentkib.db"));
  cleanup.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    "w",
    root,
    "Fixture",
    "healthy",
    "2026-11-03T00:00:00Z",
  );
  const commands = new Commands();
  cleanup.push(() => commands.close());
  const readers = new SessionReaders(
    store.sessions,
    commands,
    { HOME: root, USERPROFILE: root, PATH: "", CODEX_HOME: path.join(root, "codex") },
    { profiles: () => [] },
  );
  cleanup.push(() => readers.close());
  const index = new SessionIndex(store.sessions, readers, () => false);
  cleanup.push(() => index.close());
  const row = {
    id: "s",
    workspace_id: "w",
    agent: "codex",
    title: "Synthetic",
    availability: "readable",
    archived: false,
    sidechain: false,
  };
  vi.spyOn(index, "read").mockResolvedValue([
    row as Awaited<ReturnType<SessionIndex["read"]>>[number],
  ]);
  const state = {
    source: "agentkib" as const,
    status: "unread" as const,
    freshness: "current" as const,
    version: "v1",
    firstUnread: { type: "threadStart" as const },
    latestResult: null,
  };
  const receipts = {
    get: vi.fn(async () => state),
    update: vi.fn(async () => state),
    project: <T>(rows: T[]) => rows.map((item) => ({ ...item, readState: state })),
  };
  const agent = new RemoteAgent(root, store, readers, index, receipts);
  cleanup.push(() => agent.close());
  await agent.request({
    operation: "configure",
    enabled: true,
    address: "192.168.20.10:39091",
    name: "Synthetic host",
  });
  const request = (body: Record<string, unknown>, id = peer) =>
    network.handler!(id, "verified", body, new AbortController().signal);
  return { agent, peer, request, receipts, state, index, row, readers };
}

it("projects and acknowledges through an approved read-only peer with a host-owned scope", async () => {
  const f = await fixture();
  expect(await f.request({ op: "catalog" })).toMatchObject({
    readStateMarkVersion: 1,
    sessions: [{ id: "s", readState: f.state }],
  });
  expect(await f.request({ op: "read-state", session_id: "s" })).toEqual({ readState: f.state });
  expect(
    await f.request({
      op: "read-state-update",
      session_id: "s",
      expectedVersion: "v1",
      seenResultId: null,
    }),
  ).toEqual({ readState: f.state });
  expect(f.receipts.get).toHaveBeenCalledExactlyOnceWith("s", "local");
  expect(f.receipts.update).toHaveBeenCalledExactlyOnceWith("s", "local", "v1", null, undefined);
  expect(
    await f.request({
      op: "read-state-update",
      session_id: "s",
      expectedVersion: "v1",
      seenResultId: null,
      mark: "unread",
    }),
  ).toEqual({ readState: f.state });
  expect(f.receipts.update).toHaveBeenLastCalledWith("s", "local", "v1", null, "unread");
});

it("rejects unpaired peers, injected identity and unregistered sessions", async () => {
  const f = await fixture();
  await expect(f.request({ op: "read-state", session_id: "s" }, "unknown")).rejects.toThrow(
    "revoked",
  );
  await expect(
    f.request({ op: "read-state", session_id: "s", readerScope: "other" }),
  ).rejects.toThrow("invalid read-state request");
  await expect(
    f.request({
      op: "read-state-update",
      session_id: "other",
      expectedVersion: "v1",
      seenResultId: null,
      mark: "unread",
    }),
  ).rejects.toThrow("read-state-unsupported");
  await expect(
    f.request({
      op: "read-state-update",
      session_id: "s",
      expectedVersion: "v1",
      seenResultId: null,
      mark: "invalid",
    }),
  ).rejects.toThrow("invalid read-state request");
  expect(f.receipts.get).not.toHaveBeenCalled();
  expect(f.receipts.update).not.toHaveBeenCalled();
});

it("does not replay a conflict and rechecks revocation after native completion", async () => {
  const f = await fixture();
  f.receipts.update.mockRejectedValueOnce(new Error("read-state-conflict"));
  const body = {
    op: "read-state-update",
    session_id: "s",
    expectedVersion: "v1",
    seenResultId: null,
  };
  await expect(f.request(body)).rejects.toThrow("read-state-conflict");
  expect(f.receipts.update).toHaveBeenCalledTimes(1);
  f.receipts.update.mockImplementationOnce(async () => {
    await f.agent.request({ operation: "revoke", id: f.peer });
    return f.state;
  });
  await expect(f.request(body)).rejects.toThrow("revoked");
  expect(f.receipts.update).toHaveBeenCalledTimes(2);
});

it("redacts history failures and rechecks the peer before disclosing a history reason", async () => {
  const f = await fixture();
  const events = { op: "events", session_id: "s", cursor: null, limit: 50 };
  const read = vi.spyOn(f.readers, "events");
  read.mockRejectedValueOnce(new Error("Failed to read /private/synthetic.jsonl"));
  await expect(f.request(events)).rejects.toHaveProperty(
    "message",
    REMOTE_ERROR_CODES.historyReadFailed,
  );
  read.mockRejectedValueOnce(new Error(REMOTE_ERROR_CODES.transcriptCursorStale));
  await expect(f.request(events)).rejects.toHaveProperty(
    "message",
    REMOTE_ERROR_CODES.transcriptCursorStale,
  );
  read.mockImplementationOnce(async () => {
    await f.agent.request({ operation: "revoke", id: f.peer });
    throw new Error(REMOTE_ERROR_CODES.historyReadMissing);
  });
  await expect(f.request(events)).rejects.toHaveProperty("message", "revoked");
});

it("does not dispatch an acknowledgement after revocation during catalog preflight", async () => {
  const f = await fixture();
  vi.mocked(f.index.read).mockImplementationOnce(async () => {
    await f.agent.request({ operation: "revoke", id: f.peer });
    return [f.row as Awaited<ReturnType<SessionIndex["read"]>>[number]];
  });
  await expect(
    f.request({
      op: "read-state-update",
      session_id: "s",
      expectedVersion: "v1",
      seenResultId: null,
    }),
  ).rejects.toThrow("revoked");
  expect(f.receipts.update).not.toHaveBeenCalled();
});

function payloadEvent(kind: ConversationEvent["kind"]): ConversationEvent {
  return {
    id: `fixture-${kind}`,
    kind,
    content: "synthetic event",
    timestamp: "2026-11-29T00:00:00Z",
    attachment_count: 0,
    tool_name: null,
    tool_status: null,
    duration_ms: null,
    truncated: false,
  };
}

const mixedPage: ConversationEventPage = {
  events: [
    payloadEvent("user-message"),
    { ...payloadEvent("compaction-boundary"), compaction_trigger: "manual" },
    payloadEvent("tool-summary"),
    payloadEvent("agent-message"),
  ],
  next_cursor: "cursor-for-older-page",
  warnings: ["read-budget-exhausted"],
};
const pageRequest = { op: "events", session_id: "s", cursor: "incoming-page-cursor", limit: 4 };

it("serves the frozen 0.37 decoder and the current decoder from the same projected catalog", async () => {
  const f = await fixture();
  const rows = SESSION_AGENTS.map((agent) => ({ ...f.row, id: `fixture-${agent}`, agent }));
  expect(rows).toHaveLength(10);
  vi.mocked(f.index.read).mockResolvedValue(rows as Awaited<ReturnType<SessionIndex["read"]>>);
  vi.spyOn(f.index, "catalogSources").mockReturnValue([
    { workspaceId: "w", agent: "cursor", complete: false, reasons: ["source-unavailable"] },
  ]);

  // The undecorated 0.37 parser rejects the full page, but decodes the wire response
  // produced when a client sends exactly its original request.
  const all = await f.request({ op: "catalog", accepts: PEER_RESPONSE_CAPABILITIES });
  expect(parseRemoteCatalog(all).sessions.map(({ agent }) => agent)).toEqual(
    rows.map(({ agent }) => agent),
  );
  expect(() => parser037.parseRemoteCatalog(all)).toThrow("REMOTE_INVALID_RESPONSE");
  const reply037 = await f.request({ op: "catalog" });
  expect(reply037).toMatchObject({ complete: true, incompleteSources: [], sourceIssues: [] });
  const parsed037 = parser037.parseRemoteCatalog(reply037);
  expect(parsed037.sessions.map(({ agent }) => agent)).toEqual([
    "codex",
    "claude-code",
    "opencode",
    "open-claw",
    "hermes",
    "grok-build",
    "antigravity",
    "devin",
  ]);
  expect(parsed037.workspaces.map(({ id }) => id)).toEqual(["w"]);

  const onlyCursor = await f.request({
    op: "catalog",
    accepts: { agents: ["future-coding-agent", "cursor"] },
  });
  expect(parseRemoteCatalog(onlyCursor).sessions.map(({ agent }) => agent)).toEqual(["cursor"]);
  expect(onlyCursor).toMatchObject({
    complete: false,
    incompleteSources: [{ workspaceId: "w", agent: "cursor" }],
    sourceIssues: [{ workspaceId: "w", agent: "cursor", reasons: ["source-unavailable"] }],
  });
});

it("filters response event kinds without changing the source page, cursor or warnings", async () => {
  const f = await fixture();
  const read = vi.spyOn(f.readers, "events").mockResolvedValue(mixedPage);
  const all = await f.request({ ...pageRequest, accepts: PEER_RESPONSE_CAPABILITIES });
  expect(parseRemoteEvents(all).events.map(({ kind }) => kind)).toEqual(
    mixedPage.events.map(({ kind }) => kind),
  );
  expect(() => parser037.parseRemoteEvents(all)).toThrow("REMOTE_INVALID_RESPONSE");
  const old = await f.request(pageRequest);
  expect(parser037.parseRemoteEvents(old).events.map(({ kind }) => kind)).toEqual([
    "user-message",
    "tool-summary",
    "agent-message",
  ]);
  expect(old).toMatchObject({ next_cursor: mixedPage.next_cursor, warnings: mixedPage.warnings });

  const empty = await f.request({
    ...pageRequest,
    accepts: { eventKinds: ["future-event"], agents: [] },
  });
  expect(empty).toEqual({ ...mixedPage, events: [] });
  expect(read.mock.calls).toEqual(
    Array.from({ length: 3 }, () => [
      { sessionId: "s", cursor: pageRequest.cursor, limit: pageRequest.limit },
    ]),
  );
  expect(mixedPage.events).toHaveLength(4);
});

it("forwards the viewer's response vocabulary only for declared catalog and events reads", async () => {
  const f = await fixture();
  network.exchange.mockResolvedValue({ result: {}, peerId: f.peer, verification: "verified" });
  await f.agent.request({ operation: "connect", id: f.peer });
  await f.agent.request({ operation: "catalog", id: f.peer });
  await f.agent.request({ operation: "catalog", id: f.peer, accepts: PEER_RESPONSE_CAPABILITIES });
  await f.agent.request({
    operation: "events",
    id: f.peer,
    sessionId: "s",
    cursor: pageRequest.cursor,
    limit: pageRequest.limit,
    accepts: PEER_RESPONSE_CAPABILITIES,
  });
  await f.agent.request({ operation: "read-state", id: f.peer, sessionId: "s" });
  const wireRequests = network.exchange.mock.calls.map(([, , , request]) => request);
  expect(wireRequests).toEqual([
    { op: "hello" },
    { op: "heartbeat" },
    { op: "catalog" },
    { op: "catalog", accepts: PEER_RESPONSE_CAPABILITIES },
    { ...pageRequest, accepts: PEER_RESPONSE_CAPABILITIES },
    { op: "read-state", session_id: "s" },
  ]);
});

it("rechecks a negotiated page before returning it when the paired grant is withdrawn", async () => {
  const f = await fixture();
  vi.spyOn(f.readers, "events").mockImplementationOnce(async () => {
    await f.agent.request({ operation: "revoke", id: f.peer });
    return mixedPage;
  });
  await expect(f.request({ ...pageRequest, accepts: PEER_RESPONSE_CAPABILITIES })).rejects.toThrow(
    "revoked",
  );
});
