// @vitest-environment node
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { homeSessionGroups, workStoppedByQuit, type HomeSession } from "@agentkib/session-catalog";
import { AntigravityManagedRunner } from "../../../packages/backend/src/agents/antigravity/antigravity-managed-runner";
import { AntigravityAttachmentLifecycle } from "../../../packages/backend/src/agents/antigravity/attachment-lifecycle";
import { Commands } from "../../../packages/backend/src/commands";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import type { NativeSession } from "../../../packages/backend/src/session-store";
import { BackendStore } from "../../../packages/backend/src/store";
import { WebReadRequests } from "../../../packages/backend/src/web-read";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/** An Antigravity ACP session whose runner reports `status`, as the runner's snapshot does. */
function fixture(support: "shallow" | undefined = undefined) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-antigravity-turn-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const store = new BackendStore(path.join(root, "agentkib.db"));
  cleanups.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    "workspace",
    workspace,
    "Fixture",
    "healthy",
    "2026-11-16T00:00:00Z",
  );
  const native: NativeSession = {
    native_ref: randomUUID(),
    agent: "antigravity",
    title: "Synthetic ACP session",
    origin: "interactive",
    created_at: null,
    updated_at: null,
    message_count: 2,
    git_branch: null,
    archived: false,
    sidechain: false,
    availability: "readable",
  };
  store.sessions.sync("workspace", "antigravity", [native]);
  const id = store.sessions.id("antigravity", native.native_ref);
  const environment = {
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: path.join(root, "codex"),
    AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
    ...(support ? { AGENTKIB_ANTIGRAVITY_SUPPORT: support } : {}),
  };
  const commands = new Commands();
  cleanups.push(() => commands.close());
  const readers = new SessionReaders(store.sessions, commands, environment, { profiles: () => [] });
  cleanups.push(() => readers.close());
  vi.spyOn(readers.antigravityWriter, "refusal").mockResolvedValue(null);
  const directory = path.join(root, ".gemini", "antigravity-cli", "conversations");
  const database = path.join(directory, `${native.native_ref}.db`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(database, "Before the first prompt");
  vi.spyOn(readers, "resolve").mockResolvedValue({
    summary: store.sessions.get(id)!,
    native,
    workspace,
  });
  vi.spyOn(readers, "antigravityControlExecutable").mockReturnValue("/synthetic/acp");
  const state = {
    status: "idle",
    reason: null as string | null,
    revision: 0,
    connected: false,
    completedTurnId: null as string | null,
  };
  let onIdle: (() => void) | undefined;
  const register = vi.spyOn(AntigravityAttachmentLifecycle.prototype, "register");
  const publishDeferredAttachment = vi.fn();
  const runner = {
    client: {
      get transportOpen() {
        return state.connected;
      },
    },
    get connected() {
      return state.connected;
    },
    snapshot: () => ({
      executionMode: "acp-managed",
      status: state.status,
      revision: state.revision,
      turnId: state.status === "idle" ? null : "turn",
      completedTurnId: state.completedTurnId,
      sendEnabled: state.status === "idle",
      stopEnabled: state.status !== "idle",
      approvals: [],
      reason: state.reason,
    }),
    confirmedSettings: {},
    publishDeferredAttachment,
    setObservedInput: vi.fn(),
    send: vi.fn(
      async (
        _text: string,
        revision: number,
        beforeDispatch?: () => void,
        reporting?: {
          onNativeTerminal?: (terminal: { rpcId: string; outcome: string; at: number }) => void;
        },
      ) => {
        if (revision !== state.revision) throw new Error("stale Antigravity revision");
        beforeDispatch?.();
        appendFileSync(database, "Native prompt");
        state.completedTurnId = `completed-${state.revision}`;
        state.revision++;
        onIdle?.();
        if (reporting?.onNativeTerminal)
          setTimeout(
            () =>
              reporting.onNativeTerminal?.({
                rpcId: `rpc-${state.revision}`,
                outcome: "completed",
                at: Date.now(),
              }),
            0,
          );
      },
    ),
    close: () => {
      state.connected = false;
    },
    retirementRefusal: () => undefined,
  } as unknown as AntigravityManagedRunner;
  const connect = vi
    .spyOn(AntigravityManagedRunner, "connect")
    .mockImplementation(
      async (
        _executable,
        _workspace,
        _nativeId,
        _env,
        _publish,
        _recover,
        initialRevision = 0,
        _observe,
        options,
      ) => {
        onIdle = options?.onIdle;
        Object.assign(state, {
          connected: true,
          status: "idle",
          reason: null,
          revision: initialRevision,
        });
        return runner;
      },
    );
  const web = new WebReadRequests(store, readers, root, () => 0n, environment);
  cleanups.push(() => web.closeAsync());
  const row = async () =>
    (
      (await web.request({ operation: "catalog" })) as {
        sessions: Array<HomeSession & { continuation?: Record<string, unknown> }>;
      }
    ).sessions.find((session) => session.id === id)!;
  const live = async () =>
    (await web.request({
      operation: "live",
      sessionId: id,
      experimentalEnabled: true,
    })) as { runtimeBootId: string; revision: number };
  return {
    web,
    id,
    state,
    row,
    connect,
    live,
    root,
    database,
    publishDeferredAttachment,
    register,
    sendNative: runner.send,
  };
}

