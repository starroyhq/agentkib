// @vitest-environment node
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { expect, it, onTestFinished, vi } from "vitest";
import { streamHistoryForLive } from "../../../packages/backend/src/session-stream-reconciliation";
import { registerSharedManagedBinding } from "../../../packages/backend/src/sessions/managed-bindings";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import { registerSharedManagedBinding } from "../../../packages/backend/src/sessions/managed-bindings";
import { parseAcpJson, stringifyAcpJson } from "../../../packages/backend/src/acp-json";
import {
  AntigravityAcp,
  type AcpEvent,
} from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import {
  AntigravitySharedProcess,
  type AntigravitySharedProcessHost,
} from "../../../packages/backend/src/agents/antigravity/shared-process";
import { acquireAntigravityAuthOwnershipLease } from "../../../packages/backend/src/agents/antigravity/shared-process-ownership";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  readSharedSlotLease,
  retireSharedSlotLease,
} from "../../../packages/backend/src/sessions/shared-slot-leases";

function fixture(promptTimeout?: number) {
  const dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-shared-process-")));
  const authBase = path.join(dataDir, "auth");
  const workspace = path.join(dataDir, "workspace");
  mkdirSync(authBase);
  mkdirSync(workspace);
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const options = {
    dataDir,
    authBase,
    bindingHostId: "binding-epoch",
    executable: process.execPath,
    environment: {},
  };
  const identity = { pid: 5012, pgid: 5012, startTime: "1797010100:243875" };
  const old = {
    authBase,
    slotId: "old-slot",
    bindingHostId: "old-salt",
    hostInstanceId: "old-host",
  };
  const frames: Record<string, unknown>[] = [];
  const trace: string[] = [];
  const states = new Set<string>();
  const events: AcpEvent[] = [];
  let client: AntigravityAcp;
  let reply: (frame: Record<string, unknown>) => void;
  let observedExit: (() => boolean) | undefined;
  let omitCreateReply = false;
  let sessionCounter = 0;
  let delayedResume: Record<string, unknown> | undefined;
  let historyReplay: "complete" | "load-error" | "close-error" | undefined;
  const textFrame = (sessionId: string, text: string) =>
    reply({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      },
    });
  let time = 0;
  let groupPresent = true;
  let loginReleaseCount = 0;
  const launch: AntigravitySharedProcessHost = {
    lock: vi.fn(() => ({
      ownershipExisted: false,
      assertCurrent: () => {},
      unlock: () => {
        trace.push("unlock");
      },
    })),
    scanOwnership: vi.fn(),
    groupGone: vi.fn(() => !groupPresent),
    inspect: vi.fn(() =>
      groupPresent
        ? { kind: "live", ...identity, executable: options.executable }
        : { kind: "gone" },
    ),
    terminate: vi.fn(async () => true),
    now: () => time,
    wait: vi.fn(async (ms) => {
      time += ms;
    }),
    spawn: vi.fn(async (_options, _slotDir, lifecycle) => {
      trace.push("spawn");
      groupPresent = true;
      expect(readSharedSlotLease(dataDir, authBase)?.state).toBe("intent");
      const input = new PassThrough();
      reply = (frame) => input.write(`${stringifyAcpJson({ jsonrpc: "2.0", ...frame })}\n`);
      const sink = new Writable({
        write(chunk, _encoding, done) {
          const frame = parseAcpJson(chunk) as Record<string, unknown>;
          frames.push(frame);
          const params = frame.params as { sessionId?: string };
          if (frame.method === "initialize")
            reply({
              id: frame.id,
              result: {
                protocolVersion: 1n,
                agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
                agentCapabilities: {
                  loadSession: true,
                  sessionCapabilities: { resume: {}, close: {} },
                },
              },
            });
          else if (frame.method === "session/resume") {
            states.add(params.sessionId!);
            if (
              params.sessionId === "held-restart" &&
              frames.filter(
                ({ method, params }) =>
                  method === "session/resume" &&
                  (params as { sessionId?: string }).sessionId === "held-restart",
              ).length > 1
            )
              delayedResume = frame;
            else reply({ id: frame.id, result: {} });
          } else if (frame.method === "session/new" && !omitCreateReply) {
            const sessionId = `new-${++sessionCounter}`;
            states.add(sessionId);
            reply({ id: frame.id, result: { sessionId } });
          } else if (frame.method === "session/load" && historyReplay) {
            reply({
              method: "session/update",
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "historical-reply",
                  content: { type: "text", text: "prior turn" },
                },
              },
            });
            if (historyReplay === "load-error")
              reply({ id: frame.id, error: { code: -32603n, message: "load rejected" } });
            else reply({ id: frame.id, result: {} });
          } else if (frame.method === "session/close") {
            states.delete(params.sessionId!);
            if (historyReplay === "close-error" && params.sessionId === "replay") {
              historyReplay = undefined;
              reply({ id: frame.id, error: { code: -32603n, message: "close rejected" } });
            } else reply({ id: frame.id, result: {} });
          }
          done();
        },
      });
      client = new AntigravityAcp(input, sink, { sharedSessions: { promptTimeout }, timeout: 200 });
      vi.spyOn(client, "childPid", "get").mockReturnValue(identity.pid);
      lifecycle.ownLoginRelease(() => {
        loginReleaseCount++;
      });
      observedExit = lifecycle.onExit;
      return client;
    }),
  };
  const processOwner = new AntigravitySharedProcess(options, launch);
  const target = (nativeId: string) => ({
    nativeId,
    workspace,
    onEvent: (event: AcpEvent) => events.push(event),
  });
  const oldLease = (active = true, recordedAt?: number) => {
    const row = beginSharedSlotLease(dataDir, old, recordedAt);
    if (row.status !== "reserved") throw new Error("fixture could not reserve prior lease");
    if (active) expect(activateSharedSlotLease(dataDir, row.lease, identity)).toBe(true);
    return row.lease;
  };
  return {
    processOwner,
    options,
    launch,
    identity,
    oldLease,
    target,
    frames,
    trace,
    events,
    states,
    omitCreateReply: () => {
      omitCreateReply = true;
    },
    restoreCreateReply: () => {
      omitCreateReply = false;
    },
    replayHistory: (mode: "complete" | "load-error" | "close-error") => {
      historyReplay = mode;
    },
    delayedResume: () => delayedResume,
    finishResume: () => {
      if (!delayedResume) throw new Error("expected held resume");
      reply({ id: delayedResume.id, result: {} });
      delayedResume = undefined;
    },
    textFrame,
    reply: (id: unknown) => reply({ id, result: { stopReason: "end_turn" } }),
    permission: (sessionId: string, requestId: bigint) => {
      reply({
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tool" } },
      });
      reply({
        method: "session/request_permission",
        id: requestId,
        params: {
          sessionId,
          toolCall: { toolCallId: "tool" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      });
    },
    exit: () => {
      groupPresent = false;
      return observedExit?.();
    },
    exitCallback: () => observedExit!,
    groupExit: () => {
      groupPresent = false;
    },
    loginReleaseCount: () => loginReleaseCount,
    get client() {
      return client;
    },
  };
}

it("shares concurrent attach and restarts only the requested session while its peer has a turn", async () => {
  const f = fixture();
  const [a, b] = await Promise.all([
    f.processOwner.connect(f.target("A")),
    f.processOwner.connect(f.target("B")),
  ]);
  expect(f.launch.spawn).toHaveBeenCalledOnce();
  expect(f.launch.scanOwnership).not.toHaveBeenCalled();
  expect(f.states).toEqual(new Set(["A", "B"]));
  const aRequest = await a.prompt("A has a pending turn");
  f.permission("A", 501n);
  await vi.waitFor(() =>
    expect(f.events).toContainEqual(
      expect.objectContaining({
        type: "permission",
        id: 501n,
      }),
    ),
  );
  await expect(b.respondPermission(501n, "allow")).rejects.toMatchObject({
    reason: "approval-not-waiting",
  });
  expect(f.processOwner.beforeLoginRetirement()).toBeUndefined();
  await b.restart();
  expect(f.frames.filter(({ method }) => method === "session/close")).toMatchObject([
    { params: { sessionId: "B" } },
  ]);
  expect(f.states).toEqual(new Set(["A", "B"]));
  expect(f.launch.spawn).toHaveBeenCalledOnce();
  const bRequest = await b.prompt("B has a new turn");
  f.reply(bRequest);
  f.reply(aRequest);
  await vi.waitFor(() =>
    expect(
      f.events.filter(({ type, method }) => type === "response" && method === "session/prompt"),
    ).toMatchObject([
      { id: bRequest, sessionId: "B" },
      { id: aRequest, sessionId: "A" },
    ]),
  );
  await b.close();
  await a.close();
  expect(f.client.transportOpen).toBe(true);
  const idle = f.processOwner.beforeLoginRetirement();
  expect(idle).toBeTypeOf("function");
  idle?.();
  expect(f.trace).toEqual(["spawn"]);
  f.exit();
  expect(f.trace).toEqual(["spawn", "unlock"]);
  expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)?.state).toBe("retired");
});

