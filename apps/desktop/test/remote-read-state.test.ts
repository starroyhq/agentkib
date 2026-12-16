import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  PEER_RESPONSE_CAPABILITIES,
  REMOTE_ERROR_CODES,
  SESSION_COLLECTIONS,
} from "@agentkib/runtime-protocol";
import { CatalogCheckoutWork } from "../../../packages/backend/src/catalog-checkout-work";
import { Commands } from "../../../packages/backend/src/commands";
import { readCatalogCheckoutFacts } from "../../../packages/backend/src/git-checkouts";
import * as managedLedger from "../../../packages/backend/src/managed-ledger";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import { ScopeVersions } from "../../../packages/backend/src/scope-versions";
import { compactionBoundaryEvent } from "../../../packages/backend/src/session-compaction-boundary";
import type {
  ConversationEvent,
  ConversationEventPage,
} from "../../../packages/backend/src/session-events";
import { SessionIndex } from "../../../packages/backend/src/session-index";
import { SESSION_AGENTS, SessionReaders } from "../../../packages/backend/src/session-readers";
import type { NativeSession } from "../../../packages/backend/src/session-store";
import { BackendStore } from "../../../packages/backend/src/store";
import { BackendTaskError } from "../../../packages/backend/src/task-executor";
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

async function fixture({
  agent: sourceAgent = "codex",
  workspaceNames = ["First", "Second"],
  checkoutWork,
}: {
  agent?: NativeSession["agent"];
  workspaceNames?: readonly [string, string];
  checkoutWork?: Pick<CatalogCheckoutWork, "read">;
} = {}) {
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
  const scope = new ScopeVersions(() => {});
  const store = new BackendStore(path.join(root, "agentkib.db"), {
    onSessionAttributionChanged: scope.attributionChanged,
    onWorkspaceRegistryChanged: scope.registryChanged,
  });
  cleanup.push(() => store.close());
  for (const [id, name] of [
    ["w", workspaceNames[0]],
    ["next", workspaceNames[1]],
  ] as const) {
    const workspace = path.join(root, id);
    mkdirSync(workspace);
    store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      id,
      workspace,
      name,
      "healthy",
      "2026-11-03T00:00:00Z",
    );
  }
  const commands = new Commands();
  cleanup.push(() => commands.close());
  const readers = new SessionReaders(
    store.sessions,
    commands,
    {
      HOME: root,
      USERPROFILE: root,
      PATH: "",
      CLAUDE_CONFIG_DIR: path.join(root, ".claude"),
      CODEX_HOME: path.join(root, "codex"),
    },
    { profiles: () => [] },
  );
  cleanup.push(() => readers.close());
  const index = new SessionIndex(store.sessions, { list: readers.list.bind(readers) }, () => true);
  cleanup.push(() => index.close());
  const native: NativeSession = {
    native_ref: "synthetic-thread",
    agent: sourceAgent,
    title: "Synthetic",
    created_at: null,
    updated_at: null,
    message_count: null,
    git_branch: null,
    availability: "readable",
    origin: "interactive",
    archived: false,
    sidechain: false,
  };
  const indexIn = (workspaceId: string) => store.sessions.sync(workspaceId, native.agent, [native]);
  indexIn("w");
  const sessionId = store.sessions.id(native.agent, native.native_ref);
  const row = store.sessions.get(sessionId);
  if (!row) throw new Error("The fixture session was not indexed");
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
    touchCatalogObservation: vi.fn(),
    update: vi.fn(async () => state),
    project: <T>(rows: T[]) => rows.map((item) => ({ ...item, readState: state })),
  };
  let revision = 0;
  const agent = new RemoteAgent(
    root,
    store,
    readers,
    index,
    receipts,
    () => scope.stamp(),
    () => revision,
    checkoutWork,
  );
  cleanup.push(() => agent.close());
  await agent.request({
    operation: "configure",
    enabled: true,
    address: "192.168.20.10:39091",
    name: "Synthetic host",
  });
  const request = (body: Record<string, unknown>, id = peer) =>
    network.handler!(id, body, new AbortController().signal);
  const events = { op: "events", session_id: sessionId, cursor: null, limit: 50 };
  const readState = { op: "read-state", session_id: sessionId };
  const update = {
    op: "read-state-update",
    session_id: sessionId,
    expectedVersion: "v1",
    seenResultId: null,
  };
  return {
    agent,
    peer,
    request,
    receipts,
    state,
    index,
    indexIn,
    readers,
    scope,
    store,
    bumpRevision: () => {
      revision += 1;
    },
    native,
    row,
    sessionId,
    events,
    readState,
    update,
    disableIndex: () => {
      index.invalidate();
      writeFileSync(
        path.join(root, "preferences.json"),
        JSON.stringify({ session_index_enabled: false }),
      );
      scope.registryChanged();
    },
  };
}