describe("Antigravity sessions run by AgentKib", () => {
  it("keeps a newer revision when a disconnected transport is prepared by a subsequent send", async () => {
    const f = fixture();
    const first = await f.live();
    await f.web.managedControl({
      operation: "send",
      sessionId: f.id,
      requestId: randomUUID(),
      runtimeBootId: first.runtimeBootId,
      expectedRevision: first.revision,
      experimentalEnabled: true,
      text: "First message",
    });
    const previous = await f.live();
    Object.assign(f.state, { connected: false, status: "failed", revision: previous.revision + 1 });
    const inactive = await f.live();
    expect(inactive).toMatchObject({ status: "idle", sendEnabled: true });
    expect(inactive.revision).toBeGreaterThan(f.state.revision);
    const send = (revision: number) =>
      f.web.managedControl({
        operation: "send",
        sessionId: f.id,
        requestId: randomUUID(),
        runtimeBootId: inactive.runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "A subsequent message",
      });
    expect(f.connect).toHaveBeenCalledOnce();
    await expect(send(previous.revision)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "stale-or-disabled-control",
    });
    expect(f.connect).toHaveBeenCalledOnce();
    await expect(send(inactive.revision)).resolves.toMatchObject({ accepted: true });
    expect(f.connect).toHaveBeenCalledTimes(2);
    expect(f.publishDeferredAttachment).toHaveBeenCalledTimes(2);
    for (const [index, order] of f.publishDeferredAttachment.mock.invocationCallOrder.entries()) {
      expect(f.connect.mock.calls[index]?.[8]).toMatchObject({ deferAttachmentEvents: true });
      expect(f.register.mock.calls[index]?.[0]).toBe(f.id);
      expect(f.register.mock.invocationCallOrder[index]).toBeLessThan(order);
      expect(order).toBeLessThan(f.sendNative.mock.invocationCallOrder[index]!);
    }
    expect((await f.live()).revision).toBeGreaterThan(inactive.revision);
  });

  it("reuses the CLI after its own writes and reloads before sending on a changed idle baseline", async () => {
    const f = fixture();
    const send = (runtimeBootId: string, revision: number, requestId: string) =>
      f.web.managedControl({
        operation: "send",
        sessionId: f.id,
        requestId,
        runtimeBootId,
        expectedRevision: revision,
        experimentalEnabled: true,
        text: "Independent message",
      });
    const first = await f.live();
    const requestId = randomUUID();
    const response = await send(first.runtimeBootId, first.revision, requestId);
    expect(response).toMatchObject({ accepted: true });
    await expect(send(first.runtimeBootId, first.revision, requestId)).resolves.toMatchObject({
      accepted: false,
      completed: false,
      controlOutcome: "unknown",
      requestId,
    });
    expect(f.connect).toHaveBeenCalledOnce();
    const next = await f.live();
    expect(next.revision).toBe(first.revision + 1);
    await expect(send(next.runtimeBootId, next.revision, randomUUID())).resolves.toMatchObject({
      accepted: true,
    });
    expect(f.connect).toHaveBeenCalledOnce();
    expect(f.sendNative).toHaveBeenCalledTimes(2);

    appendFileSync(`${f.database}-wal`, "An idle native WAL write");
    const afterWrite = await f.live();
    await expect(
      send(afterWrite.runtimeBootId, afterWrite.revision, randomUUID()),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.connect).toHaveBeenCalledTimes(2);
    expect(f.sendNative).toHaveBeenCalledTimes(3);
    expect((await f.live()).revision).toBeGreaterThan(afterWrite.revision);
  });

  it("blocks controls on cached and disconnected transports while an original receipt is unknown", async () => {
    const f = fixture();
    const first = await f.live();
    await f.web.managedControl({
      operation: "send",
      sessionId: f.id,
      requestId: randomUUID(),
      runtimeBootId: first.runtimeBootId,
      expectedRevision: first.revision,
      experimentalEnabled: true,
      text: "First message",
    });
    const requestId = randomUUID();
    claimManagedCommand(f.root, requestId, f.id, "unknown-message", "fixture", {
      operation: "send",
      executionMode: "antigravity-acp-managed",
    });
    dispatchManagedCommand(f.root, requestId);
    for (const connected of [true, false]) {
      f.state.connected = connected;
      const live = await f.live();
      expect(live).toMatchObject({
        status: "outcome-unknown",
        sendEnabled: false,
        stopEnabled: false,
      });
      await expect(
        f.web.managedControl({
          operation: "send",
          sessionId: f.id,
          requestId: randomUUID(),
          runtimeBootId: live.runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          text: "Must not dispatch",
        }),
      ).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "control-outcome-unconfirmed",
      });
    }
    expect(f.connect).toHaveBeenCalledOnce();
    expect(f.sendNative).toHaveBeenCalledOnce();
  });

  it("show a running turn and a permission it waits for in the catalog, as Devin's do", async () => {
    const f = fixture();
    // Before AgentKib holds a runner the row says nothing about a turn.
    expect((await f.row()).continuation).toBeUndefined();
    const live = (await f.web.request({
      operation: "live",
      sessionId: f.id,
      experimentalEnabled: true,
    })) as { runtimeBootId: string; revision: number };
    expect((await f.row()).continuation).toBeUndefined();
    expect(f.connect).not.toHaveBeenCalled();
    await f.web.managedControl({
      operation: "send",
      sessionId: f.id,
      requestId: randomUUID(),
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "Continue the original session",
    });
    expect(f.connect).toHaveBeenCalledOnce();
    expect((await f.row()).continuation).toEqual({
      status: "idle",
      executionLocation: "agentkib",
      ownershipReason: null,
      reason: null,
    });
    f.state.status = "running";
    const running = await f.row();
    expect(running.continuation).toMatchObject({
      status: "running",
      executionLocation: "agentkib",
    });
    expect(homeSessionGroups([running]).running).toHaveLength(1);
    // Quitting AgentKib ends the ACP process its turn runs in.
    expect(workStoppedByQuit([running]).map((session) => session.id)).toEqual([f.id]);
    f.state.status = "waiting-approval";
    const waiting = await f.row();
    expect(homeSessionGroups([waiting]).needsYou).toEqual([{ session: waiting, need: "approval" }]);
    expect(workStoppedByQuit([waiting])).toHaveLength(1);
    f.state.reason = "interaction-not-actionable";
    const blocked = await f.row();
    expect(blocked.continuation?.reason).toBe("interaction-not-actionable");
    expect(homeSessionGroups([blocked]).needsYou).toEqual([]);
    expect(homeSessionGroups([blocked]).approvalUnavailable).toEqual([blocked]);
    f.state.reason = null;
    f.state.status = "outcome-unknown";
    const unconfirmed = await f.row();
    const groups = homeSessionGroups([unconfirmed]);
    expect(groups.needsYou).toEqual([]);
    expect(groups.unconfirmed).toEqual([unconfirmed]);
    f.state.status = "idle";
    expect(workStoppedByQuit([await f.row()])).toEqual([]);
  });
});