it("waits for process-group exit and committed retirement when the backend closes", async () => {
  const f = fixture();
  const session = await f.processOwner.create(f.target("first"));
  await session.close();
  const closing = f.processOwner.close();
  const completed = vi.fn();
  void closing.then(completed);
  await Promise.resolve();
  expect(completed).not.toHaveBeenCalled();
  expect(f.client.transportOpen).toBe(false);
  expect(f.trace).toEqual(["spawn"]);
  expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)).toMatchObject({
    ...session.lease,
    state: "active",
  });
  await expect(f.processOwner.create(f.target("late"))).rejects.toThrow("session-unavailable");
  expect(f.exit()).toBe(true);
  await expect(closing).resolves.toBe(true);
  expect(f.trace).toEqual(["spawn", "unlock"]);
  expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)).toMatchObject({
    ...session.lease,
    state: "retired",
  });
});

it("reports failed retirement as unconfirmed even after verified group exit", async () => {
  const f = fixture();
  const { dataDir, authBase } = f.options;
  const session = await f.processOwner.create(f.target("first"));
  await session.close();
  const active = readSharedSlotLease(dataDir, authBase);
  expect(active).toMatchObject({ ...session.lease, state: "active" });

  const db = openManagedLedger(dataDir);
  if (!db) throw new Error("fixture ledger missing");
  try {
    db.exec(`
      CREATE TRIGGER reject_retirement BEFORE UPDATE OF state ON managed_shared_slot_leases
      WHEN NEW.state = 'retired'
      BEGIN
        SELECT RAISE(ABORT, 'fixture retirement write failure');
      END;
    `);
  } finally {
    db.close();
  }

  const closing = f.processOwner.close();
  expect(f.client.transportOpen).toBe(false);
  expect(f.exit()).toBe(false);
  await expect(closing).resolves.toBe(false);
  // A repeated exit callback must still see the owner's uncertain state.
  expect(f.exit()).toBe(false);
  expect(f.processOwner.hasProcess).toBe(true);
  expect(f.trace).toEqual(["spawn"]);
  expect(readSharedSlotLease(dataDir, authBase)).toEqual(active);
});

