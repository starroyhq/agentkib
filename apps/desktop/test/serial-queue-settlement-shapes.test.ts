// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import type {
  ClaudeHostState,
  ClaudeHostWork,
} from "../../../packages/backend/src/agents/claude/claude-host-state-record";
import {
  beginManagedLedgerWrite,
  claimManagedCommand,
  dispatchManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import { finishControlReceiptInTransaction } from "../../../packages/backend/src/sessions/control-receipts";
import { observeScheduledPreflightRefusal } from "../../../packages/backend/src/sessions/control-claim-observation";
import { beginQueueStoreCommit } from "../../../packages/backend/src/sessions/queue-store-commit";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import { replacementDispatchId } from "../../../packages/backend/src/sessions/scheduled-send-proof";
import {
  adjudicateSerialSettlement,
  scheduledSendFingerprint,
  type SerialSettlement,
} from "../../../packages/backend/src/sessions/serial-queue-dispatch";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { holdUsageLimit } from "../../../packages/backend/src/usage-limit";
import { AttachmentStore } from "../electron/main/web/attachments";
import { writeQueuedUploadEvidence } from "../../../packages/backend/src/sessions/queued-upload-write";
import { acceptScheduledFixture } from "./fixtures/persist-scheduled-claim";
import { seedSerialQueueFixture } from "./fixtures/seed-serial-queue-fixture";

const providers = ["devin", "deepseek-harness"] as const;
type Provider = (typeof providers)[number];
const executionModes = { devin: "devin-print", "deepseek-harness": "dsh-follower" } as const;
const sessionId = "indexed-session";
const workspaceId = "workspace";
const deviceId = "device-a";

async function fixture(
  agent: Provider,
  attached = false,
  observed: "accepted" | "no delivery receipt" | "refused before writing" = "accepted",
) {
  const directory = await mkdtemp(join(tmpdir(), "ak-serial-settlement-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const executionMode = executionModes[agent];
  const native: string[] = [];
  const open = (bootId: string) =>
    new SerialSessionQueue(
      directory,
      bootId,
      () => ({ agent, workspaceId, nativeId: "native" }),
      async () => ({
        sessionId,
        workspaceId,
        status: "idle",
        queuedCount: 0,
        sendEnabled: true,
        revision: 4,
        runtimeBootId: bootId,
      }),
      async (request, before) => {
        const write = () => native.push(request.requestId);
        if (observed === "accepted")
          return acceptScheduledFixture(
            directory,
            request,
            workspaceId,
            executionMode,
            before,
            write,
          );
        const { requestId, runtimeBootId } = request;
        if (observed === "refused before writing") {
          observeScheduledPreflightRefusal(requestId);
          return {
            requestId,
            sessionId,
            runtimeBootId,
            accepted: false,
            completed: false,
            controlOutcome: "not-dispatched",
            reason: "unsupported-model",
          };
        }
        claimManagedCommand(
          directory,
          requestId,
          sessionId,
          scheduledSendFingerprint(request, executionMode),
          deviceId,
          { operation: "send", workspaceId, executionMode, runtimeBootId, expectedRevision: 4 },
        );
        before();
        dispatchManagedCommand(directory, requestId);
        write();
        return { requestId, sessionId, runtimeBootId, accepted: false, controlOutcome: "unknown" };
      },
      undefined,
      undefined,
      undefined,
      undefined,
      { AGENTKIB_ENABLE_ACP_QUEUE_ATTACHMENTS: "1" },
    );
  const queue = open("boot");
  const scope = queue.scope(sessionId)!;
  const control = (owner: SerialSessionQueue, operation: string, fields = {}) =>
    owner.control({
      operation,
      sessionId,
      requestId: randomUUID(),
      deviceId,
      expectedRevision: 4,
      runtimeBootId: owner.bootId,
      experimentalEnabled: true,
      ...fields,
    });
  const firstFields = attached ? await upload(directory) : { text: "First" };
  await expect(control(queue, "queue-add", firstFields)).resolves.toMatchObject({ accepted: true });
  await expect(control(queue, "queue-add", { text: "Second" })).resolves.toMatchObject({
    accepted: true,
  });
  const [first, second] = queue.stateStore.peek(scope.key)!.work;
  expect(first?.requiresAttachments).toBe(attached);
  if (!first || !second) throw new Error("missing scheduled fixture work");
  const read = () => {
    const database = new DatabaseSync(managedLedgerPath(directory), { readOnly: true });
    try {
      const queue = database
        .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
        .get(scope.key)?.record;
      if (typeof queue !== "string") throw new Error("missing scheduled queue row");
      return {
        raw: queue,
        state: JSON.parse(queue) as ClaudeHostState,
        commands: database.prepare("SELECT * FROM managed_commands ORDER BY request_id").all(),
      };
    } finally {
      database.close();
    }
  };
  const prepare = async (owner = queue) => {
    const [status] = await owner.scheduleList();
    const next = status?.next;
    if (!next) throw new Error("missing scheduled fixture head");
    const request = {
      sessionId,
      requestId: next.requestId,
      deviceId: next.deviceId,
      itemId: next.itemId,
      runtimeBootId: owner.bootId,
      expectedRevision: status.revision,
    };
    const permit = await owner.schedule({ ...request, operation: "schedule-prepare" });
    expect(permit).toMatchObject({ accepted: true, permitId: expect.any(String) });
    return { ...request, operation: "schedule-dispatch", permitId: permit.permitId };
  };
  return { directory, queue, scope, read, prepare, open, control, native, first, second };
}

async function upload(directory: string) {
  const store = new AttachmentStore(join(directory, "attachments"));
  const files = await Promise.all(
    ["One", "Two"].map(async (content) => {
      async function* bytes() {
        yield Buffer.from(content);
      }
      return store.upload(
        bytes(),
        { deviceId, sessionId },
        `${content}.txt`,
        "text/plain",
        () => {},
      );
    }),
  );
  const requestId = randomUUID();
  return {
    requestId,
    input: await store.inputForAgent(
      deviceId,
      sessionId,
      files.map(({ id }) => id),
      "First",
      "acp",
      requestId,
    ),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type ScheduledDispatch = Awaited<ReturnType<Fixture["prepare"]>>;

function interceptSettlement(f: Fixture, onSettlement?: () => void) {
  const spy = vi.spyOn(f.queue.stateStore, "settleSerialDispatch");
  const settle = f.queue.stateStore.settleSerialDispatch.bind(f.queue.stateStore);
  let observed: SerialSettlement | undefined;
  spy.mockImplementationOnce((input) => {
    observed = input;
    if (!onSettlement) throw new Error("before-settlement-fixture");
    onSettlement();
    return settle(input);
  });
  return () => {
    spy.mockRestore();
    if (!observed) throw new Error("native acceptance did not reach settlement");
    return observed;
  };
}

function target(state: ClaudeHostState, id: string): ClaudeHostWork {
  const item = state.work.find((work) => work.id === id);
  if (!item) throw new Error("missing settlement target");
  return item;
}

function attachmentReferences(item: ClaudeHostWork): Record<string, unknown>[] {
  if (!Array.isArray(item.input)) throw new Error("missing fixture attachment input");
  return item.input.filter((entry) => entry.type === "acpQueuedAttachmentV1");
}

function acceptedQueue(before: ClaudeHostState, itemId: string, revisionIncrement: number) {
  const expected = structuredClone(before);
  const item = target(expected, itemId);
  item.status = "succeeded";
  item.input = item.requiresAttachments ? attachmentReferences(item) : "";
  item.usage = null;
  expected.settledRequests.push(item.originRequestId!);
  if (revisionIncrement === 2) expected.usageLimit = null;
  expected.revision += revisionIncrement;
  return expected;
}

function nativeAccepted(
  f: Fixture,
  request: ScheduledDispatch,
  state: ReturnType<Fixture["read"]>,
) {
  expect(f.native).toEqual([request.requestId]);
  expect(target(state.state, request.itemId)).toMatchObject({
    status: "dispatched",
    dispatchedAt: expect.any(Number),
  });
  const receipt = state.commands.find(({ request_id }) => request_id === request.requestId);
  expect(receipt?.phase).toBe("resolved");
  expect(JSON.parse(String(receipt?.result))).toMatchObject({ accepted: true });
  return receipt;
}

const sameItemDeltas = [
  { delta: "exact", change: (_item: ClaudeHostWork) => {} },
  { delta: "drops dispatch time", change: (item: ClaudeHostWork) => delete item.dispatchedAt },
  {
    delta: "shifts dispatch time",
    change: (item: ClaudeHostWork) => (item.dispatchedAt! += 5_000),
  },
  { delta: "adds usage", change: (item: ClaudeHostWork) => (item.usage = { input_tokens: 23 }) },
  {
    delta: "marks usage accounted",
    change: (item: ClaudeHostWork) => (item.usageAccounted = true),
  },
  {
    delta: "marks outcome unknown",
    change: (item: ClaudeHostWork) => (item.outcomeUnconfirmed = true),
  },
] as const;

const attachmentDeltas = [
  sameItemDeltas[0],
  {
    delta: "drops retained attachments",
    change: (item: ClaudeHostWork) => (item.input = []),
  },
  {
    delta: "changes a retained attachment",
    change: (item: ClaudeHostWork) => {
      const [first, second] = attachmentReferences(item);
      item.input = [{ ...first, name: "changed.txt" }, second];
    },
  },
  {
    delta: "reorders retained attachments",
    change: (item: ClaudeHostWork) => (item.input = attachmentReferences(item).reverse()),
  },
] as const;

const itemCases = [
  ...providers.flatMap((agent) =>
    sameItemDeltas.map((delta) => ({ ...delta, agent, attached: false })),
  ),
  ...attachmentDeltas.map((delta) => ({ ...delta, agent: "devin" as const, attached: true })),
];

function localCommit(
  f: Fixture,
  observation: SerialSettlement,
  proposal: ClaudeHostState,
  expectedVerdict: "accepted" | "unresolved" | "rotated" = "accepted",
) {
  const before = f.read();
  const database = openManagedLedger(f.directory)!;
  try {
    beginManagedLedgerWrite(database);
    const commit = beginQueueStoreCommit(database, f.scope.key, before.raw, before.state);
    const decision = adjudicateSerialSettlement(
      structuredClone(before.state),
      database,
      observation,
    );
    expect(decision.verdict).toBe(expectedVerdict);
    if (!decision.proof) throw new Error("missing accepted settlement permit");
    commit.stage(proposal, {
      action: "settle",
      itemId: observation.original.id,
      proof: decision.proof,
    });
    expect(commit.commit()).toBe(true);
    database.exec("COMMIT");
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
}

it.each(itemCases)(
  "validates the exact accepted queue item: $agent, attached=$attached, $delta",
  async ({ agent, attached, delta, change }) => {
    const f = await fixture(agent, attached);
    const request = await f.prepare();
    expect(request.itemId).toBe(f.first.id);
    const observed = interceptSettlement(f);
    await expect(f.queue.schedule(request)).rejects.toThrow("before-settlement-fixture");
    const before = f.read();
    nativeAccepted(f, request, before);
    const proposed = acceptedQueue(before.state, request.itemId, 1);
    const item = target(proposed, request.itemId);
    if (attached) expect(attachmentReferences(item)).toHaveLength(2);
    change(item);
    const observedSettlement = observed();
    const apply = () => localCommit(f, observedSettlement, proposed);
    if (delta === "exact") {
      expect(apply).not.toThrow();
      const committed = f.read();
      expect(committed.state).toEqual(proposed);
      expect(committed.commands).toEqual(before.commands);
      expect(f.queue.stateStore.settleSerialDispatch(observedSettlement).verdict).toBe(
        "superseded",
      );
      expect(f.read()).toEqual(committed);
    } else {
      expect(apply).toThrow("control-outcome-unconfirmed");
      expect(f.read()).toEqual(before);
    }
    expect(f.native).toEqual([request.requestId]);
  },
);

it("writes queued upload evidence through the registered physical write root", () => {
  const directory = mkdtempSync(join(tmpdir(), "ak-upload-physical-"));
  const database = openManagedLedger(directory, true);
  if (!database) throw new Error("missing database");
  try {
    beginManagedLedgerWrite(database);
    expect(() =>
      writeQueuedUploadEvidence(
        database,
        {
          action: "attachment-started",
          requestId: "fixture-request",
          before: "before",
          after: "after",
        },
        { action: "queue-evidence-write", subject: "fixture", permitId: "fixture" } as never,
      ),
    ).toThrow("queued-upload-permit-required");
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

const quotas = ["without reset time", "expired", "active"] as const;
type Quota = (typeof quotas)[number];
type StoredQuota = Quota | "empty field" | null;
const quotaCuts = ["before preparation", "after preparation", "after acceptance"] as const;

function seedQuota(f: Fixture, agent: Provider, quota: Exclude<StoredQuota, null>) {
  const resetsAt =
    quota === "without reset time" ? null : Date.now() + (quota === "expired" ? -1_000 : 60_000);
  const hold =
    quota === "empty field"
      ? null
      : holdUsageLimit(
          agent,
          { kind: "quota", resetsAt, scope: null, message: "fixture quota" },
          { bootId: f.queue.bootId, deviceId },
        );
  seedSerialQueueFixture(f.queue.stateStore, f.scope.key, (state) => {
    state.usageLimit = hold;
  });
  expect(f.read().state.usageLimit).toEqual(hold);
}

function revisionIncrement(quota: StoredQuota) {
  return quota === null || quota === "empty field" ? 1 : 2;
}

const quotaCases = providers.flatMap((agent) => [
  { agent, quota: null, cut: "none" as const },
  ...(["empty field", ...quotas] as const).flatMap((quota) =>
    quotaCuts.map((cut) => ({ agent, quota, cut })),
  ),
]);

it.each(quotaCases)(
  "settles a real scheduled acceptance: $agent, quota=$quota, $cut",
  async ({ agent, quota, cut }) => {
    const f = await fixture(agent);
    if (quota && cut === "before preparation") seedQuota(f, agent, quota);
    const request = await f.prepare();
    expect(request.itemId).toBe(f.first.id);
    if (quota && cut === "after preparation") seedQuota(f, agent, quota);
    let prior: ReturnType<Fixture["read"]> | undefined;
    const observation = interceptSettlement(f, () => {
      if (quota && cut === "after acceptance") seedQuota(f, agent, quota);
      prior = f.read();
      nativeAccepted(f, request, prior);
      if (quota === "empty field") expect(prior.state.usageLimit).toBeNull();
      else if (quota === null) expect(prior.state).not.toHaveProperty("usageLimit");
      else expect(prior.state.usageLimit?.message).toBe("fixture quota");
    });
    await expect(f.queue.schedule(request)).resolves.toMatchObject({
      accepted: true,
      scheduleNative: true,
    });
    const observed = observation();
    if (!prior) throw new Error("missing durable acceptance before settlement");
    const completed = f.read();
    expect(completed.state).toEqual(
      acceptedQueue(prior.state, request.itemId, revisionIncrement(quota)),
    );
    expect(completed.commands).toEqual(prior.commands);
    expect(f.queue.stateStore.settleSerialDispatch(observed).verdict).toBe("superseded");
    expect(f.read()).toEqual(completed);
    expect(await f.queue.scheduleList()).toMatchObject([{ next: { itemId: f.second.id } }]);
    const reopened = f.open("next-boot");
    await expect(f.control(reopened, "queue-resume")).resolves.toMatchObject({ accepted: true });
    expect(await reopened.scheduleList()).toMatchObject([{ next: { itemId: f.second.id } }]);
    expect(f.native).toEqual([request.requestId]);
  },
);

const revisionCases = providers.flatMap((agent) =>
  ([null, "empty field", ...quotas] as const).flatMap((quota) =>
    [0, 1, 2, 3].map((increment) => ({ agent, quota, increment })),
  ),
);

it.each(revisionCases)(
  "admits only the accepted settlement revision: $agent, quota=$quota, increment=$increment",
  async ({ agent, quota, increment }) => {
    const f = await fixture(agent);
    const request = await f.prepare();
    const observed = interceptSettlement(f);
    await expect(f.queue.schedule(request)).rejects.toThrow("before-settlement-fixture");
    if (quota) seedQuota(f, agent, quota);
    const before = f.read();
    nativeAccepted(f, request, before);
    const exactIncrement = revisionIncrement(quota);
    const proposed = acceptedQueue(before.state, request.itemId, exactIncrement);
    proposed.revision = before.state.revision + increment;
    const observation = observed();
    const apply = () => localCommit(f, observation, proposed);
    if (increment === exactIncrement) {
      expect(apply).not.toThrow();
      expect(f.read().state).toEqual(proposed);
      expect(f.read().commands).toEqual(before.commands);
    } else {
      expect(apply).toThrow("control-outcome-unconfirmed");
      expect(f.read()).toEqual(before);
    }
    expect(f.native).toEqual([request.requestId]);
  },
);

it.each([{ stored: null }, { stored: "empty field" as const }])(
  "keeps an unchanged quota representation: $stored",
  async ({ stored }) => {
    const f = await fixture("devin");
    const request = await f.prepare();
    const observed = interceptSettlement(f);
    await expect(f.queue.schedule(request)).rejects.toThrow("before-settlement-fixture");
    if (stored) seedQuota(f, "devin", stored);
    const prior = f.read();
    nativeAccepted(f, request, prior);
    const exact = acceptedQueue(prior.state, request.itemId, 1);
    const proposed = structuredClone(exact);
    if (stored) delete proposed.usageLimit;
    else proposed.usageLimit = null;
    const observation = observed();
    expect(() => localCommit(f, observation, proposed)).toThrow("control-outcome-unconfirmed");
    expect(f.read()).toEqual(prior);
    expect(f.queue.stateStore.settleSerialDispatch(observation).verdict).toBe("accepted");
    expect(f.read().state).toEqual(exact);
    expect(f.read().commands).toEqual(prior.commands);
    expect(f.native).toEqual([request.requestId]);
  },
);

const quotaDeltas = ["retains the hold", "omits the hold field", "changes the hold"] as const;

it.each(quotas.flatMap((quota) => quotaDeltas.map((delta) => ({ quota, delta }))))(
  "requires the exact quota effect at settlement: $quota, $delta",
  async ({ quota, delta }) => {
    const f = await fixture("devin");
    const request = await f.prepare();
    const observed = interceptSettlement(f);
    await expect(f.queue.schedule(request)).rejects.toThrow("before-settlement-fixture");
    seedQuota(f, "devin", quota);
    const prior = f.read();
    nativeAccepted(f, request, prior);
    const exact = acceptedQueue(prior.state, request.itemId, 2);
    const proposed = structuredClone(exact);
    if (delta === "retains the hold") proposed.usageLimit = prior.state.usageLimit;
    else if (delta === "changes the hold")
      proposed.usageLimit = { ...prior.state.usageLimit!, resetsAt: Date.now() + 120_000 };
    else delete proposed.usageLimit;
    const observation = observed();
    expect(() => localCommit(f, observation, proposed)).toThrow("control-outcome-unconfirmed");
    expect(f.read()).toEqual(prior);
    expect(f.queue.stateStore.settleSerialDispatch(observation).verdict).toBe("accepted");
    expect(f.read().state).toEqual(exact);
    expect(f.read().commands).toEqual(prior.commands);
    expect(f.native).toEqual([request.requestId]);
  },
);

it("consumes a settlement permit once across two contexts with the same persisted prestate", async () => {
  const f = await fixture("devin");
  const request = await f.prepare();
  const observed = interceptSettlement(f);
  await expect(f.queue.schedule(request)).rejects.toThrow("before-settlement-fixture");
  const observation = observed();
  const prior = f.read();
  nativeAccepted(f, request, prior);
  const exact = acceptedQueue(prior.state, request.itemId, 1);
  const database = openManagedLedger(f.directory)!;
  try {
    beginManagedLedgerWrite(database);
    const first = beginQueueStoreCommit(database, f.scope.key, prior.raw, prior.state);
    const second = beginQueueStoreCommit(database, f.scope.key, prior.raw, prior.state);
    const decision = adjudicateSerialSettlement(
      structuredClone(prior.state),
      database,
      observation,
    );
    expect(decision.verdict).toBe("accepted");
    const intent = { action: "settle", itemId: request.itemId, proof: decision.proof! } as const;
    first.stage(exact, intent);
    expect(
      database.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(f.scope.key)
        ?.record,
    ).toBe(prior.raw);
    expect(() => second.stage(exact, intent)).toThrow("transition-permit-mismatch");
    first.commit();
    database.exec("COMMIT");
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
  expect(f.read().state).toEqual(exact);
  expect(f.read().commands).toEqual(prior.commands);
  expect((await f.queue.scheduleList())[0]?.next?.itemId).toBe(exact.work[1]?.id);
  expect(f.native).toEqual([request.requestId]);
});

it.each([
  { fault: "ignored write", timing: "BEFORE", failure: "IGNORE", error: /control-outcome|managed/ },
  {
    fault: "after-write failure",
    timing: "AFTER",
    failure: "FAIL, 'settlement-sql-fail'",
    error: "settlement-sql-fail",
  },
])("rolls back a caught settlement storage failure: $fault", async ({ timing, failure, error }) => {
  const f = await fixture("devin");
  const request = await f.prepare();
  const observed = interceptSettlement(f);
  await expect(f.queue.schedule(request)).rejects.toThrow("before-settlement-fixture");
  const observation = observed();
  const prior = f.read();
  nativeAccepted(f, request, prior);
  const exact = acceptedQueue(prior.state, request.itemId, 1);
  const database = openManagedLedger(f.directory)!;
  try {
    beginManagedLedgerWrite(database);
    const commit = beginQueueStoreCommit(database, f.scope.key, prior.raw, prior.state);
    const decision = adjudicateSerialSettlement(
      structuredClone(prior.state),
      database,
      observation,
    );
    expect(decision.verdict).toBe("accepted");
    commit.stage(exact, { action: "settle", itemId: request.itemId, proof: decision.proof! });
    database.exec(`CREATE TEMP TRIGGER inject_queue_settlement_failure ${timing} UPDATE OF record
      ON main.claude_host_states BEGIN SELECT RAISE(${failure}); END`);
    expect(() => commit.commit()).toThrow(error);
    expect(
      database.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(f.scope.key)
        ?.record,
    ).toBe(prior.raw);
    database.exec("COMMIT");
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
  expect(f.read()).toEqual(prior);
  expect(f.queue.stateStore.settleSerialDispatch(observation).verdict).toBe("accepted");
  expect(f.read().state).toEqual(exact);
  expect(f.read().commands).toEqual(prior.commands);
  expect(f.native).toEqual([request.requestId]);
});

const nonAcceptanceCases = [
  { observed: "no delivery receipt", verdict: "unresolved" },
  { observed: "refused before writing", verdict: "rotated" },
] as const;

it.each(
  nonAcceptanceCases.flatMap((cell) =>
    [false, true].map((extraDelta) => ({ ...cell, extraDelta })),
  ),
)(
  "retains the exact non-acceptance effect: $observed, extraDelta=$extraDelta",
  async ({ observed, verdict, extraDelta }) => {
    const f = await fixture("devin", false, observed);
    const request = await f.prepare();
    const interrupted = interceptSettlement(f);
    await expect(f.queue.schedule(request)).rejects.toThrow("before-settlement-fixture");
    const observation = interrupted();
    const prior = f.read();
    const originalItem = target(prior.state, request.itemId);
    const exact = structuredClone(prior.state);
    const item = target(exact, request.itemId);
    exact.paused = true;
    if (verdict === "unresolved") {
      expect(originalItem.status).toBe("dispatched");
      expect(f.native).toEqual([request.requestId]);
      item.status = "unknown";
      exact.reason = "control-outcome-unconfirmed";
      exact.queueResumeRequired = true;
    } else {
      expect(originalItem.status).toBe("claimed");
      expect(f.native).toEqual([]);
      item.status = "pending";
      item.requestId = replacementDispatchId(item.id, item.requestId);
      exact.reason = "unsupported-model";
    }
    const proposed = structuredClone(exact);
    if (extraDelta) target(proposed, request.itemId).usageAccounted = true;
    const apply = () => localCommit(f, observation, proposed, verdict);
    if (extraDelta) {
      expect(apply).toThrow(/control-outcome-unconfirmed|transition-permit-mismatch/);
      expect(f.read()).toEqual(prior);
      expect(f.queue.stateStore.settleSerialDispatch(observation).verdict).toBe(verdict);
    } else expect(apply).not.toThrow();
    const settled = f.read();
    expect(settled.state).toEqual(exact);
    expect(f.native).toEqual(verdict === "unresolved" ? [request.requestId] : []);
    const row = settled.commands.find(({ request_id }) => request_id === request.requestId);
    if (verdict === "unresolved") expect(row?.phase).toBe("dispatched");
    else
      expect(JSON.parse(String(row?.result))).toMatchObject({ controlOutcome: "not-dispatched" });
  },
);

it.each(
  providers.flatMap((provider) =>
    (["origin", "attempt", "clean"] as const).flatMap((claim) =>
      (["omitted", "changed"] as const).map((proposal) => ({ provider, claim, proposal })),
    ),
  ),
)(
  "settlement uses the complete same-queue relations / $provider / $claim / $proposal",
  async ({ provider, claim, proposal }) => {
    const f = await fixture(provider);
    const request = await f.prepare();
    const observed = interceptSettlement(f);
    await expect(f.queue.schedule(request)).rejects.toThrow("before-settlement-fixture");
    const observation = observed();
    seedSerialQueueFixture(f.queue.stateStore, f.scope.key, (state) => {
      const item = target(state, request.itemId);
      const neighbor = target(state, f.second.id);
      if (claim === "origin") neighbor.originRequestId = item.originRequestId;
      if (claim === "attempt") neighbor.requestId = item.requestId;
    });
    const prior = f.read();
    nativeAccepted(f, request, prior);
    const database = openManagedLedger(f.directory)!;
    try {
      beginManagedLedgerWrite(database);
      const local = structuredClone(prior.state);
      if (proposal === "omitted") local.work = local.work.filter(({ id }) => id !== f.second.id);
      else {
        const neighbor = target(local, f.second.id);
        neighbor.requestId = f.second.requestId;
        neighbor.originRequestId = f.second.originRequestId;
      }
      const commit = beginQueueStoreCommit(database, f.scope.key, prior.raw, prior.state);
      const decision = adjudicateSerialSettlement(local, database, observation);
      if (decision.verdict === "accepted") {
        commit.stage(acceptedQueue(prior.state, request.itemId, 1), {
          action: "settle",
          itemId: request.itemId,
          proof: decision.proof!,
        });
        commit.commit();
      }
      database.exec("COMMIT");
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    }
    if (claim === "clean")
      expect(f.read().state).toEqual(acceptedQueue(prior.state, request.itemId, 1));
    else {
      expect(f.read()).toEqual(prior);
      const reopened = f.open(f.queue.bootId);
      expect(reopened.stateStore.settleSerialDispatch(observation).verdict).toBe("unresolved");
      const after = f.read();
      expect(target(after.state, request.itemId)).toEqual({
        ...target(prior.state, request.itemId),
        status: "unknown",
      });
      expect(target(after.state, f.second.id)).toEqual(target(prior.state, f.second.id));
      expect(after.state.settledRequests).toEqual(prior.state.settledRequests);
    }
    expect(f.read().commands).toEqual(prior.commands);
    expect(f.native).toEqual([request.requestId]);
  },
);

it("rejects a later same-transaction command claim after a settlement had cleared its item", async () => {
  const f = await fixture("devin");
  const request = await f.prepare();
  const observed = interceptSettlement(f);
  await expect(f.queue.schedule(request)).rejects.toThrow("before-settlement-fixture");
  const observation = observed();
  const prior = f.read();
  const database = openManagedLedger(f.directory)!;
  try {
    beginManagedLedgerWrite(database);
    const draft = structuredClone(prior.state);
    const commit = beginQueueStoreCommit(database, f.scope.key, prior.raw, draft);
    const decision = adjudicateSerialSettlement(draft, database, observation);
    expect(decision.verdict).toBe("accepted");
    commit.stage(acceptedQueue(draft, request.itemId, 1), {
      action: "settle",
      itemId: request.itemId,
      proof: decision.proof!,
    });
    expect(commit.commit()).toBe(true);
    const peerId = randomUUID();
    database
      .prepare(`INSERT INTO managed_commands(request_id,session_id,phase,fingerprint,result,evidence)
      VALUES(?,?,'resolved','peer',?,?)`)
      .run(
        peerId,
        "other-session",
        JSON.stringify({ queuedSubmission: { id: randomUUID(), requestId: request.requestId } }),
        JSON.stringify({ executionMode: "devin-print", operation: "queue-add", workspaceId }),
      );
    expect(() => database.exec("COMMIT")).toThrow("control-outcome-unconfirmed");
    database.exec("ROLLBACK");
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
  expect(f.read()).toEqual(prior);
  expect(f.queue.stateStore.settleSerialDispatch(observation).verdict).toBe("accepted");
  expect(f.read().state).toEqual(acceptedQueue(prior.state, request.itemId, 1));
  expect(f.native).toEqual([request.requestId]);
});

function competingReceipt(
  database: DatabaseSync,
  agent: Provider,
  requestId: string,
  attempt: string,
) {
  const sessionId = "another-session";
  finishControlReceiptInTransaction(database, {
    requestId,
    sessionId,
    deviceId,
    fingerprint: "another-attempt",
    evidence: {
      operation: "queue-add",
      executionMode: executionModes[agent],
      workspaceId,
      runtimeBootId: "boot",
      expectedRevision: 4,
    },
    result: {
      requestId,
      sessionId,
      accepted: true,
      completed: false,
      controlOutcome: "accepted",
      queuedSubmission: { id: randomUUID(), requestId: attempt, clientUserMessageId: requestId },
    },
  });
}

const settlementBoundaries = [
  "before permit",
  "after permit",
  "after stage",
  "after write",
] as const;
const settlementFacts = [
  "old attempt claimed",
  "successor claimed",
  "competing claim rolled back",
  "unrelated claim",
] as const;

it.each(
  providers.flatMap((agent) =>
    settlementBoundaries.flatMap((boundary) =>
      settlementFacts.map((fact) => ({ agent, boundary, fact })),
    ),
  ),
)(
  "checks attempt replacement against its final owners / $agent / $boundary / $fact",
  async ({ agent, boundary, fact }) => {
    const f = await fixture(agent, false, "refused before writing");
    const request = await f.prepare();
    const take = interceptSettlement(f);
    await expect(f.queue.schedule(request)).rejects.toThrow("before-settlement-fixture");
    const observation = take();
    const prior = f.read();
    const child = randomUUID();
    const successor = replacementDispatchId(request.itemId, request.requestId);
    const conflict = fact === "old attempt claimed" || fact === "successor claimed";
    const reference =
      fact === "successor claimed"
        ? successor
        : fact === "unrelated claim"
          ? randomUUID()
          : request.requestId;
    const database = openManagedLedger(f.directory)!;
    let rejected = false;
    const inject = (point: typeof boundary) => {
      if (point !== boundary) return;
      const undo = fact === "competing claim rolled back";
      if (undo) database.exec("SAVEPOINT transient_claim");
      competingReceipt(database, agent, child, reference);
      if (undo) database.exec("ROLLBACK TO transient_claim; RELEASE transient_claim");
    };
    try {
      beginManagedLedgerWrite(database);
      const draft = structuredClone(prior.state);
      const commit = beginQueueStoreCommit(database, f.scope.key, prior.raw, prior.state);
      inject("before permit");
      const decision = adjudicateSerialSettlement(draft, database, observation, commit.preimage());
      inject("after permit");
      commit.stage(draft, { action: "settle", itemId: request.itemId, proof: decision.proof! });
      inject("after stage");
      commit.commit();
      inject("after write");
      database.exec("COMMIT");
    } catch (error) {
      if (
        !conflict ||
        !/control-outcome-unconfirmed|request-id-reused-with-different-input/.test(String(error))
      )
        throw error;
      rejected = true;
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    }
    const after = f.read();
    const item = target(after.state, request.itemId);
    expect(f.native).toEqual([]);
    expect(item.input).toEqual(target(prior.state, request.itemId).input);
    expect(target(after.state, f.second.id)).toEqual(target(prior.state, f.second.id));
    if (!conflict) {
      expect(rejected).toBe(false);
      expect(item).toMatchObject({ requestId: successor, status: "pending" });
      expect(after.commands.some((row) => row.request_id === request.requestId)).toBe(true);
    } else if (boundary === "before permit") {
      expect(rejected).toBe(false);
      expect(item).toMatchObject({ requestId: request.requestId, status: "unknown" });
      expect(after.commands.some((row) => row.request_id === request.requestId)).toBe(false);
    } else {
      expect(rejected).toBe(true);
      expect(after).toEqual(prior);
      expect(f.open(f.queue.bootId).stateStore.settleSerialDispatch(observation).verdict).toBe(
        "rotated",
      );
      expect(target(f.read().state, request.itemId).requestId).toBe(successor);
      expect(f.native).toEqual([]);
    }
  },
);

it.each(
  providers.flatMap((agent) => settlementBoundaries.map((boundary) => ({ agent, boundary }))),
)(
  "settles original acceptance after temporary ownership conflict clears / $agent / $boundary",
  async ({ agent, boundary }) => {
    const f = await fixture(agent);
    const request = await f.prepare();
    const take = interceptSettlement(f);
    await expect(f.queue.schedule(request)).rejects.toThrow("before-settlement-fixture");
    const observation = take();
    const prior = f.read();
    nativeAccepted(f, request, prior);
    const peer = randomUUID();
    const database = openManagedLedger(f.directory)!;
    const clear = (point: typeof boundary) => {
      if (point === boundary)
        expect(
          database.prepare("DELETE FROM managed_commands WHERE request_id=?").run(peer).changes,
        ).toBe(1);
    };
    try {
      beginManagedLedgerWrite(database);
      // An imported row has no independent receipt-write obligation to survive this transaction.
      database
        .prepare(`INSERT INTO managed_commands(request_id,session_id,phase,fingerprint,result,evidence)
        VALUES(?,?,'resolved','peer',?,?)`)
        .run(
          peer,
          "another-session",
          JSON.stringify({ queuedSubmission: { id: randomUUID(), requestId: request.requestId } }),
          JSON.stringify({
            executionMode: executionModes[agent],
            operation: "queue-add",
            workspaceId,
          }),
        );
      const draft = structuredClone(prior.state);
      const commit = beginQueueStoreCommit(database, f.scope.key, prior.raw, prior.state);
      clear("before permit");
      const decision = adjudicateSerialSettlement(draft, database, observation, commit.preimage());
      const state =
        decision.verdict === "accepted" ? acceptedQueue(draft, request.itemId, 1) : draft;
      const apply = () => {
        clear("after permit");
        commit.stage(state, { action: "settle", itemId: request.itemId, proof: decision.proof! });
        clear("after stage");
        commit.commit();
        clear("after write");
        database.exec("COMMIT");
      };
      if (boundary === "before permit") apply();
      else expect(apply).toThrow("control-outcome-unconfirmed");
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    }
    if (boundary !== "before permit") {
      expect(f.read()).toEqual(prior);
      expect(f.open(f.queue.bootId).stateStore.settleSerialDispatch(observation).verdict).toBe(
        "accepted",
      );
    }
    expect(f.read().state).toEqual(acceptedQueue(prior.state, request.itemId, 1));
    expect(f.read().commands).toEqual(prior.commands);
    expect(f.native).toEqual([request.requestId]);
  },
);

it.each(
  providers.flatMap((agent) =>
    ["receipt", "queue"].flatMap((table) =>
      ["BEFORE", "AFTER"].map((when) => ({ agent, table, when })),
    ),
  ),
)(
  "rolls back refusal proof and replacement as one action / $agent / $table / $when",
  async ({ agent, table, when }) => {
    const f = await fixture(agent, false, "refused before writing");
    const request = await f.prepare();
    const take = interceptSettlement(f);
    await expect(f.queue.schedule(request)).rejects.toThrow("before-settlement-fixture");
    const observation = take();
    const prior = f.read();
    const database = openManagedLedger(f.directory)!;
    try {
      beginManagedLedgerWrite(database);
      database.exec("CREATE TABLE independent_parent_work(x)");
      database.exec("INSERT INTO independent_parent_work VALUES (1)");
      const target =
        table === "receipt"
          ? "INSERT ON managed_commands"
          : "UPDATE OF record ON claude_host_states";
      database.exec(`CREATE TEMP TRIGGER storage_fault ${when} ${target}
      BEGIN SELECT RAISE(FAIL, 'fixture storage fault'); END`);
      const draft = structuredClone(prior.state);
      const commit = beginQueueStoreCommit(database, f.scope.key, prior.raw, prior.state);
      expect(() => {
        const decision = adjudicateSerialSettlement(
          draft,
          database,
          observation,
          commit.preimage(),
        );
        expect(decision.verdict).toBe("rotated");
        commit.stage(draft, { action: "settle", itemId: request.itemId, proof: decision.proof! });
        commit.commit();
      }).toThrow("fixture storage fault");
      database.exec("COMMIT");
      expect(database.prepare("SELECT x FROM independent_parent_work").get()?.x).toBe(1);
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    }
    expect(f.read()).toEqual(prior);
    expect(f.open(f.queue.bootId).stateStore.settleSerialDispatch(observation).verdict).toBe(
      "rotated",
    );
    const successor = replacementDispatchId(request.itemId, request.requestId);
    expect(target(f.read().state, request.itemId).requestId).toBe(successor);
    expect(f.native).toEqual([]);
  },
);

it.each(providers.flatMap((agent) => ["receipt", "queue"].map((table) => ({ agent, table }))))(
  "rejects injected ownership in the write set / $agent / $table",
  async ({ agent, table }) => {
    const f = await fixture(agent, false, "refused before writing");
    const request = await f.prepare();
    const take = interceptSettlement(f);
    await expect(f.queue.schedule(request)).rejects.toThrow("before-settlement-fixture");
    const observation = take();
    const prior = f.read();
    const database = openManagedLedger(f.directory)!;
    const successor = replacementDispatchId(request.itemId, request.requestId);
    const peer = randomUUID();
    try {
      beginManagedLedgerWrite(database);
      const event =
        table === "receipt"
          ? "INSERT ON managed_commands"
          : "UPDATE OF record ON claude_host_states";
      const when = table === "receipt" ? ` WHEN NEW.request_id='${request.requestId}'` : "";
      database.exec(`CREATE TEMP TRIGGER add_competing_claim AFTER ${event}${when}
      BEGIN INSERT INTO managed_commands(request_id,session_id,phase,fingerprint,result,evidence)
      VALUES('${peer}','another-session','resolved','peer',
        json_object('queuedSubmission',json_object('id','another-item','requestId','${successor}')),
        json_object('executionMode','${executionModes[agent]}','operation','queue-add')); END`);
      const draft = structuredClone(prior.state);
      const commit = beginQueueStoreCommit(database, f.scope.key, prior.raw, prior.state);
      const decision = adjudicateSerialSettlement(draft, database, observation, commit.preimage());
      expect(decision.verdict).toBe("rotated");
      commit.stage(draft, { action: "settle", itemId: request.itemId, proof: decision.proof! });
      expect(() => commit.commit()).toThrow("control-outcome-unconfirmed");
      database.exec("COMMIT");
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    }
    expect(f.read()).toEqual(prior);
    expect(f.open(f.queue.bootId).stateStore.settleSerialDispatch(observation).verdict).toBe(
      "rotated",
    );
    expect(target(f.read().state, request.itemId).requestId).toBe(successor);
    expect(f.native).toEqual([]);
  },
);