it("projects and acknowledges through an approved read-only peer with a host-owned scope", async () => {
  const f = await fixture();
  expect(await f.request({ op: "catalog" })).toMatchObject({
    readStateMarkVersion: 1,
    sessions: [{ id: f.sessionId, readState: f.state }],
  });
  expect(await f.request(f.readState)).toEqual({ readState: f.state });
  expect(await f.request(f.update)).toEqual({ readState: f.state });
  expect(f.receipts.get).toHaveBeenCalledExactlyOnceWith(f.sessionId, "local");
  expect(f.receipts.update).toHaveBeenCalledExactlyOnceWith(
    f.sessionId,
    "local",
    "v1",
    null,
    undefined,
  );
  expect(await f.request({ ...f.update, mark: "unread" })).toEqual({ readState: f.state });
  expect(f.receipts.update).toHaveBeenLastCalledWith(f.sessionId, "local", "v1", null, "unread");
});

it("rejects unpaired peers, injected identity and unregistered sessions", async () => {
  const f = await fixture();
  await expect(f.request(f.readState, "unknown")).rejects.toThrow("revoked");
  await expect(f.request({ ...f.readState, readerScope: "other" })).rejects.toThrow(
    "invalid read-state request",
  );
  await expect(f.request({ ...f.update, session_id: "other", mark: "unread" })).rejects.toThrow(
    "read-state-unsupported",
  );
  await expect(f.request({ ...f.update, mark: "invalid" })).rejects.toThrow(
    "invalid read-state request",
  );
  expect(f.receipts.get).not.toHaveBeenCalled();
  expect(f.receipts.update).not.toHaveBeenCalled();
});

it("does not replay a conflict and rechecks revocation after native completion", async () => {
  const f = await fixture();
  f.receipts.update.mockRejectedValueOnce(new Error("read-state-conflict"));
  await expect(f.request(f.update)).rejects.toThrow("read-state-conflict");
  expect(f.receipts.update).toHaveBeenCalledTimes(1);
  f.receipts.update.mockImplementationOnce(async () => {
    await f.agent.request({ operation: "revoke", id: f.peer });
    return f.state;
  });
  await expect(f.request(f.update)).rejects.toThrow("revoked");
  expect(f.receipts.update).toHaveBeenCalledTimes(2);
});

it("redacts history failures and rechecks the peer before disclosing a history reason", async () => {
  const f = await fixture();
  const read = vi.spyOn(f.readers, "events");
  read.mockRejectedValueOnce(new Error("Failed to read /private/synthetic.jsonl"));
  await expect(f.request(f.events)).rejects.toHaveProperty(
    "message",
    REMOTE_ERROR_CODES.historyReadFailed,
  );
  read.mockRejectedValueOnce(new Error(REMOTE_ERROR_CODES.transcriptCursorStale));
  await expect(f.request(f.events)).rejects.toHaveProperty(
    "message",
    REMOTE_ERROR_CODES.transcriptCursorStale,
  );
  read.mockImplementationOnce(async () => {
    await f.agent.request({ operation: "revoke", id: f.peer });
    throw new Error(REMOTE_ERROR_CODES.historyReadMissing);
  });
  await expect(f.request(f.events)).rejects.toHaveProperty("message", "revoked");
});