it("fences a killed shared group until late exit, then dispatches on the same host without a close event", async () => {
  const f = fixture();
  const { dataDir, authBase, bindingHostId } = f.options;
  const target = f.target("same-original-id");
  const session = await f.processOwner.connect(target);
  expect(
    registerSharedManagedBinding(
      dataDir,
      {
        sessionId: "bound-session",
        provider: "antigravity",
        nativeId: target.nativeId,
        workspaceId: "fixture-workspace",
        verifiedCwd: target.workspace,
        workspaceRoot: target.workspace,
        hostId: bindingHostId,
        slotId: session.lease.slotId,
        storageScope: "shared-slot",
        ownershipMode: "agentkib-managed",
      },
      session.lease,
    ),
  ).toMatchObject({ status: "created" });
  await session.prompt("first task");
  const closed = Promise.withResolvers<void>();
  session.onTransportClosed(closed.resolve);
  const previousExit = f.exitCallback();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    // A lost child notification leaves EOF as the only wakeup. The process group
    // still answers the probe through the original two-second confirmation window.
    f.client.reader.push(null);
    await closed.promise;
    await vi.advanceTimersByTimeAsync(2_500);
    expect(f.trace).toEqual(["spawn"]);
    expect(f.loginReleaseCount()).toBe(0);
    expect(readSharedSlotLease(dataDir, authBase)).toMatchObject({
      ...session.lease,
      state: "active",
    });
    await expect(f.processOwner.connect(target)).rejects.toMatchObject({
      reason: "operation-busy",
    });
    f.groupExit();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(readSharedSlotLease(dataDir, authBase)).toMatchObject({
      ...session.lease,
      state: "retired",
    });
    expect(f.trace).toEqual(["spawn", "unlock"]);
    expect(f.loginReleaseCount()).toBe(1);
    const replacement = await f.processOwner.connect({ ...target, slotId: session.lease.slotId });
    expect(replacement.lease.leaseEpoch).toBe(session.lease.leaseEpoch + 1);
    previousExit();
    expect(f.loginReleaseCount()).toBe(1);
    expect(readSharedSlotLease(dataDir, authBase)).toMatchObject({
      ...replacement.lease,
      state: "active",
    });
    await replacement.prompt("new independent task");
    expect(f.launch.spawn).toHaveBeenCalledTimes(2);
    expect(
      f.frames.filter(({ method }) => method === "session/prompt").map(({ params }) => params),
    ).toMatchObject([
      { sessionId: target.nativeId, prompt: [{ text: "first task" }] },
      { sessionId: target.nativeId, prompt: [{ text: "new independent task" }] },
    ]);
    f.exit();
  } finally {
    vi.useRealTimers();
  }
});

it("retries a busy retirement without opening the slot or login lock early", async () => {
  const f = fixture();
  const { dataDir, authBase } = f.options;
  const target = f.target("busy-ledger");
  const session = await f.processOwner.connect(target);
  const db = openManagedLedger(dataDir);
  if (!db) throw new Error("fixture ledger missing");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    db.exec("BEGIN IMMEDIATE");
    expect(f.exit()).toBe(false);
    expect(f.loginReleaseCount()).toBe(0);
    expect(f.trace).toEqual(["spawn"]);
    await expect(f.processOwner.connect(target)).rejects.toThrow();
    expect(f.launch.spawn).toHaveBeenCalledOnce();
    expect(readSharedSlotLease(dataDir, authBase)?.state).toBe("active");
    db.exec("ROLLBACK");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(readSharedSlotLease(dataDir, authBase)).toMatchObject({
      ...session.lease,
      state: "retired",
    });
    expect(f.loginReleaseCount()).toBe(1);
    expect(f.trace).toEqual(["spawn", "unlock"]);
  } finally {
    db.close();
    vi.useRealTimers();
  }
});

it.each(["retired-same", "other-epoch", "other-birth", "takeover"])(
  "only settles when the original custody and committed identity still match (%s)",
  async (state) => {
    const f = fixture();
    const { dataDir, authBase } = f.options;
    let pending = false;
    vi.mocked(f.launch.lock).mockReturnValue({
      ownershipExisted: false,
      assertCurrent: () => {
        if (pending) throw new Error("custody changed");
      },
      unlock: () => {
        f.trace.push("unlock");
      },
    });
    const session = await f.processOwner.connect(f.target("original"));
    const db = openManagedLedger(dataDir);
    if (!db) throw new Error("fixture ledger missing");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      if (state === "retired-same") {
        expect(retireSharedSlotLease(dataDir, { ...session.lease, state: "active" })).toBe(true);
      } else if (state === "other-epoch") {
        db.exec("UPDATE managed_shared_slot_leases SET lease_epoch = lease_epoch + 1");
      } else if (state === "other-birth") {
        db.exec("UPDATE managed_shared_slot_leases SET start_time = 'other-birth'");
      } else pending = true;
      const expected = readSharedSlotLease(dataDir, authBase);
      expect(f.exit()).toBe(state === "retired-same");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(readSharedSlotLease(dataDir, authBase)).toEqual(expected);
      expect(f.launch.spawn).toHaveBeenCalledOnce();
      if (state === "retired-same") {
        expect(f.trace).toEqual(["spawn", "unlock"]);
        expect(f.loginReleaseCount()).toBe(1);
      } else {
        expect(f.trace).toEqual(["spawn"]);
        expect(f.loginReleaseCount()).toBe(0);
        await expect(f.processOwner.connect(f.target("later"))).rejects.toThrow();
      }
    } finally {
      db.close();
      vi.useRealTimers();
    }
  },
);

