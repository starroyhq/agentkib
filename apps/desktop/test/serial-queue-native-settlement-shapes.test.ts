// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import type {
  ClaudeHostState,
  ClaudeHostWork,
} from "../../../packages/backend/src/agents/claude/claude-host-state-record";
import * as queueStore from "../../../packages/backend/src/sessions/queue-store-commit";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { holdUsageLimit } from "../../../packages/backend/src/usage-limit";

const sessionId = "indexed-session";
const workspaceId = "workspace";
const deviceId = "test-device";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "ak-native-settlement-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const bootId = "boot";
  const nativeCalls: string[] = [];
  const send = vi.fn<ConstructorParameters<typeof SerialSessionQueue>[4]>(
    async (request, beforeNativeDispatch) => {
      beforeNativeDispatch();
      nativeCalls.push(String(request.requestId));
      return { accepted: true };
    },
  );
  const reconcile =
    vi.fn<NonNullable<ConstructorParameters<typeof SerialSessionQueue>[7]>["reconcile"]>();
  const queue = new SerialSessionQueue(
    directory,
    bootId,
    () => ({ agent: "codex", workspaceId, nativeId: "native" }),
    async () => ({
      sessionId,
      workspaceId,
      runtimeBootId: bootId,
      status: "idle",
      sendEnabled: true,
      revision: 4,
    }),
    send,
    undefined,
    undefined,
    { reconcile },
  );
  const scope = queue.scope(sessionId)!;
  for (const text of ["First", "Second"]) {
    await expect(
      queue.control({
        operation: "queue-add",
        sessionId,
        requestId: randomUUID(),
        deviceId,
        expectedRevision: 4,
        runtimeBootId: bootId,
        experimentalEnabled: true,
        text,
      }),
    ).resolves.toMatchObject({ accepted: true });
  }
  const [status] = await queue.scheduleList();
  const { itemId, requestId } = status!.next!;
  const request = {
    sessionId,
    requestId,
    itemId,
    deviceId,
    runtimeBootId: bootId,
    expectedRevision: status!.revision,
  };
  const permit = await queue.schedule({ ...request, operation: "schedule-prepare" });
  const dispatch = () =>
    queue.schedule({ ...request, operation: "schedule-dispatch", permitId: permit.permitId });
  const read = () => {
    const database = new DatabaseSync(managedLedgerPath(directory), { readOnly: true });
    try {
      const record = database
        .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
        .get(scope.key)?.record;
      if (typeof record !== "string") throw new Error("Missing fixture queue");
      return {
        record,
        state: JSON.parse(record) as ClaudeHostState,
        commands: database.prepare("SELECT * FROM managed_commands ORDER BY request_id").all(),
      };
    } finally {
      database.close();
    }
  };
  return { queue, reconcile, send, request, nativeCalls, dispatch, read };
}

const paths = [
  {
    path: "accepted reply",
    action: "settle-codex",
    status: "succeeded",
    writes: 1,
    recovered: false,
  },
  { path: "live refusal", action: "settle-codex", status: "pending", writes: 0, recovered: false },
  {
    path: "reconciled start",
    action: "settle-codex",
    status: "succeeded",
    writes: 1,
    recovered: true,
  },
  {
    path: "reconciled disappearance",
    action: "retire",
    status: "cancelled",
    writes: 1,
    recovered: true,
  },
] as const;

const variants = [
  { delta: "exact", change: () => {} },
  {
    delta: "rewrites the dispatched time",
    change: (item: ClaudeHostWork) => {
      item.dispatchedAt = (item.dispatchedAt ?? 0) + 5_000;
    },
  },
  {
    delta: "invents usage",
    change: (item: ClaudeHostWork) => {
      item.usage = { input_tokens: 23 };
    },
  },
  {
    delta: "attests usage accounting",
    change: (item: ClaudeHostWork) => {
      item.usageAccounted = true;
    },
  },
  {
    delta: "inverts the uncertainty flag",
    change: (item: ClaudeHostWork) => {
      if (item.outcomeUnconfirmed) delete item.outcomeUnconfirmed;
      else item.outcomeUnconfirmed = true;
    },
  },
  {
    delta: "introduces a quota hold",
    change: (item: ClaudeHostWork, state: ClaudeHostState) => {
      state.usageLimit = holdUsageLimit(
        "codex",
        { kind: "quota", resetsAt: null, scope: null, message: "fixture quota" },
        { bootId: state.bootId, deviceId: item.deviceId },
      );
    },
  },
] as const;