it("does not dispatch an acknowledgement after revocation during session preflight", async () => {
  const f = await fixture();
  const scope = f.store.sessions.registeredCatalogScope.bind(f.store.sessions);
  let revocation: Promise<unknown> | undefined;
  vi.spyOn(f.store.sessions, "registeredCatalogScope").mockImplementationOnce((sessionId) => {
    const session = scope(sessionId);
    revocation = f.agent.request({ operation: "revoke", id: f.peer });
    return session;
  });
  await expect(f.request(f.update)).rejects.toThrow("revoked");
  await revocation;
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
function pageRequest(sessionId: string) {
  return { op: "events", session_id: sessionId, cursor: "incoming-page-cursor", limit: 4 };
}

// These cases mirror the catalog and history shapes observed over a paired v0.37.0 desktop link.
it.each([
  { agent: "cursor", workspace: "CursorProject", title: "Peer Cursor" },
  { agent: "deepseek-harness", workspace: "DshProject", title: "Peer DSH" },
] as const)("keeps two Claude sessions when the catalog also has $agent", async (third) => {
  const f = await fixture({
    agent: "claude-code",
    workspaceNames: ["ClaudeProject", third.workspace],
  });
  const claude = [
    { ...f.native, native_ref: "compacted", title: "Peer Claude compacted" },
    { ...f.native, native_ref: "ordinary", title: "Peer Claude ordinary" },
  ];
  const extra = {
    ...f.native,
    native_ref: "extra",
    agent: third.agent,
    title: third.title,
  };
  f.store.sessions.sync("w", "claude-code", claude);
  f.store.sessions.sync("next", third.agent, [extra]);
  const expected = (
    { agent, native_ref, title, availability }: NativeSession,
    workspaceId: string,
  ) => ({
    id: f.store.sessions.id(agent, native_ref),
    agent,
    title,
    availability,
    workspace_id: workspaceId,
  });
  const expectedClaude = claude.map((session) => expected(session, "w"));

  const raw = await f.request({ op: "catalog", accepts: PEER_RESPONSE_CAPABILITIES });
  expect(() => parser037.parseRemoteCatalog(raw)).toThrow("REMOTE_INVALID_RESPONSE");
  const parsed = parseRemoteCatalog(raw);
  expect(parsed.workspaces.map(({ name }) => name).sort()).toEqual(
    ["ClaudeProject", third.workspace].sort(),
  );
  expect(parsed.sessions).toHaveLength(3);
  for (const session of [...expectedClaude, expected(extra, "next")]) {
    expect(parsed.sessions).toContainEqual(expect.objectContaining(session));
  }

  const oldReply = await f.request({ op: "catalog" });
  const old = parser037.parseRemoteCatalog(oldReply);
  expect(old.sessions).toHaveLength(2);
  for (const session of expectedClaude) {
    expect(old.sessions).toContainEqual(expect.objectContaining(session));
  }
});

it("keeps both complete Claude turns around a manual compaction on the first history page", async () => {
  const f = await fixture({ agent: "claude-code" });
  const firstTurn = [
    {
      ...payloadEvent("user-message"),
      id: "before-user",
      turn_id: "first",
      content: "Before compaction",
    },
    {
      ...payloadEvent("agent-message"),
      id: "before-agent",
      turn_id: "first",
      content: "First reply",
    },
  ];
  const boundary = compactionBoundaryEvent(
    "claude-compaction:fixture",
    "2026-11-29T00:00:01Z",
    "manual",
  );
  const secondTurn = [
    {
      ...payloadEvent("user-message"),
      id: "after-user",
      turn_id: "second",
      content: "After compaction",
    },
    {
      ...payloadEvent("agent-message"),
      id: "after-agent",
      turn_id: "second",
      content: "Second reply",
    },
  ];
  const events = [...firstTurn, boundary, ...secondTurn];
  vi.spyOn(f.readers, "events").mockResolvedValue({ events, next_cursor: null, warnings: [] });
  const messageOf = ({
    id,
    kind,
    content,
    turn_id,
  }: {
    id: string;
    kind: string;
    content?: string | null;
    turn_id?: string | null;
  }) => ({ id, kind, content: content ?? undefined, turn_id: turn_id ?? undefined });

  const raw = await f.request({ ...f.events, accepts: PEER_RESPONSE_CAPABILITIES });
  expect(raw).toMatchObject({ next_cursor: null, warnings: [] });
  expect(() => parser037.parseRemoteEvents(raw)).toThrow("REMOTE_INVALID_RESPONSE");
  const parsed = parseRemoteEvents(raw);
  expect(parsed).toMatchObject({ next_cursor: undefined, warnings: [] });
  expect(parsed.events.map(messageOf)).toEqual(events.map(messageOf));
  expect(parsed.events[2]).toMatchObject({ compaction_trigger: "manual" });

  const oldReply = await f.request(f.events);
  expect(oldReply).toMatchObject({ next_cursor: null, warnings: [] });
  const old = parser037.parseRemoteEvents(oldReply);
  expect(old).toMatchObject({ next_cursor: undefined, warnings: [] });
  expect(old.events.map(messageOf)).toEqual([...firstTurn, ...secondTurn].map(messageOf));
});

it("serves the frozen 0.37 decoder and the current decoder from the same projected catalog", async () => {
  const f = await fixture();
  const rows = SESSION_AGENTS.map((agent) => ({ ...f.row, id: `fixture-${agent}`, agent }));
  expect(rows).toHaveLength(10);
  vi.spyOn(f.index, "read").mockImplementation(async (workspaceId) =>
    workspaceId === "w" ? rows : [],
  );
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
  expect(parsed037.workspaces.map(({ id }) => id).sort()).toEqual(["next", "w"]);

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

it("skips index reads and Git checkout work for a matching catalog version", async () => {
  vi.spyOn(performance, "now").mockReturnValue(1_000);
  const readCheckouts = vi.fn<CatalogCheckoutWork["read"]>().mockResolvedValue({
    workspaces: new Map(),
    sessions: [],
  });
  const f = await fixture({ checkoutWork: { read: readCheckouts } });
  const readIndex = vi.spyOn(f.index, "read");
  const catalog = { op: "catalog" };
  const first = (await f.request({ ...catalog, ifCatalogVersion: null })) as {
    catalogVersion: string;
  };
  expect(first).toHaveProperty("catalogVersion", expect.stringMatching(/^[a-f0-9]{64}$/));
  expect(readIndex).toHaveBeenCalledTimes(2);
  expect(readCheckouts).toHaveBeenCalledOnce();
  readIndex.mockClear();
  readCheckouts.mockClear();

  await expect(f.request({ ...catalog, ifCatalogVersion: first.catalogVersion })).resolves.toEqual({
    notModified: true,
    catalogVersion: first.catalogVersion,
  });
  expect(readIndex).not.toHaveBeenCalled();
  expect(readCheckouts).not.toHaveBeenCalled();

  const { catalogVersion: _version, ...unversioned } = first;
  const legacyReply = await f.request({ op: "catalog" });
  expect(legacyReply).toEqual(unversioned);
  expect(parser037.parseRemoteCatalog(legacyReply).sessions).toMatchObject([{ id: f.sessionId }]);
  expect(readIndex).toHaveBeenCalledTimes(2);
  expect(readCheckouts).toHaveBeenCalledOnce();
});

it("keeps the catalog version across normal polling and refreshes changed Git facts", async () => {
  let elapsed = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const readCheckouts = vi.fn<CatalogCheckoutWork["read"]>(async (input) =>
    readCatalogCheckoutFacts(input),
  );
  const f = await fixture({ checkoutWork: { read: readCheckouts } });
  const readIndex = vi.spyOn(f.index, "read");
  const workspace = f.store.workspaces.registrations().find(({ id }) => id === "w")!;
  mkdirSync(path.join(workspace.path, ".git"));
  const head = path.join(workspace.path, ".git", "HEAD");
  writeFileSync(head, "ref: refs/heads/main\n");

  const first = (await f.request({ op: "catalog", ifCatalogVersion: null })) as {
    catalogVersion: string;
  };
  expect(first).toHaveProperty("catalogVersion", expect.stringMatching(/^[a-f0-9]{64}$/));
  expect(parseRemoteCatalog(first).workspaces.find(({ id }) => id === "w")?.checkout?.branch).toBe(
    "main",
  );
  const poll = { op: "catalog", ifCatalogVersion: first.catalogVersion };
  expect(f.receipts.touchCatalogObservation).toHaveBeenCalledWith(
    f.peer,
    expect.arrayContaining([expect.objectContaining({ id: f.sessionId })]),
  );
  f.receipts.touchCatalogObservation.mockClear();
  readIndex.mockClear();
  readCheckouts.mockClear();
  elapsed += 31_000;

  await expect(f.request(poll)).resolves.toEqual({
    notModified: true,
    catalogVersion: first.catalogVersion,
  });
  expect(readIndex).not.toHaveBeenCalled();
  expect(readCheckouts).toHaveBeenCalledOnce();
  expect(f.receipts.touchCatalogObservation).toHaveBeenCalledExactlyOnceWith(f.peer);

  readCheckouts.mockClear();
  writeFileSync(head, "ref: refs/heads/topic\n");
  elapsed += 31_000;
  const updated = await f.request(poll);
  expect(updated).not.toHaveProperty("notModified");
  expect(updated).not.toHaveProperty("catalogVersion", first.catalogVersion);
  expect(updated).toMatchObject({ catalogVersion: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(
    parseRemoteCatalog(updated).workspaces.find(({ id }) => id === "w")?.checkout?.branch,
  ).toBe("topic");
  expect(readIndex).toHaveBeenCalledTimes(2);
});

it.each(["incomplete", "unavailable"] as const)(
  "does not issue a version for a catalog with %s managed ownership",
  async (failure) => {
    const f = await fixture();
    const readOwnership = vi.spyOn(managedLedger, "readManagedCatalogSnapshot");
    if (failure === "incomplete") {
      readOwnership.mockReturnValueOnce({ records: [], complete: false });
    } else {
      readOwnership.mockImplementationOnce(() => {
        throw new Error("Synthetic ownership read failure");
      });
    }
    const request = { op: "catalog", ifCatalogVersion: null };
    const degraded = await f.request(request);
    expect(degraded).not.toHaveProperty("catalogVersion");
    expect(parseRemoteCatalog(degraded).sessions.map(({ id }) => id)).toEqual([f.sessionId]);

    const recovered = await f.request(request);
    expect(recovered).toHaveProperty("catalogVersion", expect.stringMatching(/^[a-f0-9]{64}$/));
    expect(readOwnership).toHaveBeenCalledTimes(2);
  },
);

it("returns a directory without a version when Git facts cannot be rechecked", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
  const readCheckouts = vi.fn<CatalogCheckoutWork["read"]>().mockResolvedValueOnce({
    workspaces: new Map(),
    sessions: [],
  });
  readCheckouts.mockRejectedValue(new BackendTaskError("worker-failed"));
  const f = await fixture({ checkoutWork: { read: readCheckouts } });
  const first = (await f.request({ op: "catalog", ifCatalogVersion: null })) as {
    catalogVersion: string;
  };
  expect(first.catalogVersion).toMatch(/^[a-f0-9]{64}$/);
  clock.mockReturnValue(32_000);

  const reply = await f.request({ op: "catalog", ifCatalogVersion: first.catalogVersion });
  expect(reply).not.toHaveProperty("notModified");
  expect(reply).not.toHaveProperty("catalogVersion");
  expect(parseRemoteCatalog(reply).sessions).toMatchObject([{ id: f.sessionId }]);
});

it.each(["revision", "registry", "attribution"] as const)(
  "assembles the directory again after the %s changes",
  async (changed) => {
    vi.spyOn(performance, "now").mockReturnValue(1_000);
    const readCheckouts = vi.fn<CatalogCheckoutWork["read"]>().mockResolvedValue({
      workspaces: new Map(),
      sessions: [],
    });
    const f = await fixture({ checkoutWork: { read: readCheckouts } });
    const readIndex = vi.spyOn(f.index, "read");
    const catalog = { op: "catalog" };
    const first = (await f.request({ ...catalog, ifCatalogVersion: null })) as {
      catalogVersion: string;
    };

    if (changed === "revision") f.bumpRevision();
    if (changed === "registry") f.scope.registryChanged();
    if (changed === "attribution") f.indexIn("next");
    const second = await f.request({ ...catalog, ifCatalogVersion: first.catalogVersion });
    expect(second).toMatchObject({
      catalogVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
      sessions: [{ id: f.sessionId, workspace_id: changed === "attribution" ? "next" : "w" }],
    });
    expect(second).not.toHaveProperty("notModified");
    expect(second).not.toHaveProperty("catalogVersion", first.catalogVersion);
    expect(readIndex).toHaveBeenCalledTimes(4);
    expect(readCheckouts).toHaveBeenCalledTimes(2);
  },
);

it("keeps the paired connection online when a directory exceeds its frame limit", async () => {
  const f = await fixture();
  network.exchange.mockImplementation(async (_identity, _address, _peer, body) => {
    if (body.op === "catalog") throw new Error("REMOTE_CATALOG_TOO_LARGE");
    return { result: {}, peerId: f.peer };
  });
  await f.agent.request({ operation: "connect", id: f.peer });

  await expect(f.agent.request({ operation: "catalog", id: f.peer })).rejects.toThrow(
    "REMOTE_CATALOG_TOO_LARGE",
  );
  expect(await f.agent.request({ operation: "status" })).toMatchObject({
    connections: [{ id: f.peer, status: "online", error: null }],
  });
});

it("assembles a synthetic catalog of 59 workspaces through the bundled checkout worker", async () => {
  const worker = new CatalogCheckoutWork(path.resolve("dist-electron/backend-handoff-read.cjs"));
  const readCheckouts = vi.spyOn(worker, "read");
  cleanup.push(() => worker.close());
  const f = await fixture({ agent: "claude-code", checkoutWork: worker });
  const root = path.dirname(f.store.workspaces.registrations()[0]!.path);
  for (let index = 0; index < 57; index += 1) {
    const id = `synthetic-workspace-${index}`;
    const directory = path.join(root, id);
    mkdirSync(directory);
    f.store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,'healthy',0)",
      id,
      directory,
      id,
    );
  }
  for (const { id, path: directory } of f.store.workspaces.registrations()) {
    mkdirSync(path.join(directory, ".git"));
    writeFileSync(path.join(directory, ".git", "HEAD"), "ref: refs/heads/synthetic\n");
    f.store.sessions.sync(
      id,
      f.native.agent,
      Array.from({ length: 10 }, (_, index) => ({
        ...f.native,
        native_ref: `${id}-thread-${index}`,
        cwd: directory,
      })),
    );
  }

  const started = performance.now();
  const reply = await f.request({ op: "catalog", ifCatalogVersion: null });
  const duration = performance.now() - started;
  const parsed = parseRemoteCatalog(reply);
  expect(parsed.workspaces).toHaveLength(59);
  expect(parsed.sessions).toHaveLength(590);
  expect(parsed.workspaces.every(({ checkout }) => checkout?.kind === "primary")).toBe(true);
  expect(readCheckouts).toHaveBeenCalledOnce();
  expect(readCheckouts.mock.calls[0]?.[0].workspaces).toHaveLength(59);
  if (process.env.AGENTKIB_MEASURE_PEER_CATALOG === "1")
    console.info(`59 workspaces, 590 sessions: ${duration.toFixed(1)} ms`);
});

it("filters response event kinds without changing the source page, cursor or warnings", async () => {
  const f = await fixture();
  const request = pageRequest(f.sessionId);
  const read = vi.spyOn(f.readers, "events").mockResolvedValue(mixedPage);
  const all = await f.request({ ...request, accepts: PEER_RESPONSE_CAPABILITIES });
  expect(parseRemoteEvents(all).events.map(({ kind }) => kind)).toEqual(
    mixedPage.events.map(({ kind }) => kind),
  );
  expect(() => parser037.parseRemoteEvents(all)).toThrow("REMOTE_INVALID_RESPONSE");
  const old = await f.request(request);
  expect(parser037.parseRemoteEvents(old).events.map(({ kind }) => kind)).toEqual([
    "user-message",
    "tool-summary",
    "agent-message",
  ]);
  expect(old).toMatchObject({ next_cursor: mixedPage.next_cursor, warnings: mixedPage.warnings });

  const empty = await f.request({
    ...request,
    accepts: { eventKinds: ["future-event"], agents: [] },
  });
  expect(empty).toEqual({ ...mixedPage, events: [] });
  expect(read.mock.calls).toEqual(
    Array.from({ length: 3 }, () => [
      { sessionId: f.sessionId, cursor: request.cursor, limit: request.limit },
    ]),
  );
  expect(mixedPage.events).toHaveLength(4);
});

it("forwards the viewer's response vocabulary only for declared catalog and events reads", async () => {
  const f = await fixture();
  const request = pageRequest(f.sessionId);
  network.exchange.mockResolvedValue({ result: {}, peerId: f.peer });
  await f.agent.request({ operation: "connect", id: f.peer });
  await f.agent.request({ operation: "catalog", id: f.peer });
  await f.agent.request({ operation: "catalog", id: f.peer, accepts: PEER_RESPONSE_CAPABILITIES });
  await f.agent.request({
    operation: "events",
    id: f.peer,
    sessionId: f.sessionId,
    cursor: request.cursor,
    limit: request.limit,
    accepts: PEER_RESPONSE_CAPABILITIES,
  });
  await f.agent.request({ operation: "read-state", id: f.peer, sessionId: f.sessionId });
  const wireRequests = network.exchange.mock.calls.map(([, , , request]) => request);
  expect(wireRequests).toEqual([
    { op: "hello" },
    { op: "heartbeat" },
    { op: "catalog" },
    { op: "catalog", accepts: PEER_RESPONSE_CAPABILITIES },
    { ...request, accepts: PEER_RESPONSE_CAPABILITIES },
    f.readState,
  ]);
});

it("rechecks a negotiated page before returning it when the paired grant is withdrawn", async () => {
  const f = await fixture();
  vi.spyOn(f.readers, "events").mockImplementationOnce(async () => {
    await f.agent.request({ operation: "revoke", id: f.peer });
    return mixedPage;
  });
  await expect(
    f.request({ ...pageRequest(f.sessionId), accepts: PEER_RESPONSE_CAPABILITIES }),
  ).rejects.toThrow("revoked");
});

const page: ConversationEventPage = { events: [], next_cursor: "synthetic-cursor", warnings: [] };

it("projects checkout paths and session links against the visible peer directory", async () => {
  const f = await fixture({ agent: "claude-code" });
  const workspace = f.store.workspaces.registrations().find(({ id }) => id === "w")!;
  const visible = f.store.workspaces.registrations().find(({ id }) => id === "next")!;
  const privateRoot = path.join(path.dirname(workspace.path), "unregistered");
  const checkout = path.join(privateRoot, ".git", "worktrees", "fixture");
  mkdirSync(checkout, { recursive: true });
  writeFileSync(path.join(workspace.path, ".git"), `gitdir: ${checkout}\n`);
  writeFileSync(path.join(checkout, "commondir"), "../..\n");
  writeFileSync(path.join(checkout, "HEAD"), "ref: refs/heads/fixture\n");
  mkdirSync(path.join(visible.path, ".git"));
  writeFileSync(path.join(visible.path, ".git", "HEAD"), "ref: refs/heads/main\n");

  f.store.sessions.sync("next", f.native.agent, [
    { ...f.native, native_ref: "visible-parent", cwd: visible.path },
  ]);
  f.store.sessions.sync("w", f.native.agent, [
    {
      ...f.native,
      cwd: workspace.path,
      forked_from_session_id: "visible-parent",
      spawned_by_session_id: "absent-parent",
    },
  ]);
  const reply = await f.request({ op: "catalog" });
  const catalog = parseRemoteCatalog(reply);
  expect(catalog.workspaces).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "w",
        checkout: expect.objectContaining({ kind: "worktree", primary_path: null }),
      }),
      expect.objectContaining({
        id: "next",
        checkout: expect.objectContaining({ kind: "primary", primary_path: visible.path }),
      }),
    ]),
  );
  expect(reply).toMatchObject({
    sessions: expect.arrayContaining([
      expect.objectContaining({
        id: f.sessionId,
        workspace_id: "w",
        spawned_by_session_id: null,
        forked_from_session_id: f.store.sessions.id(f.native.agent, "visible-parent"),
      }),
    ]),
  });
  expect(
    catalog.sessions.find(({ id }) => id === f.sessionId)?.spawned_by_session_id,
  ).toBeUndefined();
});