it("keeps an unverified group fenced and lets the active watchdog wake reconciliation", async () => {
  const f = fixture();
  const { dataDir, authBase } = f.options;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const session = await f.processOwner.connect(f.target("missing-notifications"));
    vi.mocked(f.launch.groupGone).mockImplementation(() => {
      throw new Error("probe unavailable");
    });
    // No child event or EOF reaches the owner. A probe error must not clear the lease.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(session.transportOpen).toBe(true);
    expect(readSharedSlotLease(dataDir, authBase)?.state).toBe("active");
    f.groupExit();
    vi.mocked(f.launch.groupGone).mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(session.transportOpen).toBe(false);
    expect(f.trace).toEqual(["spawn", "unlock"]);
    expect(readSharedSlotLease(dataDir, authBase)).toMatchObject({
      ...session.lease,
      state: "retired",
    });
  } finally {
    vi.useRealTimers();
  }
});

it("reports unconfirmed shutdown without releasing an unretired lease", async () => {
  const f = fixture();
  const session = await f.processOwner.create(f.target("first"));
  await session.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const closing = f.processOwner.close();
    await vi.advanceTimersByTimeAsync(2_500);
    await expect(closing).resolves.toBe(false);
    expect(f.trace).toEqual(["spawn"]);
    expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)?.state).toBe("active");
    // A later positive callback can still settle the original lease.
    expect(f.exit()).toBe(true);
    expect(f.trace).toEqual(["spawn", "unlock"]);
    expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)?.state).toBe("retired");
  } finally {
    vi.useRealTimers();
  }
});

it("recovers from an unknown create only after peer work finishes and child exit is proven", async () => {
  const f = fixture();
  const settled = Promise.withResolvers<AcpEvent>();
  const a = await f.processOwner.connect({
    ...f.target("A"),
    onEvent: (event) => {
      if (event.type === "response" && event.method === "session/prompt") settled.resolve(event);
    },
  });
  const request = await a.prompt("keep the original turn alive");
  f.omitCreateReply();
  await expect(f.processOwner.create(f.target("unused"))).rejects.toThrow(
    "request outcome unknown",
  );
  await expect(f.processOwner.create(f.target("retry"))).rejects.toMatchObject({
    reason: "operation-busy",
  });
  expect(f.client.transportOpen).toBe(true);
  expect(f.processOwner.retireIfUnused()).toBe(false);
  f.reply(request);
  await expect(settled.promise).resolves.toMatchObject({
    type: "response",
    id: request,
    sessionId: "A",
  });
  expect(f.client.transportOpen).toBe(true);
  await a.close();
  expect(f.client.transportOpen).toBe(false);
  expect(f.trace).toEqual(["spawn"]);
  await expect(f.processOwner.create(f.target("retry"))).rejects.toMatchObject({
    reason: "operation_busy",
    reasonDetail: "session-retiring",
  });
  expect(f.frames.filter(({ method }) => method === "session/new")).toHaveLength(1);
  f.exit();
  f.restoreCreateReply();
  const replacement = await f.processOwner.create(f.target("explicit-retry"));
  expect(replacement.lease.leaseEpoch).toBe(a.lease.leaseEpoch + 1);
  expect(f.launch.spawn).toHaveBeenCalledTimes(2);
  expect(f.frames.filter(({ method }) => method === "session/new")).toHaveLength(2);
  await replacement.close();
  f.processOwner.retireIfUnused();
  f.exit();
});

it("waits for the last reference before recycling a saturated tool history", async () => {
  const f = fixture();
  const a = await f.processOwner.connect(f.target("A"));
  vi.spyOn(f.client, "sharedNeedsIdleRecycle", "get").mockReturnValue(true);
  const b = await f.processOwner.create(f.target("B"));
  await a.close();
  expect(f.client.transportOpen).toBe(true);
  expect(f.launch.spawn).toHaveBeenCalledOnce();

  await b.close();
  expect(f.client.transportOpen).toBe(false);
  const frames = f.frames.slice();
  const target = { ...f.target("A"), slotId: a.lease.slotId };
  await expect(f.processOwner.connect(target)).rejects.toMatchObject({
    reason: "operation_busy",
    reasonDetail: "session-retiring",
  });
  expect(f.frames).toEqual(frames);
  expect(f.launch.spawn).toHaveBeenCalledOnce();
  expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)).toMatchObject({
    ...a.lease,
    state: "active",
  });
  expect(f.exit()).toBe(true);
  const replacement = await f.processOwner.create(f.target("replacement"));
  expect(replacement.lease.leaseEpoch).toBe(a.lease.leaseEpoch + 1);
  await replacement.close();
  f.processOwner.retireIfUnused();
  f.exit();
});