it("keeps shallow catalog rows fenced without a live same-source runner", async () => {
  const f = fixture("shallow");
  const environment = {
    HOME: f.root,
    AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
    AGENTKIB_ANTIGRAVITY_SUPPORT: "shallow",
  };
  // The fixture's web instance intentionally remains the real catalog entry point. The shallow
  // provider must not turn the indexed row into a writable continuation without an owned runner.
  const commands = new Commands();
  const readers = new SessionReaders(f.web.store.sessions, commands, environment, {
    profiles: () => [],
  });
  const web = new WebReadRequests(f.web.store, readers, f.root, () => 0n, environment);
  try {
    const catalog = (await web.request({ operation: "catalog" })) as {
      sessions: Array<{ id: string; continuation?: Record<string, unknown> }>;
    };
    const row = catalog.sessions.find((session) => session.id === f.id);
    expect(row?.continuation).toMatchObject({
      status: "unsupported",
      executionLocation: null,
      reason: "session-unavailable",
    });
    expect(f.connect).not.toHaveBeenCalled();
    expect(f.sendNative).not.toHaveBeenCalled();
  } finally {
    await web.closeAsync();
    readers.close();
    commands.close();
  }
});

it("projects a shallow same-process continuation without probing ACP", async () => {
  const f = fixture("shallow");
  const live = await f.live();
  const firstRequest = randomUUID();
  await f.web.managedControl({
    operation: "send",
    sessionId: f.id,
    requestId: firstRequest,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    deviceId: "fixture-device",
    experimentalEnabled: true,
    text: "Same process",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect((await f.row()).continuation).toMatchObject({
    status: "idle",
    executionLocation: "agentkib",
    reason: null,
  });
  const next = await f.live();
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: f.id,
      requestId: randomUUID(),
      deviceId: "fixture-device",
      runtimeBootId: next.runtimeBootId,
      expectedRevision: next.revision,
      experimentalEnabled: true,
      text: "Same process follow-up",
    }),
  ).resolves.toMatchObject({ accepted: true });
  expect(f.connect).toHaveBeenCalledOnce();
  expect(f.sendNative).toHaveBeenCalledTimes(2);
});