const terminalDeltas = [
  {
    delta: "drops the dispatched time",
    change: (item: ClaudeHostWork) => {
      delete item.dispatchedAt;
    },
  },
  {
    delta: "omits the settled origin",
    change: (item: ClaudeHostWork, state: ClaudeHostState) => {
      state.settledRequests = state.settledRequests.filter(
        (request) => request !== item.originRequestId,
      );
    },
  },
] as const;
const mismatchedTerminal = {
  delta: "substitutes cancellation for acceptance",
  change: (item: ClaudeHostWork) => {
    item.status = "cancelled";
  },
} as const;

const shapes = paths.flatMap((path) => {
  const deltas = [
    ...variants,
    ...(path.status === "pending" ? [] : terminalDeltas),
    ...(path.status === "succeeded" ? [mismatchedTerminal] : []),
  ];
  return deltas.map((variant) => ({ ...path, ...variant }));
});

it.each(shapes)(
  "binds the native queue settlement: $path / $delta",
  async ({ path, action, status, writes, recovered, delta, change }) => {
    const f = await fixture();
    const { itemId, requestId } = f.request;
    if (path === "live refusal") {
      f.send.mockImplementationOnce(async (_request, before) => {
        before();
        return { accepted: false, controlOutcome: "not-dispatched", reason: "session-busy" };
      });
    }
    if (recovered) {
      f.send.mockImplementationOnce(async (_request, before) => {
        before();
        f.nativeCalls.push(requestId);
        throw new Error("missing native response");
      });
      await expect(f.dispatch()).resolves.toMatchObject({ controlOutcome: "unknown" });
      expect(f.read().state.work[0]).toMatchObject({ id: itemId, requestId, status: "unknown" });
      f.reconcile.mockResolvedValueOnce(
        path === "reconciled start"
          ? { outcome: "accepted", turnId: "observed-turn" }
          : { outcome: "retired-unconfirmed" },
      );
    }
    const begin = queueStore.beginQueueStoreCommit;
    let prior: ReturnType<typeof f.read> | undefined;
    let exact: ClaudeHostState | undefined;
    let altered: ClaudeHostState | undefined;
    let refusal: unknown;
    const spy = vi.spyOn(queueStore, "beginQueueStoreCommit").mockImplementation((...args) => {
      const commit = begin(...args);
      return {
        ...commit,
        stage(state, intent) {
          if (intent?.action !== action || intent.itemId !== itemId)
            return commit.stage(state, intent);
          expect(prior).toBeUndefined();
          prior = f.read();
          exact = structuredClone(state);
          const item = state.work.find(({ id }) => id === itemId);
          if (!item) throw new Error("Missing fixture target");
          change(item, state);
          if (delta !== "exact") expect(state).not.toEqual(exact);
          altered = structuredClone(state);
          commit.stage(state, intent);
        },
      };
    });
    try {
      const invoke = recovered ? () => f.queue.scheduleList() : f.dispatch;
      try {
        await invoke();
      } catch (error) {
        refusal = error;
      }
    } finally {
      spy.mockRestore();
    }
    if (!prior || !exact || !altered) throw new Error("Did not reach the native settlement sink");
    expect(f.nativeCalls).toEqual(writes ? [requestId] : []);
    if (delta !== "exact") {
      expect(f.read().state).not.toEqual(altered);
      expect(f.read()).toEqual(prior);
      if (!recovered)
        expect(refusal).toMatchObject({
          message: expect.stringMatching(/control-outcome-unconfirmed|transition-permit-mismatch/),
        });
      return;
    }
    expect(refusal).toBeUndefined();
    expect(f.read().state).toEqual(exact);
    expect(f.read().commands).toEqual(prior.commands);
    const [item, sibling] = f.read().state.work;
    expect(item).toMatchObject({ id: itemId, status, usage: null });
    expect(sibling).toEqual(prior.state.work[1]);
    if (path === "live refusal") {
      expect(item?.requestId).not.toBe(requestId);
      expect(item?.dispatchedAt).toBeUndefined();
      expect(item?.input).toBe("First");
    } else {
      expect(item?.requestId).toBe(requestId);
      expect(item?.dispatchedAt).toBe(prior.state.work[0]!.dispatchedAt);
      expect(item?.input).toBe("");
    }
    expect(item?.outcomeUnconfirmed).toBe(path === "reconciled disappearance" ? true : undefined);
  },
);