it("keeps the restarted session closed to text until its first new prompt", async () => {
  const f = fixture();
  const a = await f.processOwner.connect(f.target("A"));
  const b = await f.processOwner.connect(f.target("held-restart"));
  const pendingA = await a.prompt("peer work");
  const restart = b.restart();
  await vi.waitFor(() => expect(f.delayedResume()).toBeDefined());
  f.textFrame(b.nativeId, "old during resume");
  f.finishResume();
  await restart;
  f.textFrame(b.nativeId, "old after resume");
  f.textFrame(a.nativeId, "peer stays visible");
  await vi.waitFor(() =>
    expect(f.events.filter(({ type }) => type === "session-update")).toMatchObject([
      { sessionId: "A", update: { content: { text: "peer stays visible" } } },
    ]),
  );
  const pendingB = await b.prompt("first prompt in the new generation");
  f.textFrame(b.nativeId, "new generation");
  f.reply(pendingA);
  f.reply(pendingB);
  await vi.waitFor(() =>
    expect(f.events.filter(({ type }) => type === "session-update")).toMatchObject([
      { sessionId: "A", update: { content: { text: "peer stays visible" } } },
      { sessionId: b.nativeId, update: { content: { text: "new generation" } } },
    ]),
  );
  await b.close();
  await a.close();
  f.processOwner.retireIfUnused();
  f.exit();
});

it("verifies each coalesced history reader independently while a native turn blocks replay", async () => {
  const f = fixture();
  const target = f.target("A");
  const a = await f.processOwner.connect(target);
  const turn = await a.prompt("pending");
  const history = { ...target, slotId: a.lease.slotId };
  const verified = vi.fn();
  const first = f.processOwner.history({ ...history, beforeDispatch: verified });
  const revoked = f.processOwner.history({
    ...history,
    beforeDispatch: () => {
      throw new Error("session-unavailable");
    },
  });
  await Promise.all([
    expect(first).rejects.toMatchObject({ reason: "session-busy", turnId: String(turn) }),
    expect(revoked).rejects.toThrow("session-unavailable"),
  ]);
  expect(verified).toHaveBeenCalledOnce();
  expect(f.frames.map((frame) => frame.method)).not.toContain("session/close");
  f.reply(turn);
  await a.close();
  f.exit();
});

it.each(["complete", "load-error", "close-error"] as const)(
  "preserves verified history identities after %s across a same-slot attachment",
  async (mode) => {
    const f = fixture();
    const anchor = await f.processOwner.connect(f.target("anchor"));
    const target = { ...f.target("replay"), slotId: anchor.lease.slotId };
    expect(
      registerSharedManagedBinding(
        f.options.dataDir,
        {
          sessionId: "replay-binding",
          nativeId: target.nativeId,
          hostId: f.options.bindingHostId,
          provider: "antigravity",
          storageScope: "shared-slot",
          ownershipMode: "agentkib-managed",
          slotId: target.slotId,
          verifiedCwd: target.workspace,
          workspaceId: "fixture-workspace",
          workspaceRoot: target.workspace,
        },
        anchor.lease,
      ).status,
    ).toBe("created");
    f.replayHistory(mode);
    const replay = f.processOwner.history({ ...target, beforeDispatch: () => {} });
    if (mode === "complete") {
      await expect(replay).resolves.toMatchObject([{ messageId: "historical-reply" }]);
    } else {
      await expect(replay).rejects.toMatchObject({ code: -32603n });
    }
    await anchor.close();
    f.exit();

    const reattached = await f.processOwner.connect(target);
    expect(reattached.activityHistory.observe("assistant", "historical-reply")).toBe("seen");
    expect(reattached.activityHistory.observe("assistant", "unknown-reply")).toBe(
      mode === "complete" ? "new" : "unproven",
    );
    await reattached.close();
    f.exit();
  },
);

it("keeps login and idle retirement fenced after a written prompt times out", async () => {
  const f = fixture(40);
  const a = await f.processOwner.connect(f.target("A"));
  const request = await a.prompt("hold this prompt at the peer");
  await vi.waitFor(() =>
    expect(f.events).toContainEqual(
      expect.objectContaining({
        type: "request-unknown",
        id: request,
        reason: "timeout",
      }),
    ),
  );
  expect(f.processOwner.beforeLoginRetirement()).toBeUndefined();
  expect(f.processOwner.retireIfUnused()).toBe(false);
  await expect(a.prompt("do not replay the prior write")).rejects.toMatchObject({
    reason: "session-unavailable",
  });
  const verified = vi.fn();
  const read = async () => {
    await f.processOwner.history({
      ...f.target("A"),
      slotId: a.lease.slotId,
      beforeDispatch: verified,
    });
    return { items: [], completeItems: true };
  };
  const live = {
    turnId: String(request),
    status: "outcome-unknown",
    reason: "control-outcome-unconfirmed",
    sendEnabled: false,
    stopEnabled: false,
    approvals: [],
  };
  await expect(streamHistoryForLive(live, read)).resolves.toMatchObject({
    stateOnly: true,
    completeItems: false,
  });
  expect(verified).toHaveBeenCalledOnce();
  for (const change of [
    { turnId: "other" },
    { status: "running" },
    { sendEnabled: true },
    { stopEnabled: true },
    { approvals: [{}] },
    { reason: "unrelated" },
  ]) {
    await expect(streamHistoryForLive({ ...live, ...change }, read)).rejects.toMatchObject({
      reason: "session-busy",
    });
  }
  expect(f.frames.map((frame) => frame.method)).not.toContain("session/close");
  await a.restart();
  await a.close();
  expect(f.frames.filter(({ method }) => method === "session/prompt")).toHaveLength(1);
  expect(f.processOwner.retireIfUnused()).toBe(true);
  f.exit();
});