it("rejects a shallow continuation after an accepted incomplete receipt", async () => {
  const f = fixture("shallow");
  const live = await f.live();
  const first = randomUUID();
  await f.web.managedControl({
    operation: "send",
    sessionId: f.id,
    requestId: first,
    deviceId: "fixture-device",
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "First turn",
  });
  const ledger = openManagedLedger(f.root, true)!;
  try {
    ledger.prepare("UPDATE managed_commands SET result=? WHERE request_id=?").run(
      JSON.stringify({
        accepted: true,
        completed: false,
        controlOutcome: "accepted",
        requestId: first,
        sessionId: f.id,
        runtimeBootId: live.runtimeBootId,
      }),
      first,
    );
  } finally {
    ledger.close();
  }
  const next = await f.live();
  const before = f.sendNative.mock.calls.length;
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: f.id,
      requestId: randomUUID(),
      deviceId: "fixture-device",
      runtimeBootId: next.runtimeBootId,
      expectedRevision: next.revision,
      experimentalEnabled: true,
      text: "Must wait for terminal state",
    }),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "control-outcome-unconfirmed",
  });
  expect(f.sendNative).toHaveBeenCalledTimes(before);
});

it("rejects a forged legacy receipt without a complete terminal identity", async () => {
  const f = fixture("shallow");
  const live = await f.live();
  const requestId = randomUUID();
  await f.web.managedControl({
    operation: "send",
    sessionId: f.id,
    requestId,
    deviceId: "fixture-device",
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "legacy seed",
  });
  const ledger = openManagedLedger(f.root, true)!;
  try {
    ledger.prepare("UPDATE managed_commands SET result=? WHERE request_id=?").run(
      JSON.stringify({
        accepted: true,
        completed: true,
        completionObserved: true,
        controlOutcome: "accepted",
        operation: "settings",
        runtimeBootId: "forged-runtime",
        workspaceId: "forged-workspace",
        nativeId: "forged-native",
      }),
      requestId,
    );
  } finally {
    ledger.close();
  }
  const next = await f.live();
  const before = f.sendNative.mock.calls.length;
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: f.id,
      requestId: randomUUID(),
      deviceId: "fixture-device",
      runtimeBootId: next.runtimeBootId,
      expectedRevision: next.revision,
      experimentalEnabled: true,
      text: "must remain fenced",
    }),
  ).resolves.toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
  expect(f.sendNative).toHaveBeenCalledTimes(before);
});

it("does not grant continuation from a forged synthetic create receipt", async () => {
  const f = fixture("shallow");
  const live = await f.live();
  const first = randomUUID();
  await f.web.managedControl({
    operation: "send",
    sessionId: f.id,
    requestId: first,
    deviceId: "fixture-device",
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "Seed real turn",
  });
  const ledger = openManagedLedger(f.root, true)!;
  const forgedRequest = randomUUID();
  try {
    claimManagedCommand(
      f.root,
      forgedRequest,
      `antigravity-create:${forgedRequest}`,
      "forged-create-fingerprint",
      "attacker-device",
      {
        operation: "create",
        nativeId: f.id,
        workspaceId: "workspace",
        runtimeBootId: live.runtimeBootId,
        executionMode: "antigravity-acp-managed",
      },
    );
    dispatchManagedCommand(f.root, forgedRequest);
    ledger.prepare("UPDATE managed_commands SET phase='resolved',result=? WHERE request_id=?").run(
      JSON.stringify({
        accepted: true,
        completed: true,
        controlOutcome: "accepted",
        requestId: forgedRequest,
        sessionId: f.id,
        nativeId: f.id,
      }),
      forgedRequest,
    );
  } finally {
    ledger.close();
  }
  const next = await f.live();
  const before = f.sendNative.mock.calls.length;
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: f.id,
      requestId: randomUUID(),
      deviceId: "attacker-device",
      runtimeBootId: next.runtimeBootId,
      expectedRevision: next.revision,
      experimentalEnabled: true,
      text: "Must remain fenced",
    }),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "control-outcome-unconfirmed",
  });
  expect(f.sendNative).toHaveBeenCalledTimes(before);
});

