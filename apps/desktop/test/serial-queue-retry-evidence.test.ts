// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import {
  defaultLeadScope,
  LeadRegistry,
} from "../../../packages/backend/src/orchestration-registry";
import { observeScheduledPreflightRefusal } from "../../../packages/backend/src/sessions/control-claim-observation";
import {
  controlReceiptFingerprint,
  stableJson,
} from "../../../packages/backend/src/sessions/control-fingerprint";
import {
  serialQueueExecutionModes,
  type SerialQueueTarget,
} from "../../../packages/backend/src/sessions/serial-queue-requests";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { WorkerDispatchLedger } from "../../../packages/backend/src/orchestration/worker-dispatch-ledger";
import { acceptScheduledFixture } from "./fixtures/persist-scheduled-claim";

const sessionId = "retry-session";
const deviceId = "device-a";
const workspaceId = "workspace";
const runtimeBootId = "runtime-boot";
const providers = { quota: "devin", inbox: "deepseek-harness" } as const;

async function fixture(agent: SerialQueueTarget["agent"]) {
  const dataDir = await mkdtemp(join(tmpdir(), "ak-retry-evidence-"));
  onTestFinished(() => rm(dataDir, { force: true, recursive: true }));
  let live: Record<string, unknown> = {
    sessionId,
    workspaceId,
    runtimeBootId,
    status: "idle",
    sendEnabled: true,
    queuedCount: 0,
    revision: 4,
    executionMode: serialQueueExecutionModes[agent],
  };
  const writes: string[] = [];
  const send = vi.fn<ConstructorParameters<typeof SerialSessionQueue>[4]>(async (request, before) =>
    acceptScheduledFixture(
      dataDir,
      request,
      workspaceId,
      serialQueueExecutionModes[agent],
      before,
      () => writes.push(String(request.text)),
    ),
  );
  const open = (boot = runtimeBootId) =>
    new SerialSessionQueue(
      dataDir,
      boot,
      () => ({ agent, workspaceId, nativeId: "native" }),
      async () => ({ ...live, runtimeBootId: boot }),
      send,
    );
  const queue = open();
  const key = queue.scope(sessionId)!.key;
  const command = (
    queue: SerialSessionQueue,
    operation: string,
    fields: Record<string, unknown> = {},
  ) => ({
    sessionId,
    deviceId,
    requestId: randomUUID(),
    runtimeBootId: queue.bootId,
    expectedRevision: Number(live.revision),
    experimentalEnabled: true,
    operation,
    ...fields,
  });
  const add = async (text: string) => {
    const reply = await queue.control(command(queue, "queue-add", { text }));
    expect(reply).toMatchObject({ accepted: true });
    return String((reply.queuedSubmission as { id: string }).id);
  };
  const headId = await add("Head waiting");
  const pending = (owner = queue) => owner.stateStore.next(key);
  const next = async (owner = queue) => (await owner.scheduleList())[0]?.next;
  const prepare = async (owner = queue) => {
    const item = pending(owner);
    if (!item) throw new Error("No locally pending fixture target");
    const request = {
      sessionId,
      deviceId,
      runtimeBootId: owner.bootId,
      requestId: item.requestId,
      itemId: item.id,
      expectedRevision: Number(live.revision),
    };
    const offer = await owner.schedule({ ...request, operation: "schedule-prepare" });
    return {
      request,
      offer,
      dispatch: () =>
        owner.schedule({ ...request, operation: "schedule-dispatch", permitId: offer.permitId }),
    };
  };
  const persisted = () => {
    const database = openManagedLedger(dataDir)!;
    try {
      return {
        queue: database.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(key)
          ?.record,
        receipts: database.prepare("SELECT * FROM managed_commands ORDER BY request_id").all(),
      };
    } finally {
      database.close();
    }
  };
  return {
    add,
    command,
    dataDir,
    headId,
    next,
    open,
    pending,
    persisted,
    prepare,
    queue,
    send,
    writes,
    live: (patch: Record<string, unknown>) => {
      live = { ...live, ...patch };
      if (live.queuedCount === undefined) delete live.queuedCount;
    },
  };
}

const limited = { usageLimit: { manual: "reset-unknown" } };