it("does not spawn on an indeterminate old identity or an unconfirmed intent", async () => {
  const f = fixture();
  const prior = f.oldLease();
  vi.mocked(f.launch.inspect).mockImplementationOnce(() => {
    throw new Error("unavailable");
  });
  await expect(f.processOwner.connect(f.target("A"))).rejects.toThrow("session-unavailable");
  expect(f.launch.spawn).not.toHaveBeenCalled();
  expect(f.launch.terminate).not.toHaveBeenCalled();
  expect(retireSharedSlotLease(f.options.dataDir, { ...prior, state: "active" })).toBe(true);
  const intent = beginSharedSlotLease(f.options.dataDir, { ...prior, slotId: "intent-slot" });
  expect(intent.status).toBe("reserved");
  await expect(f.processOwner.connect(f.target("A"))).rejects.toThrow("session-unavailable");
  expect(f.launch.spawn).not.toHaveBeenCalled();
});

it("checks a retired live process before it can start a successor", async () => {
  const f = fixture();
  const prior = f.oldLease();
  renameSync(prior.authBase, path.join(f.options.dataDir, "moved-auth"));
  expect(retireSharedSlotLease(f.options.dataDir, { ...prior, state: "active" })).toBe(true);
  mkdirSync(prior.authBase);
  vi.mocked(f.launch.terminate).mockResolvedValueOnce(false);
  await expect(f.processOwner.connect(f.target("A"))).rejects.toThrow("session-unavailable");
  expect(f.launch.spawn).not.toHaveBeenCalled();

  vi.mocked(f.launch.terminate).mockImplementationOnce(async () => {
    expect(f.launch.spawn).not.toHaveBeenCalled();
    expect(readSharedSlotLease(f.options.dataDir, prior.authBase)).toMatchObject({
      leaseEpoch: prior.leaseEpoch,
      state: "retired",
      process: f.identity,
    });
    return true;
  });
  const connection = await f.processOwner.connect(f.target("A"));
  expect(f.launch.terminate).toHaveBeenCalledTimes(2);
  expect(connection.lease.leaseEpoch).toBe(prior.leaseEpoch + 1);
  await connection.close();
  f.exit();
});

it("does not kill a reused PID on a retired lease, and rejects an unreadable identity", async () => {
  const f = fixture();
  const prior = f.oldLease();
  expect(retireSharedSlotLease(f.options.dataDir, { ...prior, state: "active" })).toBe(true);
  vi.mocked(f.launch.inspect).mockImplementationOnce(() => {
    throw new Error("unavailable");
  });
  await expect(f.processOwner.connect(f.target("A"))).rejects.toThrow("session-unavailable");
  expect(f.launch.spawn).not.toHaveBeenCalled();
  const reused = {
    kind: "live" as const,
    ...f.identity,
    startTime: "reused",
    executable: f.options.executable,
  };
  vi.mocked(f.launch.inspect).mockReturnValueOnce(reused);
  await expect(f.processOwner.connect(f.target("A"))).rejects.toThrow("session-unavailable");
  expect(f.launch.terminate).not.toHaveBeenCalled();
  expect(f.launch.spawn).not.toHaveBeenCalled();
  f.groupExit();
  vi.mocked(f.launch.inspect).mockReturnValueOnce(reused);

  const connection = await f.processOwner.connect(f.target("A"));
  expect(f.launch.inspect).toHaveBeenCalledWith(f.identity.pid);
  expect(f.launch.terminate).not.toHaveBeenCalled();
  expect(connection.lease.leaseEpoch).toBe(prior.leaseEpoch + 1);
  await connection.close();
  f.exit();
});

it.each([false, true])(
  "explicitly abandons an exact intent with root missing=%s",
  async (missing) => {
    const f = fixture();
    const prior = f.oldLease(false);
    await expect(f.processOwner.connect(f.target("A"))).rejects.toThrow("session-unavailable");
    expect(f.launch.spawn).not.toHaveBeenCalled();
    if (missing) renameSync(prior.authBase, path.join(f.options.dataDir, "moved-auth"));

    expect(f.processOwner.abandonIntent({ ...prior, leaseEpoch: prior.leaseEpoch + 1 })).toBe(
      false,
    );
    expect(f.processOwner.abandonIntent(prior)).toBe(true);
    expect(f.processOwner.abandonIntent(prior)).toBe(false);
    expect(readSharedSlotLease(f.options.dataDir, prior.authBase)).toMatchObject({
      state: "retired",
      process: null,
    });
    if (missing) mkdirSync(prior.authBase);
    const connection = await f.processOwner.connect(f.target("A"));
    expect(connection.lease.leaseEpoch).toBe(prior.leaseEpoch + 1);
    expect(f.processOwner.abandonIntent(connection.lease)).toBe(false);
    await connection.close();
    f.exit();
  },
);

it("preserves the explicit intent when the auth lock is busy", () => {
  const f = fixture();
  const prior = f.oldLease(false);
  vi.mocked(f.launch.lock).mockImplementationOnce(() => {
    throw new Error("operation-busy");
  });
  expect(() => f.processOwner.abandonIntent(prior)).toThrow("operation-busy");
  expect(readSharedSlotLease(f.options.dataDir, prior.authBase)).toMatchObject({ state: "intent" });
});