it("serves a bounded peer catalog and still reads older sessions directly", async () => {
  const f = await fixture();
  f.store.sql.run(
    `WITH RECURSIVE fixture_rows(n) AS (
       SELECT 1 UNION ALL SELECT n+1 FROM fixture_rows WHERE n<20000
     )
     INSERT INTO conversation_sessions(id,workspace_id,agent,availability,updated_at,last_indexed_at)
     SELECT 'fixture-' || n,'w','claude-code','readable','2026-11-03T00:00:00Z','2026-11-03T00:00:00Z'
     FROM fixture_rows`,
  );
  const catalog = parseRemoteCatalog(await f.request({ op: "catalog" }));
  expect(catalog.sessions).toHaveLength(128);
  expect(catalog.sessions.some(({ id }) => id === f.sessionId)).toBe(false);

  const indexRead = vi.spyOn(f.index, "read");
  const list = vi.spyOn(f.store.sessions, "list");
  const read = vi.spyOn(f.readers, "events").mockResolvedValue(page);
  await expect(f.request(f.events)).resolves.toEqual(page);
  await expect(f.request(f.readState)).resolves.toEqual({ readState: f.state });
  await expect(f.request(f.update)).resolves.toEqual({ readState: f.state });
  expect(read).toHaveBeenCalledOnce();
  expect(f.receipts.get).toHaveBeenCalledOnce();
  expect(f.receipts.update).toHaveBeenCalledOnce();
  expect(indexRead).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
});

