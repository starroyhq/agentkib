// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  ClaudeHostStateStore,
  type ClaudeHostState,
  type ClaudeHostWork,
} from "../../../packages/backend/src/agents/claude/claude-host-state";
import {
  localHostQueueCommand,
  type HostQueueCommand,
} from "../../../packages/backend/src/agents/claude/claude-host-queue-command";
import {
  enqueuePersonalSend,
  personalSendAdmission,
} from "../../../packages/backend/src/sessions/queue-personal-send";
import {
  beginManagedLedgerWrite,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import {
  claudeCommandFingerprintInput,
  controlReceiptFingerprint,
  stableDshWireValue,
  stableJson,
} from "../../../packages/backend/src/sessions/control-fingerprint";
import { finishControlReceiptInTransaction } from "../../../packages/backend/src/sessions/control-receipts";
import {
  queueAttemptOwned,
  queueEvidenceSnapshot,
} from "../../../packages/backend/src/sessions/queue-evidence-snapshot";
import { readQueuePrivateEvidence } from "../../../packages/backend/src/sessions/queue-private-evidence";
import { beginQueueStoreCommit } from "../../../packages/backend/src/sessions/queue-store-commit";
import {
  authorizeSerialQueueEdit,
  queuedSendRequest,
  scheduledSendFingerprint,
} from "../../../packages/backend/src/sessions/serial-queue-dispatch";
import {
  serialQueueExecutionModes,
  serialQueueKey,
  type SerialQueueScope,
} from "../../../packages/backend/src/sessions/serial-queue-requests";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import {
  acceptScheduledFixture,
  persistScheduledClaimFixture,
} from "./fixtures/persist-scheduled-claim";
import { seedSerialQueueFixture } from "./fixtures/seed-serial-queue-fixture";

const providers = ["antigravity", "devin", "deepseek-harness"] as const;
const sessionId = "withdrawal-session";
const deviceId = "device-a";
const workspaceId = "workspace";
const expectedRevision = 4;
const text = "Synthesized retained queue input";
const neighboringText = "Independent following queue input";

async function fixture(agent: (typeof providers)[number]) {
  const directory = await mkdtemp(join(tmpdir(), "ak-withdrawal-evidence-"));
  onTestFinished(() => rm(directory, { force: true, recursive: true }));
  const executionMode = serialQueueExecutionModes[agent];
  const frames: unknown[] = [];
  const open = (bootId: string) =>
    new SerialSessionQueue(
      directory,
      bootId,
      () => ({ agent, workspaceId, nativeId: "native" }),
      async () => ({
        sessionId,
        workspaceId,
        revision: expectedRevision,
        queuedCount: 0,
        status: "idle",
        sendEnabled: true,
        runtimeBootId: bootId,
      }),
      (request, beforeWrite) =>
        Promise.resolve(
          acceptScheduledFixture(directory, request, workspaceId, executionMode, beforeWrite, () =>
            frames.push(request.text),
          ),
        ),
    );
  const request = (queue: SerialSessionQueue, operation: string, queuedSubmissionId?: string) => ({
    operation,
    requestId: randomUUID(),
    sessionId,
    deviceId,
    expectedRevision,
    runtimeBootId: queue.bootId,
    experimentalEnabled: true,
    ...(queuedSubmissionId && { queuedSubmissionId }),
  });
  const add = async (queue: SerialSessionQueue, value: string) => {
    const submitted = await queue.control({ ...request(queue, "queue-add"), text: value });
    expect(submitted).toMatchObject({ accepted: true });
    const { key } = queue.scope(sessionId)!;
    const item = queue.stateStore.peek(key)?.work.at(-1);
    expect(item?.input).toBe(value);
    return item!;
  };

  const read = <T>(query: (database: DatabaseSync) => T) => {
    const database = openManagedLedger(directory)!;
    try {
      return query(database);
    } finally {
      database.close();
    }
  };
  const persisted = (scope: SerialQueueScope) =>
    read((database) => ({
      queue: database
        .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
        .get(scope.key)?.record,
      commands: database.prepare("SELECT * FROM managed_commands ORDER BY request_id").all(),
    }));
  return {
    directory,
    executionMode,
    frames,
    first: open("persisted-boot"),
    open,
    request,
    add,
    read,
    persisted,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type HistoricalOperation = "queue-add" | "send";

function historicalText(f: Fixture, operation: HistoricalOperation): ClaudeHostWork {
  const queue = f.first;
  const { key } = queue.scope(sessionId)!;
  const originRequestId = randomUUID();
  const id = operation === "send" ? originRequestId : randomUUID();
  const attempt = randomUUID();
  const request = {
    operation,
    requestId: originRequestId,
    sessionId,
    deviceId,
    runtimeBootId: queue.bootId,
    expectedRevision,
    experimentalEnabled: true,
    text,
    ...(operation === "queue-add" && { serialQueueTarget: key }),
  };
  const encoded =
    operation === "queue-add"
      ? claudeCommandFingerprintInput(request)
      : f.executionMode === "dsh-follower"
        ? stableDshWireValue({ ...request, runtimeBootId: undefined })
        : stableJson(request);
  persistScheduledClaimFixture(
    f.directory,
    originRequestId,
    sessionId,
    controlReceiptFingerprint(encoded),
    deviceId,
    {
      operation,
      workspaceId,
      executionMode: f.executionMode,
      runtimeBootId: queue.bootId,
      expectedRevision,
    },
  );
  finishManagedCommand(f.directory, originRequestId, {
    accepted: true,
    completed: false,
    controlOutcome: "accepted",
    requestId: originRequestId,
    sessionId,
    runtimeBootId: queue.bootId,
    ...(operation === "send" && { status: "queued" }),
    queuedSubmission: {
      id,
      requestId: attempt,
      clientUserMessageId: originRequestId,
      status: "pending",
    },
  });
  const item = {
    id,
    requestId: attempt,
    originRequestId,
    deviceId,
    originDeviceId: deviceId,
    kind: "queue",
    status: "pending",
    input: text,
    createdAt: "2026-12-24T00:00:00.000Z",
    requiresAttachments: false,
    report: null,
    usage: null,
  } satisfies ClaudeHostWork;
  seedSerialQueueFixture(queue.stateStore, key, (state) => state.work.push(item));
  return item;
}

function seedPreviousWithdrawal(
  f: Fixture,
  scope: SerialQueueScope,
  item: ClaudeHostWork,
  result: "refused" | "unresolved",
) {
  const previous = { ...f.request(f.first, "queue-delete", item.id), serialQueueTarget: scope.key };
  persistScheduledClaimFixture(
    f.directory,
    previous.requestId,
    sessionId,
    controlReceiptFingerprint(claudeCommandFingerprintInput(previous)),
    deviceId,
    {
      operation: "queue-delete",
      workspaceId,
      executionMode: f.executionMode,
      runtimeBootId: f.first.bootId,
      expectedRevision,
    },
  );
  if (result === "refused")
    finishManagedCommand(f.directory, previous.requestId, {
      accepted: false,
      completed: false,
      requestId: previous.requestId,
      sessionId,
      runtimeBootId: previous.runtimeBootId,
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    });
}

function expectWithdrawalReceipt(
  after: ReturnType<Fixture["persisted"]>,
  before: ReturnType<Fixture["persisted"]>,
  item: ClaudeHostWork,
  requestId: string,
) {
  const root = after.commands.find((row) => row.request_id === item.originRequestId);
  const beforeRoot = before.commands.find((row) => row.request_id === item.originRequestId);
  const withdrawal = after.commands.find((row) => row.request_id === requestId);
  expect(root?.result).toBe(beforeRoot?.result);
  const event = JSON.parse(String(withdrawal?.evidence)).queueProofV1;
  expect(event).toMatchObject({
    kind: "withdraw",
    itemId: item.id,
    attemptRequestId: item.requestId,
    originRequestId: item.originRequestId,
  });
  expect(JSON.parse(String(root?.evidence)).queueTailV1).toEqual({
    requestId,
    digest: event.digest,
  });
  expect(
    after.commands.filter(
      (row) => row.request_id !== item.originRequestId && row.request_id !== requestId,
    ),
  ).toEqual(before.commands.filter((row) => row.request_id !== item.originRequestId));
}

const histories = [
  "clean",
  "prior refusal",
  "settled origin",
  "settled item",
  "unresolved withdrawal",
  "unconfirmed upload",
  "unconfirmed native send",
] as const;
const historicalShapes = providers.flatMap((agent) =>
  (["queue-add", "send"] as const).flatMap((source) =>
    (["same host", "reopened host"] as const).flatMap((host) =>
      histories.map((history) => ({ agent, source, host, history })),
    ),
  ),
);

it.each(historicalShapes)(
  "withdraws released text with exact history: $agent / $source / $host / $history",
  async ({ agent, source, host, history }) => {
    const f = await fixture(agent);
    const item = historicalText(f, source);
    const neighbor = await f.add(f.first, neighboringText);
    const queue = host === "same host" ? f.first : f.open("current-boot");
    const scope = queue.scope(sessionId)!;
    if (history === "prior refusal" || history === "unresolved withdrawal")
      seedPreviousWithdrawal(
        f,
        scope,
        item,
        history === "prior refusal" ? "refused" : "unresolved",
      );
    if (history === "settled origin" || history === "settled item")
      seedSerialQueueFixture(queue.stateStore, scope.key, (state) => {
        state.settledRequests.push(history === "settled origin" ? item.originRequestId : item.id);
      });
    if (history === "unconfirmed upload") {
      seedSerialQueueFixture(queue.stateStore, scope.key, (state) => {
        const stored = state.work[0]!;
        stored.requiresAttachments = true;
        stored.status = "unknown";
        stored.outcomeUnconfirmed = true;
      });
    } else if (history === "unconfirmed native send") {
      const attempt = queuedSendRequest(
        { ...f.request(f.first, "send"), requestId: item.requestId },
        item.input,
      );
      persistScheduledClaimFixture(
        f.directory,
        attempt.requestId,
        sessionId,
        scheduledSendFingerprint(attempt, f.executionMode),
        deviceId,
        {
          operation: "send",
          workspaceId,
          executionMode: f.executionMode,
          runtimeBootId: f.first.bootId,
          expectedRevision,
        },
      );
      dispatchManagedCommand(f.directory, attempt.requestId);
    }

    const allowed = history === "clean" || history === "prior refusal";
    const storedItem = queue.stateStore.peek(scope.key)!.work[0]!;
    const proof = f.read((database) =>
      readQueuePrivateEvidence(database, storedItem, { ...scope, executionMode: f.executionMode }),
    );
    if (allowed) expect(proof).toMatchObject({ status: "verified", priorFormatRoot: true });
    else expect(proof.status).toBe("invalid");
    const visible = () =>
      queue.listForDevice(sessionId, 100, deviceId).data.find((entry) => entry.id === item.id);
    if (allowed) {
      const renderHost = host === "same host" ? queue : f.first;
      const offered = renderHost.listForDevice(sessionId, 100, deviceId).data;
      expect(offered.find((entry) => entry.id === item.id)?.actions?.delete.available).toBe(true);
    }

    const before = f.persisted(scope);
    const request = f.request(queue, "queue-delete", item.id);
    if (!allowed) {
      expect(await queue.control(request)).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "control-outcome-unconfirmed",
      });
      const after = f.persisted(scope);
      expect(after.queue).toEqual(before.queue);
      expect(after.commands.filter((row) => row.request_id !== request.requestId)).toEqual(
        before.commands,
      );
      expect(visible()?.text).toBe(text);
    } else {
      const reply = await queue.control(request);
      expect(reply).toMatchObject({ accepted: true, completed: true });
      expect(visible()).toBeUndefined();
      const after = f.persisted(scope);
      const state = JSON.parse(String(after.queue)) as ClaudeHostState;
      const old = JSON.parse(String(before.queue)) as ClaudeHostState;
      expect(state.work).toEqual([neighbor]);
      expect(state.settledRequests).toEqual([...old.settledRequests, item.originRequestId]);
      expect(state.bootId).toBe(queue.bootId);
      expect(state.revision).toBe(old.revision + (old.bootId === queue.bootId ? 1 : 2));
      expectWithdrawalReceipt(after, before, item, request.requestId);
      const reopened = f.open("receipt-recheck-boot");
      expect(await reopened.control({ ...request, runtimeBootId: reopened.bootId })).toEqual(reply);
      expect(f.persisted(scope)).toEqual(after);
      expect(await queue.control(f.request(queue, "queue-resume"))).toMatchObject({
        accepted: true,
      });
      const [scheduled] = await queue.scheduleList();
      expect(scheduled?.next?.itemId).toBe(neighbor.id);
    }
    expect(f.frames).toEqual([]);
  },
);

const withdrawalObservations = [
  { name: "definite refusal", extra: {}, evidence: false, allowed: true },
  { name: "legacy unknown", extra: { outcome: "unknown" }, evidence: false, allowed: false },
  { name: "completed", extra: { completed: true }, evidence: false, allowed: false },
  {
    name: "native observation",
    extra: { nativeRequestId: "external" },
    evidence: true,
    allowed: false,
  },
  { name: "wrong result owner", extra: { requestId: "other" }, evidence: false, allowed: false },
  { name: "wrong evidence owner", extra: { requestId: "other" }, evidence: true, allowed: false },
] as const;

it.each(withdrawalObservations)(
  "honors only an uncontested historical withdrawal refusal: $name",
  async ({ extra, evidence, allowed }) => {
    const f = await fixture("antigravity");
    const item = historicalText(f, "queue-add");
    const queue = f.first;
    const scope = queue.scope(sessionId)!;
    const neighbor = await f.add(queue, neighboringText);
    seedPreviousWithdrawal(f, scope, item, "refused");
    seedSerialQueueFixture(queue.stateStore, scope.key, (_state, db) => {
      const column = evidence ? "evidence" : "result";
      const previous = db
        .prepare(
          "SELECT request_id, evidence, result FROM managed_commands WHERE json_extract(evidence,'$.operation')='queue-delete'",
        )
        .get()!;
      db.prepare(`UPDATE managed_commands SET ${column}=? WHERE request_id=?`).run(
        JSON.stringify({ ...JSON.parse(String(previous[column])), ...extra }),
        previous.request_id,
      );
    });
    const before = f.persisted(scope);
    const request = f.request(queue, "queue-delete", item.id);
    const result = await queue.control(request);
    if (allowed) {
      expect(result).toMatchObject({ accepted: true, completed: true });
      const after = f.persisted(scope);
      expectWithdrawalReceipt(after, before, item, request.requestId);
      expect(queue.stateStore.peek(scope.key)!.work).toEqual([neighbor]);
      const reopened = f.open("refusal-check");
      expect(await reopened.control({ ...request, runtimeBootId: reopened.bootId })).toEqual(
        result,
      );
      expect(f.persisted(scope)).toEqual(after);
    } else {
      expect(result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(f.persisted(scope).queue).toEqual(before.queue);
      expect(
        f.persisted(scope).commands.filter((row) => row.request_id !== request.requestId),
      ).toEqual(before.commands);
    }
    expect(f.frames).toEqual([]);
  },
);

it.each(["proven unrelated", "unbound target", "contradictory unrelated"] as const)(
  "separates proven unrelated withdrawals from ambiguous receipts: %s",
  async (shape) => {
    const f = await fixture("antigravity");
    const queue = f.first;
    const scope = queue.scope(sessionId)!;
    const target = historicalText(f, "queue-add");
    const neighbor = await f.add(queue, neighboringText);
    const unrelated = f.request(queue, "queue-delete", neighbor.id);
    expect(await queue.control(unrelated)).toMatchObject({ accepted: true });
    if (shape !== "proven unrelated") {
      seedSerialQueueFixture(queue.stateStore, scope.key, (_state, database) => {
        if (shape === "unbound target")
          database
            .prepare(`UPDATE managed_commands
          SET evidence=json_remove(evidence,'$.queueProofV1') WHERE request_id=?`)
            .run(unrelated.requestId);
        else
          database
            .prepare(`UPDATE managed_commands SET
          result=json_set(result,'$.outcome','unknown') WHERE request_id=?`)
            .run(unrelated.requestId);
      });
    }
    const request = f.request(queue, "queue-delete", target.id);
    const before = f.persisted(scope);
    const reply = await queue.control(request);
    expect(reply).toMatchObject({ accepted: shape === "proven unrelated" });
    const after = f.persisted(scope);
    if (shape === "proven unrelated")
      expectWithdrawalReceipt(after, before, target, request.requestId);
    else {
      expect(after.queue).toEqual(before.queue);
      expect(after.commands.filter((row) => row.request_id !== request.requestId)).toEqual(
        before.commands,
      );
    }
    const reopened = f.open("different-reopen");
    expect(await reopened.control({ ...request, runtimeBootId: reopened.bootId })).toEqual(reply);
    expect(f.persisted(scope)).toEqual(after);
    expect(f.frames).toEqual([]);
  },
);

const clippedHistoryShapes = providers.flatMap((agent) =>
  [false, true].map((itemAlreadySettled) => ({ agent, itemAlreadySettled })),
);

it.each(clippedHistoryShapes)(
  "decides withdrawal before clipping the same after-list: $agent/$itemAlreadySettled",
  async ({ agent, itemAlreadySettled }) => {
    const f = await fixture(agent);
    const item = historicalText(f, "queue-add");
    const queue = f.first;
    const scope = queue.scope(sessionId)!;
    const neighbor = await f.add(queue, neighboringText);
    const suffix = Array.from({ length: 199 }, (_, index) => `unrelated-${index}`);
    const proposed = [...suffix, item.originRequestId!];
    seedSerialQueueFixture(queue.stateStore, scope.key, (state) => {
      state.settledRequests = [itemAlreadySettled ? item.id : "old-unrelated", ...suffix];
    });
    const request = f.request(queue, "queue-delete", item.id);
    const before = f.persisted(scope);
    const submit = () =>
      submitterWithdrawal(f, scope, request, (draft) => {
        draft.work = [neighbor];
        draft.settledRequests = proposed;
        return {};
      });
    if (itemAlreadySettled) {
      expect(submit).toThrow("control-outcome-unconfirmed");
      expect(f.persisted(scope)).toEqual(before);
      expect(await queue.control(request)).toMatchObject({ accepted: false });
      expect(f.persisted(scope).queue).toEqual(before.queue);
    } else {
      const reply = submit();
      expect(reply).toMatchObject({ accepted: true, completed: true });
      const after = f.persisted(scope);
      expect(JSON.parse(String(after.queue))).toMatchObject({
        work: [neighbor],
        settledRequests: proposed,
      });
      expectWithdrawalReceipt(after, before, item, request.requestId);
      const reopened = f.open("clipped-history-restart");
      expect(await reopened.control({ ...request, runtimeBootId: reopened.bootId })).toEqual(reply);
      expect(f.persisted(scope)).toEqual(after);
    }
    expect(f.frames).toEqual([]);
  },
);

const collisions = [
  "none",
  "stable item",
  "origin",
  "attempt",
  "attempt used as origin",
  "incomplete origin",
] as const;
type Collision = (typeof collisions)[number];

function insertPeer(
  database: DatabaseSync,
  scope: SerialQueueScope,
  state: ClaudeHostState,
  collision: Collision,
  relation: "peer session" | "peer physical queue",
) {
  const ours = state.work[0]!;
  const item = {
    ...ours,
    id: collision === "stable item" ? ours.id : randomUUID(),
    requestId: collision === "attempt" ? ours.requestId : randomUUID(),
    originRequestId:
      collision === "origin" || collision === "incomplete origin"
        ? ours.originRequestId
        : collision === "attempt used as origin"
          ? ours.requestId
          : randomUUID(),
    input: "Independent peer input",
  };
  const session = relation === "peer session" ? "different-session" : sessionId;
  const key = serialQueueKey(session, { ...scope, nativeId: "other-native" });
  database.prepare("INSERT INTO claude_host_states(session_id,record) VALUES(?,?)").run(
    key,
    JSON.stringify({
      ...state,
      work: [collision === "incomplete origin" ? { ...item, requestId: undefined } : item],
    }),
  );
  return key;
}

const routes = ["public", "internal preauthorized", "submitter alone"] as const;

function submitterWithdrawal(
  f: Fixture,
  scope: SerialQueueScope,
  request: ReturnType<Fixture["request"]>,
  removeTarget: (state: ClaudeHostState) => object,
  prepareFault?: (database: DatabaseSync) => void,
) {
  return f.read((database) => {
    beginManagedLedgerWrite(database);
    try {
      const raw = database
        .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
        .get(scope.key)?.record;
      const original = JSON.parse(String(raw)) as ClaudeHostState;
      const boot = request.runtimeBootId;
      const committer = beginQueueStoreCommit(
        database,
        scope.key,
        String(raw),
        original,
        () => boot,
      );
      const receipt = {
        sessionId,
        executionMode: f.executionMode,
        runtimeBootId: boot,
        expectedRevision,
      };
      const command = { ...request, serialQueueTarget: scope.key };
      const call = localHostQueueCommand(
        scope.key,
        boot,
        [command, workspaceId, removeTarget, false, receipt],
        scope,
      );
      if (prepareFault) prepareFault(database);
      const apply = () => {
        const result = call.apply(original, database, () => {});
        committer.stage(original, call.intent!());
        expect(committer.commit()).toBe(true);
        return result;
      };
      const result = prepareFault ? expect(apply).toThrow("control-outcome-unconfirmed") : apply();
      database.exec("COMMIT");
      return result;
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
    }
  });
}

function withdrawFromState(state: ClaudeHostState, item: ClaudeHostWork) {
  state.work = state.work.filter(({ id }) => id !== item.id);
  state.settledRequests.push(item.originRequestId!);
  return {};
}

const ownershipShapes = providers.flatMap((agent) =>
  (["peer session", "peer physical queue"] as const).flatMap((relation) =>
    collisions.flatMap((collision) =>
      routes.map((route) => ({ agent, relation, collision, route })),
    ),
  ),
);

it.each(ownershipShapes)(
  "binds ordinary withdrawal to exclusive ownership: $agent / $relation / $collision / $route",
  async ({ agent, relation, collision, route }) => {
    const f = await fixture(agent);
    const queue = f.first;
    const target = await f.add(queue, text);
    const neighbor = await f.add(queue, neighboringText);
    const scope = queue.scope(sessionId)!;
    const receipt = {
      sessionId,
      executionMode: f.executionMode,
      runtimeBootId: queue.bootId,
      expectedRevision,
    };
    const candidate = { ...scope, executionMode: f.executionMode };
    const peerKey = seedSerialQueueFixture(queue.stateStore, scope.key, (state, database) =>
      insertPeer(database, scope, state, collision, relation),
    );
    const request = f.request(queue, "queue-delete", target.id);
    const owns = f.read((database) => {
      const current = queue.stateStore.peek(scope.key)!;
      return queueEvidenceSnapshot(database, current.work, candidate).ownership(
        [target.id, target.requestId, target.originRequestId],
        { requireOrigin: true },
      );
    });
    const allowed = collision === "none";
    expect(owns === "P").toBe(allowed);

    const submit = async (input = request) => {
      const command = { ...input, serialQueueTarget: scope.key };
      if (route === "public") return queue.control(input);
      if (route === "internal preauthorized")
        return queue.stateStore.serialCommand(
          scope,
          command,
          workspaceId,
          (state, database) => {
            authorizeSerialQueueEdit(database, candidate, state, state.work[0]!, input);
            return withdrawFromState(state, target);
          },
          false,
          receipt,
        );
      return submitterWithdrawal(f, scope, input, (state) => withdrawFromState(state, target));
    };

    const before = f.persisted(scope);
    if (allowed) {
      const result = await submit();
      expect(result).toMatchObject({ accepted: true, completed: true });
      const after = f.persisted(scope);
      expect(JSON.parse(String(after.queue)).work).toEqual([neighbor]);
      expectWithdrawalReceipt(after, before, target, request.requestId);
      expect(await queue.control(request)).toEqual(result);
      expect(f.persisted(scope)).toEqual(after);
    } else {
      let refusal;
      if (route === "public") {
        refusal = await submit();
        expect(refusal).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      } else await expect(submit()).rejects.toThrow("control-outcome-unconfirmed");
      const after = f.persisted(scope);
      expect(after.queue).toEqual(before.queue);
      expect(after.commands.filter((row) => row.request_id !== request.requestId)).toEqual(
        before.commands,
      );
      if (route !== "public") expect(after.commands).toEqual(before.commands);
      const isolated = new ClaudeHostStateStore(f.directory, queue.bootId);
      expect(isolated.peek(peerKey)?.work).toHaveLength(1);
      const storage = new DatabaseSync(managedLedgerPath(f.directory));
      try {
        expect(
          storage.prepare("DELETE FROM claude_host_states WHERE session_id=?").run(peerKey).changes,
        ).toBe(1);
      } finally {
        storage.close();
      }
      if (route === "public") {
        expect(await submit()).toEqual(refusal);
        expect(f.persisted(scope)).toEqual(after);
      }
      const retry = route === "public" ? f.request(queue, "queue-delete", target.id) : request;
      const outcome = await submit(retry);
      expect(outcome).toMatchObject({ accepted: true, completed: true });
      const recovered = f.persisted(scope);
      expect(JSON.parse(String(recovered.queue)).work).toEqual([neighbor]);
      expectWithdrawalReceipt(recovered, after, target, retry.requestId);
      const reloaded = f.open("retry-receipt-boot");
      expect(await reloaded.control({ ...retry, runtimeBootId: reloaded.bootId })).toEqual(outcome);
      expect(f.persisted(scope)).toEqual(recovered);
    }
    expect(f.frames).toEqual([]);
  },
);

it.each(providers)(
  "rechecks the historical root after inserting the withdrawal receipt: %s",
  async (agent) => {
    const f = await fixture(agent);
    const queue = f.first;
    const item = historicalText(f, "queue-add");
    const neighbor = await f.add(queue, neighboringText);
    const scope = queue.scope(sessionId)!;
    const request = f.request(queue, "queue-delete", item.id);
    const before = f.persisted(scope);
    submitterWithdrawal(
      f,
      scope,
      request,
      (state) => withdrawFromState(state, item),
      (database) => {
        database.exec(
          "CREATE TEMP TABLE prior_withdrawal_tail AS SELECT request_id,evidence FROM managed_commands",
        );
        database.exec(`CREATE TEMP TRIGGER restore_tail_after_receipt AFTER INSERT ON main.managed_commands
        WHEN json_extract(NEW.evidence,'$.queueProofV1.kind')='withdraw'
        BEGIN UPDATE managed_commands SET evidence=(
          SELECT evidence FROM prior_withdrawal_tail WHERE request_id=managed_commands.request_id
        ) WHERE request_id=json_extract(NEW.evidence,'$.queueProofV1.originRequestId'); END`);
      },
    );
    expect(f.persisted(scope)).toEqual(before);
    const reply = await queue.control(request);
    expect(reply).toMatchObject({ accepted: true, completed: true });
    const after = f.persisted(scope);
    expect(JSON.parse(String(after.queue)).work).toEqual([neighbor]);
    expectWithdrawalReceipt(after, before, item, request.requestId);
    expect(await queue.control(request)).toEqual(reply);
    expect(f.persisted(scope)).toEqual(after);
    expect(f.frames).toEqual([]);
  },
);

it("enumerates each historical-withdrawal and ownership crossing once", () => {
  expect(historicalShapes).toHaveLength(84);
  expect(ownershipShapes).toHaveLength(108);
  expect(new Set(historicalShapes.map((shape) => JSON.stringify(shape))).size).toBe(84);
  expect(new Set(ownershipShapes.map((shape) => JSON.stringify(shape))).size).toBe(108);
});

for (const agent of providers)
  for (const caseId of [
    "beforeRollback",
    "during",
    "undo",
    "after",
    "unrelated",
    "closed",
    "outer",
    "after-effect",
    "blocked-later-writer",
    "late-trigger",
  ])
    it("withdrawal final request ownership / " + agent + " / " + caseId, async () => {
      const f = await fixture(agent),
        q = f.first,
        scope = q.scope(sessionId)!,
        a = await f.add(q, text),
        b = await f.add(q, neighboringText);
      const request = f.request(q, "queue-delete", a.id),
        W = request.requestId,
        R = randomUUID(),
        I = randomUUID();
      const peer = (d: DatabaseSync) => {
        const claim = caseId === "unrelated" ? randomUUID() : W;
        const owner = { requestId: R, sessionId: "peer-session", fingerprint: "peer", deviceId };
        const evidence = {
          operation: "queue-add",
          runtimeBootId: q.bootId,
          executionMode: f.executionMode,
          workspaceId,
          expectedRevision,
        };
        finishControlReceiptInTransaction(d, {
          ...owner,
          result: {
            requestId: R,
            sessionId: owner.sessionId,
            runtimeBootId: q.bootId,
            accepted: true,
            completed: true,
            controlOutcome: "accepted",
            queuedSubmission: {
              id: I,
              status: "pending",
              requestId: claim,
              clientUserMessageId: R,
            },
          },
          evidence,
        });
      };
      let applied = false;
      let expectedRejection = false;
      const prior = f.persisted(scope);
      f.read((d) => {
        if (caseId === "late-trigger")
          d.exec(`
          CREATE TEMP TRIGGER insert_withdrawal_reference AFTER INSERT ON managed_commands
          WHEN NEW.request_id='${W}'
          BEGIN INSERT INTO managed_commands(request_id, session_id, phase, fingerprint, result, evidence)
          VALUES('${R}', 'peer-session', 'resolved', 'peer', json_object('queuedSubmission',
            json_object('id','${I}','requestId','${W}')),
            json_object('executionMode','devin-print')); END
        `);
        beginManagedLedgerWrite(d);
        try {
          if (caseId === "beforeRollback") {
            d.exec("savepoint pre");
            peer(d);
            d.exec("rollback to pre;release pre");
          }

          const init = JSON.parse(String(prior.queue)) as ClaudeHostState;
          const commit = beginQueueStoreCommit(
            d,
            scope.key,
            String(prior.queue),
            init,
            () => q.bootId,
          );
          const mutate = (state: ClaudeHostState, db: DatabaseSync) => {
            applied = true;
            authorizeSerialQueueEdit(
              db,
              { ...scope, executionMode: f.executionMode },
              state,
              state.work[0]!,
              request,
            );
            if (["during", "undo", "unrelated"].includes(caseId)) {
              db.exec("SAVEPOINT peerStep");
              peer(db);
              if (caseId === "undo") db.exec("ROLLBACK TO peerStep");
              db.exec("RELEASE peerStep");
            }
            state.work.shift();
            state.settledRequests.push(a.originRequestId!);
            return {};
          };
          const call = localHostQueueCommand(
            scope.key,
            q.bootId,
            [
              { ...request, serialQueueTarget: scope.key },
              workspaceId,
              mutate,
              false,
              {
                sessionId,
                executionMode: f.executionMode,
                runtimeBootId: q.bootId,
                expectedRevision,
              },
            ],
            scope,
          );
          call.apply(init, d, () => {});
          if (applied) commit.stage(init, call.intent!());
          if (caseId === "after" || caseId === "outer") peer(d);

          if (caseId === "late-trigger") {
            try {
              commit.commit();
            } catch (error) {
              if (
                !(error instanceof Error) ||
                error.message !== "request-id-reused-with-different-input"
              )
                throw error;
              expectedRejection = true;
            }
            if (expectedRejection) {
              expect(d.isTransaction).toBe(true);
              d.exec("COMMIT");
            } else d.exec("ROLLBACK");
            return;
          }
          if (applied) commit.commit();
          if (caseId === "after-effect") peer(d);
          if (caseId === "blocked-later-writer") {
            try {
              peer(d);
            } catch (error) {
              if (
                !(error instanceof Error) ||
                error.message !== "request-id-reused-with-different-input"
              )
                throw error;
              expectedRejection = true;
            }
            if (expectedRejection) d.exec("COMMIT");
            else d.exec("ROLLBACK");
            return;
          }
          if (caseId === "outer") {
            d.exec("ROLLBACK");
            return;
          }
          d.exec("COMMIT");
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
          if (d.isTransaction) d.exec("ROLLBACK");
        }
      });
      if (caseId === "blocked-later-writer" || caseId === "late-trigger")
        expect(expectedRejection).toBe(true);
      const post = f.persisted(scope);
      if (caseId === "outer") expect(prior).toEqual(post);
      const raw = JSON.parse(String(post.queue)) as ClaudeHostState,
        dbW = post.commands.find((r) => r.request_id === W),
        foreign = post.commands.find((r) => r.request_id === R);
      const ownedByOther =
        !!foreign && JSON.parse(String(foreign.result)).queuedSubmission.requestId === W;

      const rejected = ["during", "after", "outer", "after-effect", "late-trigger"].includes(
        caseId,
      );
      expect(!!dbW && ownedByOther).toBe(false);
      expect(raw.work).toEqual(rejected ? JSON.parse(String(prior.queue)).work : [b]);
      expect(dbW?.result ?? null).toEqual(rejected ? null : expect.any(String));
      if (rejected) expect(post).toEqual(prior);
      const reopened = f.open("reopened");
      await expect(
        reopened.control({ ...request, runtimeBootId: reopened.bootId }),
      ).resolves.toMatchObject({ accepted: true });
      expect(f.frames).toEqual([]);
    });

it.each(
  providers.flatMap((agent) =>
    (["queue-add", "queue-update", "personal"] as const).flatMap((operation) =>
      (
        [
          "success",
          "row abort",
          "row ignored",
          "row changed then failed",
          "invalid delta",
          "abandoned draft",
        ] as const
      ).map((boundary) => ({ agent, operation, boundary })),
    ),
  ),
)(
  "keeps a $agent $operation admission atomic through $boundary",
  async ({ agent, operation, boundary }) => {
    const f = await fixture(agent);
    const queue = f.first;
    const scope = queue.scope(sessionId)!;
    const first = await f.add(queue, text);
    await f.add(queue, neighboringText);
    const request = {
      ...f.request(
        queue,
        operation === "personal" ? "send" : operation,
        operation === "queue-update" ? first.id : undefined,
      ),
      text: "new local input",
    };
    const readInput = () => ({ input: request.text, requiresAttachments: false });
    const admission = personalSendAdmission(
      request,
      controlReceiptFingerprint(
        f.executionMode === "dsh-follower"
          ? stableDshWireValue({ ...request, runtimeBootId: undefined })
          : stableJson(request),
      ),
      workspaceId,
      f.executionMode,
    );
    let command: HostQueueCommand | undefined;
    if (operation !== "personal") {
      const capture = vi
        .spyOn(queue.stateStore, "serialCommand")
        .mockImplementationOnce((_scope, ...args) => {
          command = args;
          throw new Error("capture compound command");
        });
      try {
        await expect(queue.control(request)).rejects.toThrow("capture compound command");
      } finally {
        capture.mockRestore();
      }
      expect(command).toBeDefined();
    }
    const before = f.persisted(scope);
    const parentCommit = f.read((db) => {
      beginManagedLedgerWrite(db);
      db.exec(
        "CREATE TABLE independent_write(value TEXT); INSERT INTO independent_write VALUES('kept')",
      );
      try {
        const state = JSON.parse(String(before.queue)) as ClaudeHostState;
        const commit = beginQueueStoreCommit(
          db,
          scope.key,
          String(before.queue),
          state,
          () => queue.bootId,
        );
        let stage: () => void;
        if (command) {
          const action = localHostQueueCommand(scope.key, queue.bootId, command, scope);
          expect(action.apply(state, db, () => {})).toMatchObject({ accepted: true });
          stage = () => commit.stage(state, action.intent!());
        } else {
          expect(
            enqueuePersonalSend(db, state, admission, readInput, {}, queue.bootId, scope.key),
          ).toMatchObject({
            appended: true,
          });
          stage = () =>
            commit.stage(state, {
              action: "admit",
              requestId: request.requestId,
              scope,
              send: admission,
            });
        }
        if (boundary === "abandoned draft") {
          const flush = () => db.exec("COMMIT");
          const rejected = (() => {
            try {
              flush();
              return false;
            } catch {
              return true;
            }
          })();
          if (rejected && db.isTransaction) db.exec("ROLLBACK");
          return { rejected, kept: false };
        }
        if (boundary === "invalid delta") {
          state.work[1]!.input = "unrelated edit";
          expect(stage).toThrow("control-outcome-unconfirmed");
        } else {
          stage();
          if (boundary === "success") {
            expect(commit.commit()).toBe(true);
          } else {
            const timing = boundary === "row changed then failed" ? "AFTER" : "BEFORE";
            const failure =
              boundary === "row ignored" ? "IGNORE" : "FAIL, 'induced queue store failure'";
            db.exec(`CREATE TEMP TRIGGER q16_store_error ${timing} UPDATE ON main.claude_host_states
            BEGIN SELECT RAISE(${failure}); END`);
            expect(() => commit.commit()).toThrow();
          }
        }
        db.exec("COMMIT");
        return { rejected: false, kept: true };
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
    });
    expect(parentCommit.rejected).toBe(boundary === "abandoned draft");
    if (parentCommit.kept)
      expect(f.read((db) => db.prepare("SELECT value FROM independent_write").get()?.value)).toBe(
        "kept",
      );
    if (boundary !== "success") expect(f.persisted(scope)).toEqual(before);
    const reopened = f.open(queue.bootId);
    if (operation === "personal") {
      expect(
        reopened.tryQueuePersonalSend(reopened.scope(sessionId)!, admission, readInput()),
      ).toMatchObject({
        accepted: true,
        status: "queued",
      });
    } else {
      expect(await reopened.control(request)).toMatchObject({ accepted: true });
    }
    const after = JSON.parse(String(f.persisted(scope).queue)) as ClaudeHostState;
    expect(after.work.filter(({ input }) => input === request.text)).toHaveLength(1);
    expect(after.work).toHaveLength(operation === "queue-update" ? 2 : 3);
    expect(f.frames).toEqual([]);
  },
);

const receiptOrderCases = providers.flatMap((agent) =>
  (["edit first", "withdrawal first", "different number", "rolled back edit"] as const).map(
    (order) => ({ agent, order }),
  ),
);

it.each(receiptOrderCases)(
  "enforces withdrawal number ownership in both orders / $agent / $order",
  async ({ agent, order }) => {
    const target = await fixture(agent);
    const item = await target.add(target.first, text);
    const neighbor = await target.add(target.first, neighboringText);
    const scope = target.first.scope(sessionId)!;
    const donor = await fixture(agent);
    const source = await donor.add(donor.first, "Independent draft");
    const edit = donor.request(donor.first, "queue-update", source.id);
    expect(await donor.first.control({ ...edit, text: "A later edition" })).toMatchObject({
      accepted: true,
    });
    const old = donor
      .persisted(donor.first.scope(sessionId)!)
      .commands.find((row) => row.request_id === edit.requestId);
    if (!old) throw new Error("fixture editing receipt unavailable");
    const evidence = JSON.parse(String(old.evidence));
    const result = JSON.parse(String(old.result));
    expect(evidence.queueProofV1).toMatchObject({
      kind: "edit",
      previousRequestId: source.originRequestId,
    });
    const requestId = order === "different number" ? randomUUID() : source.originRequestId!;
    const withdrawal = { ...target.request(target.first, "queue-delete", item.id), requestId };
    const remove = (queue: SerialSessionQueue) =>
      queue.control({ ...withdrawal, runtimeBootId: queue.bootId });
    const before = target.persisted(scope);
    if (order === "withdrawal first" || order === "different number")
      expect((await remove(target.first)).accepted).toBe(true);
    target.read((database) => {
      beginManagedLedgerWrite(database);
      try {
        const apply = () =>
          finishControlReceiptInTransaction(database, {
            requestId: edit.requestId,
            sessionId,
            deviceId,
            fingerprint: String(old.fingerprint),
            evidence,
            result,
          });
        if (order === "withdrawal first")
          expect(apply).toThrow("request-id-reused-with-different-input");
        else apply();
        database.exec(order === "rolled back edit" ? "ROLLBACK" : "COMMIT");
      } finally {
        if (database.isTransaction) database.exec("ROLLBACK");
      }
    });
    if (order === "edit first")
      expect(target.read((db) => queueAttemptOwned(db, requestId))).toBe(true);
    const reopened = target.open("another-host");
    expect((await remove(reopened)).accepted).toBe(order !== "edit first");
    const after = target.persisted(scope);
    const storedWithdrawal = after.commands.find((row) => row.request_id === requestId);
    const storedEdit = after.commands.find((row) => row.request_id === edit.requestId);
    if (order === "edit first") {
      expect(storedWithdrawal).toBeUndefined();
      expect(after.queue).toBe(before.queue);
    } else {
      expect(storedWithdrawal?.phase).toBe("resolved");
      expect(reopened.list(sessionId).data.map(({ id }) => id)).toEqual([neighbor.id]);
    }
    if (order === "edit first" || order === "different number") {
      expect(storedEdit?.evidence).toBe(old.evidence);
      expect(storedEdit?.result).toBe(old.result);
    } else expect(storedEdit).toBeUndefined();
    expect(target.frames).toEqual([]);
    expect(donor.frames).toEqual([]);
  },
);