it.each(["terminate throws", "retirement write is busy"])(
  "keeps the cold-slot retirement refusal when %s",
  async (failure) => {
    const f = fixture();
    const lease = f.oldLease();
    const owner = new AntigravitySharedProcess(
      { ...f.options, bindingHostId: lease.bindingHostId },
      f.launch,
    );
    const busy =
      failure === "retirement write is busy"
        ? openManagedLedger(f.options.dataDir, false)
        : undefined;
    vi.mocked(f.launch.terminate).mockImplementationOnce(async () => {
      if (!busy) throw new Error("private fixture termination detail");
      busy.exec("BEGIN IMMEDIATE");
      return true;
    });
    try {
      const refusal = {
        category: "slot-retirement-unconfirmed",
        reason: "session-unavailable",
        reasonDetail: "session-retiring",
        message: "session-unavailable",
      };
      const request = owner.connect(f.target("A"));
      const concurrent = owner.connect(f.target("B"));
      await Promise.all([
        expect(request).rejects.toMatchObject(refusal),
        expect(concurrent).rejects.toMatchObject(refusal),
      ]);
      expect(f.launch.terminate).toHaveBeenCalledExactlyOnceWith(f.identity, owner.options);
      expect(f.launch.spawn).not.toHaveBeenCalled();
      expect(f.frames).toEqual([]);
      expect(readSharedSlotLease(f.options.dataDir, lease.authBase)).toMatchObject({
        ...lease,
        state: "active",
      });
    } finally {
      busy?.close();
    }
  },
  10_000,
);

it("classifies simulated slot contention on any platform", async () => {
  const f = fixture();
  vi.mocked(f.launch.lock).mockImplementationOnce(() => {
    throw new Error("session-managed-by-another-runtime");
  });
  await expect(f.processOwner.connect(f.target("A"))).rejects.toMatchObject({
    reason: "session-managed-by-another-runtime",
    category: "slot-locked",
  });
  expect(f.launch.spawn).not.toHaveBeenCalled();
  expect(f.frames).toEqual([]);
});

it.skipIf(process.platform !== "darwin")(
  "preserves a held slot-lock refusal before opening any shared transport",
  async () => {
    const f = fixture();
    const prior = f.oldLease();
    const processOwner = new AntigravitySharedProcess(
      { ...f.options, bindingHostId: prior.bindingHostId },
      f.launch,
    );
    const held = acquireAntigravityAuthOwnershipLease(f.options.authBase, f.options.dataDir);
    vi.mocked(f.launch.lock).mockImplementationOnce(acquireAntigravityAuthOwnershipLease);
    const target = { ...f.target("A"), slotId: prior.slotId };

    try {
      await expect(processOwner.connect(target)).rejects.toMatchObject({
        reason: "session-managed-by-another-runtime",
      });
      expect(f.launch.spawn).not.toHaveBeenCalled();
      expect(f.frames).toEqual([]);
      expect(() =>
        acquireAntigravityAuthOwnershipLease(f.options.authBase, f.options.dataDir),
      ).toThrow("session-managed-by-another-runtime");
      expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)).toMatchObject({
        ...prior,
        state: "active",
      });
    } finally {
      held.unlock();
    }
  },
);

it("still fences deletion and replacement if verified exit cannot commit retirement", async () => {
  const f = fixture();
  const a = await f.processOwner.connect(f.target("A"));
  await a.close();
  expect(f.processOwner.retireIfUnused()).toBe(true);
  // Root disappearance now permits retirement. A busy ledger still must not unlock.
  const db = openManagedLedger(f.options.dataDir, false);
  if (!db) throw new Error("fixture ledger missing");
  try {
    db.exec("BEGIN IMMEDIATE");
    expect(f.exit()).toBe(false);
  } finally {
    db.close();
  }
  expect(f.trace).toEqual(["spawn"]);
  const retireBinding = vi.fn();
  expect(() => f.processOwner.withSlotCustody(a.lease.slotId, a.nativeId, retireBinding)).toThrow(
    "session-unavailable",
  );
  expect(retireBinding).not.toHaveBeenCalled();
  const frames = f.frames.slice();
  const target = { ...f.target("A"), slotId: a.lease.slotId };
  await expect(f.processOwner.connect(target)).rejects.toMatchObject({
    reason: "session-unavailable",
    reasonDetail: "session-retiring",
  });
  expect(f.frames).toEqual(frames);
  expect(f.launch.spawn).toHaveBeenCalledOnce();
  expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)).toMatchObject({
    ...a.lease,
    state: "active",
  });
});

it("does not initialize a fresh slot for a request naming an unattested old slot", async () => {
  const f = fixture();
  await expect(f.processOwner.connect({ ...f.target("A"), slotId: "orphan" })).rejects.toThrow(
    "session-unavailable",
  );
  expect(f.launch.spawn).not.toHaveBeenCalled();
  expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)).toBeNull();
});

it("waits for verified orphan exit before replacement and spaces replacement launches", async () => {
  const f = fixture();
  const prior = f.oldLease();
  vi.mocked(f.launch.terminate).mockImplementationOnce(async () => {
    expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)?.state).toBe("active");
    return false;
  });
  await expect(f.processOwner.connect(f.target("A"))).rejects.toThrow("session-unavailable");
  expect(f.launch.spawn).not.toHaveBeenCalled();
  const a = await f.processOwner.connect(f.target("A"));
  expect(f.launch.terminate).toHaveBeenCalledTimes(2);
  expect(a.lease.leaseEpoch).toBe(prior.leaseEpoch + 1);
  await a.close();
  f.processOwner.beforeLoginRetirement()?.();
  f.exit();
  vi.mocked(f.launch.wait).mockClear();
  const replacement = await f.processOwner.connect(f.target("A"));
  expect(f.launch.wait).toHaveBeenCalledWith(15_000, expect.any(AbortSignal));
  expect(replacement.lease.leaseEpoch).toBe(a.lease.leaseEpoch + 1);
  await replacement.close();
  f.processOwner.beforeLoginRetirement()?.();
  expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)).toMatchObject({
    state: "active",
    leaseEpoch: replacement.lease.leaseEpoch,
  });
  f.exit();
});