it("keeps a session readable after it moves between registered workspaces", async () => {
  const f = await fixture();
  const epoch = f.index.generation();
  const stamp = f.scope.stamp();
  vi.spyOn(f.readers, "events").mockResolvedValue(page);
  expect(await f.request({ op: "catalog" })).toMatchObject({
    sessions: [{ id: f.sessionId, workspace_id: "w" }],
  });
  expect(await f.request(f.events)).toEqual(page);

  f.indexIn("next");
  expect(f.index.generation()).toBe(epoch);
  expect(f.scope.stamp()).toMatchObject({ attribution: stamp.attribution + 1 });
  expect(await f.request({ op: "catalog" })).toMatchObject({
    sessions: [{ id: f.sessionId, workspace_id: "next" }],
  });
  expect(await f.request(f.events)).toEqual(page);
  expect(await f.request(f.readState)).toEqual({ readState: f.state });
});

it.each(["projectless", "unregistered"] as const)(
  "stops sharing a previously readable %s session",
  async (outside) => {
    const f = await fixture();
    const epoch = f.index.generation();
    const read = vi.spyOn(f.readers, "events").mockResolvedValue(page);
    expect(await f.request(f.events)).toEqual(page);
    if (outside === "projectless") {
      f.indexIn(SESSION_COLLECTIONS.projectless);
      expect(f.store.sessions.get(f.sessionId)?.workspace_id).toBe(SESSION_COLLECTIONS.projectless);
    } else {
      f.store.workspaces.excludeWorkspace("w");
      expect(f.store.sessions.get(f.sessionId)).toBeNull();
    }
    expect(f.index.generation()).toBe(epoch);
    expect(await f.request({ op: "catalog" })).toMatchObject({ sessions: [] });
    await expect(f.request(f.events)).rejects.toThrow(REMOTE_ERROR_CODES.historyReadFailed);
    await expect(f.request(f.readState)).rejects.toThrow(
      REMOTE_ERROR_CODES.readStateUnsupportedDetail,
    );
    await expect(f.request(f.update)).rejects.toThrow(
      REMOTE_ERROR_CODES.readStateUnsupportedDetail,
    );
    expect(read).toHaveBeenCalledTimes(1);
    expect(f.receipts.get).not.toHaveBeenCalled();
    expect(f.receipts.update).not.toHaveBeenCalled();
  },
);