it("rejects a shallow continuation while the previous turn is still in flight", async () => {
  const f = fixture("shallow");
  const live = await f.live();
  await f.web.managedControl({
    operation: "send",
    sessionId: f.id,
    requestId: randomUUID(),
    deviceId: "fixture-device",
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "First turn",
  });
  f.state.status = "running";
  f.state.completedTurnId = null;
  const next = await f.live();
  const before = f.sendNative.mock.calls.length;
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: f.id,
      requestId: randomUUID(),
      deviceId: "fixture-device",
      runtimeBootId: next.runtimeBootId,
      expectedRevision: next.revision,
      experimentalEnabled: true,
      text: "Must wait for terminal state",
    }),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
  });
  expect(f.sendNative).toHaveBeenCalledTimes(before);
});

it("fences a shallow continuation after the physical source changes", async () => {
  const f = fixture("shallow");
  const live = await f.live();
  const first = randomUUID();
  await f.web.managedControl({
    operation: "send",
    sessionId: f.id,
    requestId: first,
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    deviceId: "fixture-device",
    experimentalEnabled: true,
    text: "First committed turn",
  });
  appendFileSync(`${f.database}-wal`, "external writer");
  const next = await f.live();
  const before = f.sendNative.mock.calls.length;
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: f.id,
      requestId: randomUUID(),
      deviceId: "fixture-device",
      runtimeBootId: next.runtimeBootId,
      expectedRevision: next.revision,
      experimentalEnabled: true,
      text: "Must remain fenced",
    }),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-open-elsewhere",
  });
  expect(f.sendNative).toHaveBeenCalledTimes(before);
});

it("refuses a shallow send after an unknown prior receipt", async () => {
  const f = fixture("shallow");
  const live = await f.live();
  await f.web.managedControl({
    operation: "send",
    sessionId: f.id,
    requestId: randomUUID(),
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "Before unknown",
  });
  const requestId = randomUUID();
  claimManagedCommand(f.root, requestId, f.id, "unknown-message", "fixture", {
    operation: "send",
    executionMode: "antigravity-acp-managed",
  });
  dispatchManagedCommand(f.root, requestId);
  const next = await f.live();
  const before = f.sendNative.mock.calls.length;
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: f.id,
      requestId: randomUUID(),
      runtimeBootId: next.runtimeBootId,
      expectedRevision: next.revision,
      experimentalEnabled: true,
      text: "Must not replay",
    }),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "control-outcome-unconfirmed",
  });
  expect(f.sendNative).toHaveBeenCalledTimes(before);
});

it("rejects a shallow continuation with a changed runtime or device", async () => {
  const f = fixture("shallow");
  const live = await f.live();
  await f.web.managedControl({
    operation: "send",
    sessionId: f.id,
    requestId: randomUUID(),
    deviceId: "fixture-device",
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "First turn",
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const next = await f.live();
  const before = f.sendNative.mock.calls.length;
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: f.id,
      requestId: randomUUID(),
      runtimeBootId: "different-runtime",
      expectedRevision: next.revision,
      experimentalEnabled: true,
      text: "Must remain fenced",
    }),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "stale-or-disabled-control",
  });
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: f.id,
      requestId: randomUUID(),
      deviceId: "other-device",
      runtimeBootId: next.runtimeBootId,
      expectedRevision: next.revision,
      experimentalEnabled: true,
      text: "Must remain fenced",
    }),
  ).resolves.toMatchObject({
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "session-unavailable",
  });
  expect(f.sendNative).toHaveBeenCalledTimes(before);
});

it("keeps a shallow unknown receipt fenced in the catalog", async () => {
  const f = fixture("shallow");
  const live = await f.live();
  await f.web.managedControl({
    operation: "send",
    sessionId: f.id,
    requestId: randomUUID(),
    runtimeBootId: live.runtimeBootId,
    expectedRevision: live.revision,
    experimentalEnabled: true,
    text: "Before unknown",
  });
  const requestId = randomUUID();
  claimManagedCommand(f.root, requestId, f.id, "unknown-message", "fixture", {
    operation: "send",
    executionMode: "antigravity-acp-managed",
  });
  dispatchManagedCommand(f.root, requestId);
  expect((await f.row()).continuation).toMatchObject({
    status: "outcome-unknown",
    executionLocation: null,
    reason: "control-outcome-unconfirmed",
  });
  expect(f.sendNative).toHaveBeenCalledOnce();
});