it.skipIf(process.platform !== "darwin").each([
  ["after takeover", "takeover"],
  ["after recreating the data directory", "recreated"],
])("scans under the root lock before reserving a lease %s", async (_label, state) => {
  const f = fixture();
  const { authBase } = f.options;
  // Keep the auth root alongside the mutable data directory.
  const dataDir = path.join(f.options.dataDir, "data");
  mkdirSync(dataDir);
  const initial = acquireAntigravityAuthOwnershipLease(authBase, dataDir);
  expect(initial.ownershipExisted).toBe(false);
  initial.unlock();
  if (state === "takeover") {
    // The archived marker is the final state produced by the takeover transaction.
    mkdirSync(path.join(authBase, ".agentkib", `takeover-${"a".repeat(64)}-12345`));
  } else {
    rmSync(dataDir, { recursive: true });
    mkdirSync(dataDir);
  }
  const processOwner = new AntigravitySharedProcess({ ...f.options, dataDir }, f.launch);
  vi.mocked(f.launch.lock).mockImplementation((auth, data) => {
    const ownership = acquireAntigravityAuthOwnershipLease(auth, data);
    return {
      ...ownership,
      unlock: () => {
        f.trace.push("unlock");
        ownership.unlock();
      },
    };
  });
  vi.mocked(f.launch.spawn).mockImplementation(async () => {
    f.trace.push("spawn");
    expect(readSharedSlotLease(dataDir, authBase)?.state).toBe("intent");
    throw new Error("stop after verifying the first spawn");
  });
  vi.mocked(f.launch.scanOwnership).mockImplementation(() => {
    expect(f.trace).toEqual([]);
    expect(readSharedSlotLease(dataDir, authBase)).toBeNull();
    expect(() => acquireAntigravityAuthOwnershipLease(authBase, dataDir)).toThrow(
      "session-managed-by-another-runtime",
    );
    f.trace.push("scan");
    throw new Error("session-unavailable");
  });
  await expect(processOwner.create(f.target("blocked"))).rejects.toMatchObject({
    reason: "session-unavailable",
  });
  expect(f.trace).toEqual(["scan", "unlock"]);
  expect(f.launch.spawn).not.toHaveBeenCalled();
  expect(readSharedSlotLease(dataDir, authBase)).toBeNull();
  vi.mocked(f.launch.scanOwnership).mockImplementation(() => {
    f.trace.push("scan");
  });
  await expect(processOwner.create(f.target("retry"))).rejects.toMatchObject({
    reason: "session-unavailable",
  });
  expect(f.trace).toEqual(["scan", "unlock", "scan", "spawn", "unlock"]);
  expect(f.launch.spawn).toHaveBeenCalledOnce();
});

it("scans a ledger without trustworthy identity and still preserves corrupt evidence", async () => {
  const f = fixture();
  vi.mocked(f.launch.lock).mockReturnValue({
    ownershipExisted: true,
    assertCurrent: () => {},
    unlock: () => {
      f.trace.push("unlock");
    },
  });
  f.oldLease();
  const ledger = path.join(f.options.dataDir, "codex-managed", "executions.sqlite");
  writeFileSync(ledger, "corrupt ledger");
  await expect(f.processOwner.create(f.target("blocked"))).rejects.toMatchObject({
    reason: "session-unavailable",
  });
  expect(f.launch.scanOwnership).toHaveBeenCalledOnce();
  expect(f.launch.spawn).not.toHaveBeenCalled();
  expect(f.trace).toEqual(["unlock"]);
  expect(readFileSync(ledger, "utf8")).toBe("corrupt ledger");
});

it("scans an abandoned intent without process identity after the spawn spacing wait", async () => {
  const f = fixture();
  const intent = f.oldLease(false, 0);
  expect(retireSharedSlotLease(f.options.dataDir, { ...intent, state: "intent" }, 500)).toBe(true);
  vi.mocked(f.launch.lock).mockReturnValue({
    ownershipExisted: true,
    assertCurrent: () => {},
    unlock: () => {
      f.trace.push("unlock");
    },
  });
  let scanEvidence: unknown;
  let waited = false;
  vi.mocked(f.launch.scanOwnership).mockImplementation(() => {
    waited = vi.mocked(f.launch.wait).mock.lastCall?.[0] === 15_500;
    scanEvidence = readSharedSlotLease(f.options.dataDir, f.options.authBase);
    throw new Error("session-unavailable");
  });
  await expect(f.processOwner.create(f.target("blocked"))).rejects.toMatchObject({
    reason: "session-unavailable",
  });
  expect(f.launch.scanOwnership).toHaveBeenCalledOnce();
  expect(waited).toBe(true);
  expect(f.launch.spawn).not.toHaveBeenCalled();
  expect(scanEvidence).toMatchObject({ leaseEpoch: intent.leaseEpoch, state: "retired" });
  expect(readSharedSlotLease(f.options.dataDir, f.options.authBase)).toEqual(scanEvidence);
});

it("keeps the existing process-identity recovery route without scanning", async () => {
  const f = fixture();
  vi.mocked(f.launch.lock).mockReturnValue({
    ownershipExisted: true,
    assertCurrent: () => {},
    unlock: () => {
      f.trace.push("unlock");
    },
  });
  f.oldLease();
  const reference = await f.processOwner.create(f.target("usual"));
  expect(f.launch.terminate).toHaveBeenCalledOnce();
  expect(f.launch.scanOwnership).not.toHaveBeenCalled();
  await reference.close();
  f.processOwner.retireIfUnused();
  f.exit();
});