it.each(["clear", "disable", "revoke"] as const)(
  "keeps rejecting an in-flight history read when sharing is invalidated by %s",
  async (action) => {
    const f = await fixture();
    vi.spyOn(f.readers, "events").mockImplementationOnce(async () => {
      if (action === "clear") {
        f.index.clear({ workspaceId: "w" });
        f.scope.registryChanged();
      } else if (action === "disable") {
        f.disableIndex();
      } else {
        await f.agent.request({ operation: "revoke", id: f.peer });
      }
      return page;
    });
    await expect(f.request(f.events)).rejects.toThrow(
      action === "revoke" ? "revoked" : "index-disabled",
    );
    await expect(f.request(f.events)).rejects.toThrow(
      action === "clear"
        ? REMOTE_ERROR_CODES.historyReadFailed
        : action === "disable"
          ? "index-disabled"
          : "revoked",
    );
  },
);

it.each(["attribution", "registry"] as const)(
  "discards an in-flight history page if the %s version changed",
  async (version) => {
    const f = await fixture();
    const epoch = f.index.generation();
    const stamp = f.scope.stamp();
    const read = vi.spyOn(f.readers, "events").mockImplementationOnce(async () => {
      if (version === "attribution") {
        f.indexIn("next");
        f.indexIn("w");
      } else {
        f.scope.registryChanged();
      }
      return page;
    });
    await expect(f.request(f.events)).rejects.toThrow(REMOTE_ERROR_CODES.historyReadFailed);
    expect(f.index.generation()).toBe(epoch);
    expect(f.scope.stamp()).toEqual({
      ...stamp,
      [version]: stamp[version] + (version === "attribution" ? 2 : 1),
    });
    expect(f.store.sessions.get(f.sessionId)?.workspace_id).toBe("w");
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValue(page);
    expect(await f.request(f.events)).toEqual(page);
  },
);