it.each(["queue-add", "send"] as const)(
  "M4 personal %s grants a same-revision retry only for new admission",
  async (operation) => {
    const f = await fixture(providers.quota);
    f.live(limited);
    const { queue } = f;
    const request = f.command(queue, operation, { text: "New personal intent" });
    const enqueue = (owner = queue) => {
      if (operation === "queue-add") return owner.control(request);
      const send = { ...request, operation: "send" as const };
      return owner.tryQueueAcpSend(
        send as Parameters<SerialSessionQueue["tryQueueAcpSend"]>[0],
        controlReceiptFingerprint(stableJson(send)),
      );
    };
    const first = await enqueue();
    expect(first).toMatchObject({ accepted: true });
    expect(f.pending()?.id).toBe(f.headId);
    expect(await f.next()).toMatchObject({ itemId: f.headId });

    const before = f.persisted();
    const secondOwner = f.open();
    expect(f.pending(secondOwner)?.id).toBe(f.headId);
    expect(await enqueue(secondOwner)).toEqual(first);
    expect(await f.next(secondOwner)).toBeNull();
    await expect(f.prepare(secondOwner)).rejects.toThrow("session-busy");
    expect(f.persisted()).toEqual(before);
    expect(f.writes).toEqual([]);

    const prepared = await f.prepare();
    expect(prepared.offer).toMatchObject({ accepted: true });
    expect(await prepared.dispatch()).toMatchObject({ accepted: true, scheduleNative: true });
    expect(f.writes).toEqual(["Head waiting"]);
    expect(f.pending()?.id).not.toBe(f.headId);
    expect(f.pending()?.input).toBe("New personal intent");
    expect(await f.next()).toBeNull();
    await expect(f.prepare()).rejects.toThrow("session-busy");
    expect(await enqueue()).toEqual(first);
    expect(await f.next()).toBeNull();
    expect(f.send).toHaveBeenCalledTimes(1);

    const restarted = f.open("next-boot");
    expect(await restarted.control(f.command(restarted, "queue-resume"))).toMatchObject({
      accepted: true,
    });
    expect(f.pending(restarted)?.input).toBe("New personal intent");
    expect(await f.next(restarted)).toBeNull();
    const fresh = await restarted.control(
      f.command(restarted, "queue-add", { text: "Post-restart intent" }),
    );
    expect(fresh).toMatchObject({ accepted: true });
    expect(await (await f.prepare(restarted)).dispatch()).toMatchObject({ accepted: true });
    expect(f.writes).toEqual(["Head waiting", "New personal intent"]);
  },
);

it.each(["delegated", "report"] as const)(
  "M4 %s admission does not create a personal quota retry",
  async (origin) => {
    const f = await fixture(providers.quota);
    f.live(limited);
    const delegated = origin === "delegated";
    const registry = new LeadRegistry(f.dataDir, f.queue.bootId);
    const leadId = delegated ? "project-lead" : sessionId;
    const createdAt = "2026-12-24T00:00:00.000Z";
    registry.create({
      sessionId: leadId,
      deviceId,
      createdAt,
      paused: false,
      reason: null,
      scope: defaultLeadScope([workspaceId]),
    });
    const request = f.command(f.queue, "queue-add", { text: "Assigned intent" });
    if (delegated) {
      const laneId = randomUUID();
      const worker = {
        id: laneId,
        sessionId,
        name: "worker",
        agent: providers.quota,
        workspaceId,
        policyId: null,
        title: null,
        createdAt,
        reportedTurns: [],
        lastReport: null,
      } as const;
      registry.registerWorkers(leadId, () => [worker], null);
      const lead = registry.get(leadId)!;
      const ledger = new WorkerDispatchLedger(registry, vi.fn());
      onTestFinished(() => ledger.close());
      const remember = ledger.registerTask(
        lead,
        worker,
        request as { requestId: string; operation: "queue-add"; text: string },
        undefined,
        String(request.text).length,
        undefined,
      );
      expect(remember).toBeDefined();
      remember!();
    }
    const report = delegated ? undefined : { beforeDispatch() {}, canQueueReport: () => true };
    expect(await f.queue.control(request, delegated, report)).toMatchObject({ accepted: true });
    expect(f.pending()?.id).toBe(f.headId);
    expect(f.queue.list(sessionId).data.map(({ text }) => text)).toEqual([
      "Head waiting",
      "Assigned intent",
    ]);
    expect(await f.next()).toBeNull();
    await expect(f.prepare()).rejects.toThrow("session-busy");
    expect(f.writes).toEqual([]);
  },
);

const nativeCounts = [
  { count: "zero", queuedCount: 0 },
  { count: "nonzero", queuedCount: 1 },
  { count: "absent", queuedCount: undefined },
] as const;

it.each(nativeCounts)(
  "M4 lists and prepares DSH host work for native count $count",
  async ({ count, queuedCount }) => {
    const f = await fixture(providers.inbox);
    f.live({ queuedCount });
    const allowed = count === "zero";
    expect(f.pending()?.id).toBe(f.headId);
    if (allowed) expect(await f.next()).toMatchObject({ itemId: f.headId });
    else expect(await f.next()).toBeNull();
    const before = f.persisted();
    const prepared = await f.prepare();
    if (allowed) {
      expect(prepared.offer).toMatchObject({ accepted: true });
      expect(await prepared.dispatch()).toMatchObject({ accepted: true, scheduleNative: true });
      expect(f.writes).toEqual(["Head waiting"]);
    } else {
      expect(prepared.offer).toMatchObject({
        controlOutcome: "not-dispatched",
        reason: REMOTE_ERROR_CODES.workerBusy,
      });
      expect(f.persisted()).toEqual(before);
      expect(f.writes).toEqual([]);
      expect(f.send).not.toHaveBeenCalled();
    }
  },
);

it.each(nativeCounts)(
  "M4 rechecks DSH native count $count after preparation",
  async ({ count, queuedCount }) => {
    const f = await fixture(providers.inbox);
    const before = f.persisted();
    const prepared = await f.prepare();
    expect(prepared.offer).toMatchObject({ accepted: true });
    f.live({ queuedCount });
    const result = await prepared.dispatch();
    if (count === "zero") {
      expect(result).toMatchObject({ accepted: true, scheduleNative: true });
      expect(f.writes).toEqual(["Head waiting"]);
    } else {
      expect(f.writes).toEqual([]);
      expect(result).toMatchObject({
        controlOutcome: "not-dispatched",
        reason: REMOTE_ERROR_CODES.workerBusy,
      });
      expect(f.send).not.toHaveBeenCalled();
      expect(f.pending()).toMatchObject({ id: f.headId, requestId: prepared.request.requestId });
      expect(f.persisted().receipts).toEqual(before.receipts);
      expect(await f.next()).toBeNull();
      f.live({ queuedCount: 0 });
      const renewed = await f.prepare();
      expect(renewed.offer.permitId).not.toBe(prepared.offer.permitId);
      expect(renewed.request.requestId).toBe(prepared.request.requestId);
      expect(await renewed.dispatch()).toMatchObject({ accepted: true, scheduleNative: true });
      expect(f.writes).toEqual(["Head waiting"]);
    }
  },
);

it("M4 leaves an already handed-off DSH permit to the native inbox gate", async () => {
  const f = await fixture(providers.inbox);
  await f.add("Second waiting");
  const prepared = await f.prepare();
  expect(prepared.offer).toMatchObject({ accepted: true });
  const entered = Promise.withResolvers<void>();
  const nativeCheck = Promise.withResolvers<void>();
  f.send.mockImplementationOnce(async ({ requestId, sessionId, runtimeBootId }) => {
    entered.resolve();
    await nativeCheck.promise;
    observeScheduledPreflightRefusal(requestId);
    return {
      requestId,
      sessionId,
      runtimeBootId,
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: "dsh-idle-prompt-busy",
    };
  });
  const first = prepared.dispatch();
  await entered.promise;
  try {
    f.live({ queuedCount: 1 });
    const replay = await prepared.dispatch().catch((error: unknown) => error);
    expect(f.queue.list(sessionId).data[0]).toMatchObject({
      id: f.headId,
      requestId: prepared.request.requestId,
      status: "claimed",
    });
    expect(replay).toEqual(Error("schedule-permit-unavailable"));
    expect(f.send).toHaveBeenCalledOnce();
  } finally {
    nativeCheck.resolve();
  }
  expect(await first).toMatchObject({
    controlOutcome: "not-dispatched",
    reason: REMOTE_ERROR_CODES.workerBusy,
  });
  expect(f.writes).toEqual([]);
  expect(f.pending()?.id).toBe(f.headId);
  expect(await f.next()).toBeNull();
  f.live({ queuedCount: 0 });
  const retry = await f.prepare();
  expect(retry.request.itemId).toBe(f.headId);
  expect(retry.request.requestId).not.toBe(prepared.request.requestId);
  expect(await retry.dispatch()).toMatchObject({ accepted: true, scheduleNative: true });
  expect(f.writes).toEqual(["Head waiting"]);
  expect(f.pending()?.input).toBe("Second waiting");
});