it("uses a safe history error if scope changes before returning a provider failure", async () => {
  const f = await fixture();
  vi.spyOn(f.readers, "events").mockImplementationOnce(async () => {
    f.store.workspaces.excludeWorkspace("w");
    throw new Error(REMOTE_ERROR_CODES.historyReadMissing);
  });
  await expect(f.request(f.events)).rejects.toHaveProperty(
    "message",
    REMOTE_ERROR_CODES.historyReadFailed,
  );
});

it("discards an in-flight read-state get after a registry change", async () => {
  const f = await fixture();
  f.receipts.get.mockImplementationOnce(async () => {
    f.scope.registryChanged();
    return f.state;
  });
  await expect(f.request(f.readState)).rejects.toThrow(
    REMOTE_ERROR_CODES.readStateUnavailableDetail,
  );
  expect(await f.request(f.readState)).toEqual({ readState: f.state });
});

it("reports a changed read-state result without replaying an update that already ran", async () => {
  const f = await fixture();
  const committed = { ...f.state, version: "v2" };
  f.receipts.update.mockImplementationOnce(async () => {
    f.receipts.get.mockResolvedValue(committed);
    f.indexIn("next");
    return committed;
  });
  await expect(f.request(f.update)).rejects.toThrow(REMOTE_ERROR_CODES.readStateConflictDetail);
  expect(f.receipts.update).toHaveBeenCalledTimes(1);
  expect(await f.request(f.readState)).toEqual({ readState: committed });
});

it("rebuilds an in-flight catalog against current session attribution", async () => {
  const f = await fixture();
  const read = f.index.read.bind(f.index);
  vi.spyOn(f.index, "read").mockImplementationOnce(async (workspaceId) => {
    const oldRows = await read(workspaceId);
    expect(workspaceId).toBe("w");
    expect(oldRows.map(({ id }) => id)).toEqual([f.sessionId]);
    f.indexIn("next");
    return oldRows;
  });
  expect(await f.request({ op: "catalog" })).toMatchObject({
    sessions: [{ id: f.sessionId, workspace_id: "next" }],
  });
});

it("does not publish a catalog if attribution changes again during its rebuild", async () => {
  const f = await fixture();
  const read = f.index.read.bind(f.index);
  const readWithMove = vi.spyOn(f.index, "read").mockImplementation(async (workspaceId) => {
    const oldRows = await read(workspaceId);
    if (workspaceId === "w") {
      f.indexIn("next");
      f.indexIn("w");
    }
    return oldRows;
  });
  await expect(f.request({ op: "catalog" })).rejects.toThrow("request-failed");
  expect(readWithMove.mock.calls.filter(([workspaceId]) => workspaceId === "w")).toHaveLength(2);
});
