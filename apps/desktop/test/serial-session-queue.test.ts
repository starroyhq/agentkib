import {
  activationQueueKey,
  activationWorkTable,
} from "../../../packages/backend/src/sessions/provider-activation-work";
import { seedSerialQueueFixture } from "./fixtures/seed-serial-queue-fixture";
import {
  queuedSendRequest,
  scheduledSendFingerprint,
} from "../../../packages/backend/src/sessions/serial-queue-dispatch";
import {
  acceptScheduledFixture,
  persistScheduledClaimFixture,
} from "./fixtures/persist-scheduled-claim";
import { requireReadDeliveryDirectory } from "@agentkib/backend/read-delivery-ipc";
import { CodexHostQueue } from "../../../packages/backend/src/agents/codex/codex-host-queue";
import { observeCodexStart } from "../../../packages/backend/src/agents/codex/codex-worker-command";
import {
  admitAcpSend,
  admitManagedControl,
  antigravityManagedControlSchema,
} from "../../../packages/backend/src/sessions/control-admission";
import { REMOTE_ERROR_CODES, sessionProviderDeclaration } from "@agentkib/runtime-protocol";
import { createHash, randomUUID } from "node:crypto";
import { StatementSync } from "node:sqlite";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ClaudeHostScheduler } from "../electron/main/web/claude-scheduler";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import {
  queuedLeadReportAuthority,
  queuedLeadReportOrigin,
  retainReturnedLeadReport,
  type QueuedLeadReportAuthority,
} from "../../../packages/backend/src/orchestration/queued-lead-report";
import * as transitionAuthority from "../../../packages/backend/src/sessions/transition-authority";
import { beginQueueStoreCommit } from "../../../packages/backend/src/sessions/queue-store-commit";
import { permits } from "../../../packages/backend/src/sessions/evidence-adjudication";
import type { QueueScheduleIntent } from "../../../packages/backend/src/sessions/queue-schedule-commit";
import { seedLeadFixture } from "./fixtures/seed-lead-fixture";
import { WorkerDispatchLedger } from "../../../packages/backend/src/orchestration/worker-dispatch-ledger";
import { ProviderPolicy } from "../../../packages/backend/src/sessions/provider-policy";
import {
  initializeProviderWork,
  parkProviderWork,
} from "../../../packages/backend/src/sessions/provider-policy-work";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
  pruneManagedCommandReceipts,
  readManagedUsageLimit,
  saveManagedUsageLimit,
  withManagedLedgerReader,
} from "../../../packages/backend/src/managed-ledger";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import {
  controlReceiptFingerprint,
  stableDshWireValue,
  stableJson,
} from "../../../packages/backend/src/sessions/control-receipts";
import { claudeCommandFingerprintInput } from "../../../packages/backend/src/sessions/control-fingerprint";
import { replacementDispatchId } from "../../../packages/backend/src/sessions/scheduled-send-proof";
import { observeScheduledPreflightRefusal } from "../../../packages/backend/src/sessions/control-claim-observation";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import { acpPromptInput } from "../../../packages/backend/src/acp-prompt-attachments";
import { AttachmentStore } from "../electron/main/web/attachments";
import {
  defaultLeadScope,
  LeadRegistry,
} from "../../../packages/backend/src/orchestration-registry";
import {
  discardUnstartedWorkerTask,
  queuedWorkerTaskRequestId,
  registeredQueuedWorkerTask,
} from "../../../packages/backend/src/orchestration-turn-sources";
import {
  bindWorkerReportMessage,
  rememberWorkerReport,
} from "../../../packages/backend/src/worker-report-ledger";
import {
  SerialSessionQueue,
  type SerialQueueTarget,
} from "../../../packages/backend/src/sessions/serial-session-queue";
import {
  DshHostQueue,
  routeDshHostQueue,
} from "../../../packages/backend/src/agents/dsh/dsh-host-queue";
import type { DshBridge } from "../../../packages/backend/src/agents/dsh/dsh-bridge";
import { DshSessionProvider } from "../../../packages/backend/src/agents/dsh/session-provider";
import { capturePersonStop } from "../../../packages/backend/src/sessions/person-stop";
import {
  DshIdleAdmission,
  idlePromptReply,
} from "../../../packages/backend/src/agents/dsh/dsh-idle-admission";

const nextFixtureIds = vi.hoisted(() => [] as string[]);
vi.mock("node:crypto", async (load) => {
  const actual = await load<typeof import("node:crypto")>();
  return { ...actual, randomUUID: () => nextFixtureIds.shift() ?? actual.randomUUID() };
});

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function fixture(
  agent: SerialQueueTarget["agent"] = "devin",
  codex?: ConstructorParameters<typeof SerialSessionQueue>[7],
  sessionId = "indexed-session",
) {
  const directory = await mkdtemp(path.join(tmpdir(), "agentkib-serial-queue-"));
  directories.push(directory);
  let target: SerialQueueTarget = { agent, workspaceId: "workspace", nativeId: "native" };
  let state: Record<string, unknown> = {
    sessionId,
    workspaceId: target.workspaceId,
    revision: 4,
    queuedCount: 0,
    status: "idle",
    sendEnabled: true,
  };
  const requests: Record<string, unknown>[] = [];
  const mode = {
    devin: "devin-print",
    antigravity: "antigravity-acp-managed",
    "deepseek-harness": "dsh-follower",
    codex: "codex-managed",
  }[agent];
  const send = vi.fn<ConstructorParameters<typeof SerialSessionQueue>[4]>(
    async (request, beforeNativeDispatch) => {
      const write = () => requests.push(request);
      if (codex) {
        beforeNativeDispatch();
        write();
        return { accepted: true };
      }
      return acceptScheduledFixture(
        directory,
        request,
        target.workspaceId,
        mode,
        beforeNativeDispatch,
        write,
      );
    },
  );
  const changed = vi.fn();
  const diagnostics: Record<string, unknown>[] = [];
  const open = (
    bootId: string,
    reportAuthority: QueuedLeadReportAuthority = {
      check: () => "send",
      return: () => {
        throw new Error("unexpected-return");
      },
    },
  ) =>
    new SerialSessionQueue(
      directory,
      bootId,
      () => target,
      async () => ({ ...state, runtimeBootId: bootId }),
      send,
      changed,
      undefined,
      codex,
      () => reportAuthority,
      { AGENTKIB_ENABLE_ACP_QUEUE_ATTACHMENTS: "1" },
      (id, event) => diagnostics.push({ sessionId: id, ...event }),
    );
  const queue = open("boot");
  const control =
    (owner = queue) =>
    (
      operation: string,
      fields = {},
      delegatedOrReport?: boolean | Parameters<SerialSessionQueue["control"]>[2],
    ) =>
      owner.control(
        {
          operation,
          sessionId,
          requestId: randomUUID(),
          deviceId: "device-a",
          expectedRevision: state.revision,
          runtimeBootId: owner.bootId,
          experimentalEnabled: true,
          ...fields,
        },
        delegatedOrReport === true,
        typeof delegatedOrReport === "object" ? delegatedOrReport : undefined,
      );
  const prepare = async (owner = queue) => {
    const [session] = await owner.scheduleList();
    const next = session!.next!;
    const fields = {
      sessionId,
      requestId: next.requestId,
      deviceId: next.deviceId,
      runtimeBootId: owner.bootId,
      expectedRevision: session!.revision,
      itemId: next.itemId,
    };
    const permit = await owner.schedule({ operation: "schedule-prepare", ...fields });
    return { operation: "schedule-dispatch", ...fields, permitId: permit.permitId };
  };
  return {
    directory,
    sessionId,
    mode,
    queue,
    send,
    open,
    control,
    prepare,
    send,
    requests,
    changed,
    diagnostics,
    scope: (next: SerialQueueTarget) => {
      target = next;
    },
    live: (next: Record<string, unknown>) => {
      state = { ...state, ...next };
    },
  };
}

function registerLead(f: Awaited<ReturnType<typeof fixture>>) {
  const registry = new LeadRegistry(f.directory, f.queue.bootId);
  const lead = registry.create({
    sessionId: f.sessionId,
    deviceId: "device-a",
    createdAt: "2026-12-07T00:00:00.000Z",
    paused: false,
    reason: null,
    scope: defaultLeadScope(["workspace"]),
  });
  return { registry, lead };
}

function registerWorker(
  f: Awaited<ReturnType<typeof fixture>>,
  agent: SerialQueueTarget["agent"] | "claude-code",
) {
  const registry = new LeadRegistry(f.directory, f.queue.bootId);
  const leadId = "project-lead";
  const laneId = randomUUID();
  const createdAt = new Date().toISOString();
  registry.create({
    sessionId: leadId,
    deviceId: "device-a",
    createdAt,
    paused: false,
    reason: null,
    scope: defaultLeadScope(["workspace"]),
  });
  registry.registerWorkers(
    leadId,
    () => [
      {
        id: laneId,
        sessionId: f.sessionId,
        name: "worker-1",
        agent,
        workspaceId: "workspace",
        policyId: null,
        title: null,
        createdAt,
        reportedTurns: [],
        lastReport: null,
      },
    ],
    null,
  );
  const lead = registry.get(leadId)!;
  const lane = lead.lanes[0]!;
  const ledger = new WorkerDispatchLedger(registry, vi.fn());
  onTestFinished(() => ledger.close());
  return {
    registry,
    leadId,
    register: (requestId: string) => {
      const task = { requestId, operation: "queue-add" as const, text: "fixture" };
      const remember = ledger.registerTask(
        lead,
        lane,
        task,
        undefined,
        task.text.length,
        undefined,
      );
      if (!remember) return false;
      remember();
      return true;
    },
    hold: (paused: boolean, deviceId?: string) =>
      registry.update(leadId, (lead) => {
        lead.paused = paused;
        lead.reason = paused ? "user-paused" : null;
        if (deviceId) lead.deviceId = deviceId;
      }),
    forget: (requestId: string) => {
      const database = openManagedLedger(f.directory)!;
      try {
        discardUnstartedWorkerTask(database, leadId, laneId, requestId);
      } finally {
        database.close();
      }
    },
  };
}

function reportPump(f: Awaited<ReturnType<typeof fixture>>, workspace: () => string) {
  const sent: string[] = [];
  const twoReports = Promise.withResolvers<void>();
  const service = new OrchestrationService(
    f.directory,
    f.queue.bootId,
    {
      control: async () => ({}),
      events: async () => [],
      live: async () => ({}),
      managed: async () => true,
      session: (id) => ({
        agent: "devin",
        workspaceId: id === f.sessionId ? "workspace" : workspace(),
      }),
      workspaces: () => [{ id: "workspace", name: "Fixture" }],
    },
    (id) => id === f.sessionId,
    (_id, _device, text) => {
      sent.push(text);
      if (sent.length === 2) twoReports.resolve();
      return false;
    },
  );
  const { lead } = registerLead(f);
  return { service, lead, sent, twoReports: twoReports.promise };
}

function codexReports(
  f: Awaited<ReturnType<typeof fixture>>,
  service: OrchestrationService,
  suppressWake = false,
) {
  const queue = new CodexHostQueue(
    f.directory,
    f.queue.bootId,
    () => ({ agent: "codex", workspaceId: "workspace", nativeId: "native", enabled: true }),
    async () => ({
      sessionId: f.sessionId,
      workspaceId: "workspace",
      runtimeBootId: f.queue.bootId,
      revision: 4,
      status: "idle",
      sendEnabled: true,
    }),
    f.send,
    f.changed,
    { reconcile: async () => ({ outcome: "unknown" }) },
    async () => ({ data: [], complete: true }),
    () => ({
      check: service.serialLeadReports.check,
      return(report, database) {
        const wake = service.serialLeadReports.return(report, database);
        if (!suppressWake) return wake;
      },
    }),
  );
  return {
    serial: queue.serial,
    list: (quotaHeld: boolean) =>
      queue
        .readPlan(f.sessionId, 100, undefined, () => quotaHeld)!
        .list(async () => ({
          kind: "page",
          page: { data: [], complete: true, nextCursor: null },
          directory: requireReadDeliveryDirectory("native-directory", f.directory),
        })),
    queue: (text: string, report?: { beforeDispatch(): void }) =>
      queue.control(
        {
          operation: "queue-add",
          sessionId: f.sessionId,
          deviceId: "device-a",
          requestId: randomUUID(),
          runtimeBootId: f.queue.bootId,
          expectedRevision: 4,
          experimentalEnabled: true,
          text,
        },
        false,
        () => {},
        report,
      ),
  };
}

// Match the previous queue format from before deterministic reservations and private proof.
function persistHistoricalQueue(
  f: Awaited<ReturnType<typeof fixture>>,
  text: string,
  originalRequestId = randomUUID(),
  operation: "queue-add" | "send" = "queue-add",
) {
  const { sessionId, directory, queue } = f;
  const key = queue.scope(sessionId)!.key;
  const deviceId = "device-a";
  const runtimeBootId = queue.bootId;
  const expectedRevision = 4;
  const id = operation === "send" ? originalRequestId : randomUUID();
  const attempt = randomUUID();
  const command = {
    operation,
    sessionId,
    requestId: originalRequestId,
    deviceId,
    runtimeBootId,
    expectedRevision,
    experimentalEnabled: true,
    ...(operation === "queue-add" && { serialQueueTarget: key }),
    text,
  };
  const encoded =
    operation === "queue-add"
      ? claudeCommandFingerprintInput(command)
      : f.mode === "dsh-follower"
        ? stableDshWireValue({ ...command, runtimeBootId: undefined })
        : stableJson(command);
  persistScheduledClaimFixture(
    directory,
    originalRequestId,
    sessionId,
    controlReceiptFingerprint(encoded),
    deviceId,
    {
      operation,
      workspaceId: "workspace",
      executionMode: f.mode,
      runtimeBootId,
      expectedRevision,
    },
  );
  const ack = {
    accepted: true,
    completed: false,
    controlOutcome: "accepted",
    requestId: originalRequestId,
    sessionId,
    runtimeBootId,
    ...(operation === "send" && { status: "queued" }),
    queuedSubmission: {
      id,
      requestId: attempt,
      clientUserMessageId: originalRequestId,
      status: "pending",
    },
  };
  finishManagedCommand(directory, originalRequestId, ack);
  seedSerialQueueFixture(queue.stateStore, key, (state) => {
    state.work.push({
      id,
      requestId: attempt,
      originRequestId: originalRequestId,
      deviceId,
      originDeviceId: deviceId,
      kind: "queue",
      status: "pending",
      input: text,
      createdAt: new Date().toISOString(),
      requiresAttachments: false,
      report: null,
      usage: null,
    });
    state.revision++;
  });
  return ack;
}

function recordScheduledSendClaim(
  f: Awaited<ReturnType<typeof fixture>>,
  request: Record<string, unknown>,
  mode: "antigravity-acp-managed" | "devin-print" | "dsh-follower",
  simulatePersistedConflict = false,
) {
  const encoded =
    mode === "dsh-follower"
      ? stableDshWireValue({ ...request, runtimeBootId: undefined })
      : stableJson(request);
  const claim = simulatePersistedConflict ? persistScheduledClaimFixture : claimManagedCommand;
  claim(
    f.directory,
    String(request.requestId),
    f.sessionId,
    controlReceiptFingerprint(encoded),
    String(request.deviceId),
    {
      operation: "send",
      workspaceId: "workspace",
      runtimeBootId: request.runtimeBootId,
      expectedRevision: request.expectedRevision,
      executionMode: mode,
    },
  );
}

function refuseRegisteredFixture(f: Awaited<ReturnType<typeof fixture>>, reason?: string) {
  f.send.mockImplementationOnce(async (request) => {
    const { requestId, sessionId, runtimeBootId } = request;
    recordScheduledSendClaim(f, request, f.mode);
    const reply = {
      requestId,
      sessionId,
      runtimeBootId,
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      ...(reason && { reason }),
    };
    finishManagedCommand(f.directory, requestId, reply);
    return reply;
  });
}

function expectQueueAdmission(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  expectedTail?: string,
) {
  if (!expectedTail) {
    expect(after).toEqual(before);
    return;
  }
  const evidence = JSON.parse(String(before?.evidence));
  const committed = JSON.parse(String(after?.evidence));
  expect(committed.queueTailV1).toMatchObject({
    requestId: expectedTail,
    digest: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(committed.queueTailV1.digest).not.toBe(evidence.queueTailV1.digest);
  expect({ ...after, evidence: { ...committed, queueTailV1: evidence.queueTailV1 } }).toEqual({
    ...before,
    evidence,
  });
}

async function pinnedUpload(f: Awaited<ReturnType<typeof fixture>>, text: string, image = false) {
  const store = new AttachmentStore(path.join(f.directory, "attachments"));
  const owner = { deviceId: "device-a", sessionId: f.sessionId };
  async function* bytes() {
    yield image
      ? Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE1sAAAAASUVORK5CYII=",
          "base64",
        )
      : Buffer.from("abc");
  }
  const { id, name, mime, size, version } = await store.upload(
    bytes(),
    owner,
    image ? "example.png" : "note.txt",
    image ? "image/png" : "text/plain",
    () => {},
  );
  const requestId = randomUUID();
  const input = await store.inputForAgent(
    owner.deviceId,
    f.sessionId,
    [id],
    text,
    "acp",
    requestId,
  );
  return { requestId, input, file: { type: "acpAttachment", id, name, mime, size, version } };
}

describe("host-scheduled inputs for providers with a serial queue", () => {
  it.each(["direct", "helper", "dynamic", "reflect", "sql"])(
    "refuses an unpermitted managed queue edit through %s while keeping ordinary updates usable",
    async (style) => {
      const f = await fixture("antigravity");
      const requestId = randomUUID();
      await f.control()("queue-add", { requestId, text: "Durable draft" });
      const key = f.queue.scope(f.sessionId)!.key;
      const prior = f.queue.stateStore.peek(key)!;
      const erase = (draft: { input: unknown }) => {
        draft.input = "";
      };
      if (style === "sql") {
        const database = openManagedLedger(f.directory)!;
        try {
          database.exec("BEGIN IMMEDIATE");
          expect(() =>
            database
              .prepare(
                "UPDATE claude_host_states SET record=json_set(record,'$.work[0].input','') WHERE session_id=?",
              )
              .run(key),
          ).toThrow("managed-record-permit-required");
        } finally {
          database.close();
        }
      } else {
        expect(() =>
          f.queue.stateStore.update(key, (state) => {
            const item = state.work[0]!;
            const field = ["in", "put"].join("") as "input";
            if (style === "direct") item.input = "";
            else if (style === "helper") erase(item);
            else if (style === "dynamic") item[field] = "";
            else Reflect.set(item, field, "");
            state.settledRequests.push(requestId);
          }),
        ).toThrow("control-outcome-unconfirmed");
      }
      expect(f.open("boot").stateStore.peek(key)).toEqual(prior);
      expect(f.requests).toHaveLength(0);
      f.queue.stateStore.update("ordinary-claude", (state) => {
        state.work.push(structuredClone(prior.work[0]!));
      });
      expect(f.queue.stateStore.peek("ordinary-claude")?.work[0]?.input).toBe("Durable draft");
    },
  );

  it.each(["before dispatch", "before completion"] as const)(
    "validates the current durable upload attempt %s",
    async (stage) => {
      const f = await fixture();
      const { requestId, input } = await pinnedUpload(f, "Bound upload");
      await f.control()("queue-add", { requestId, input });
      const pending = await f.prepare();
      const read = () =>
        f.queue.receipt(
          readControlReceipt(f.directory, {
            requestId,
            deviceId: "device-a",
          }),
        );
      let finish: (() => void) | undefined;
      let verifyStarted: (() => void) | undefined;
      const db = openManagedLedger(f.directory)!;
      onTestFinished(() => db.close());
      const attemptId = String(pending.requestId);
      const changeDevice = db.prepare("UPDATE managed_commands SET device_id=? WHERE request_id=?");
      f.send.mockImplementationOnce(
        async (request, dispatch, _policy, _item, _check, attachment) => {
          recordScheduledSendClaim(f, request, f.mode);
          dispatch();
          dispatchManagedCommand(f.directory, attemptId);
          verifyStarted = () => attachment!.started("bound-turn");
          if (stage === "before dispatch") changeDevice.run("other-device", attemptId);
          else verifyStarted();
          finish = () => attachment!.ended("bound-turn");
          const reply = {
            accepted: true,
            completed: false,
            controlOutcome: "accepted",
            requestId: attemptId,
            runtimeBootId: request.runtimeBootId,
            sessionId: request.sessionId,
          };
          if (stage === "before completion") finishManagedCommand(f.directory, attemptId, reply);
          return reply;
        },
      );
      const result = await f.queue.schedule(pending);
      const uploadState = () =>
        db
          .prepare(
            "SELECT json_extract(evidence,'$.queuedSubmission.status') AS status FROM managed_commands WHERE request_id=?",
          )
          .get(requestId)?.status;
      if (stage === "before dispatch") {
        expect(verifyStarted).toBeTypeOf("function");
        expect(verifyStarted).toThrow("control-outcome-unconfirmed");
        expect(uploadState()).toBeNull();
      } else {
        expect(result).toMatchObject({ accepted: true });
        expect(uploadState()).toBe("dispatched");
        const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
        onTestFinished(() => warning.mockRestore());
        changeDevice.run("other-device", attemptId);
        finish!();
        expect(read()).toMatchObject({ completionObserved: false });
        expect(uploadState()).toBe("dispatched");
        changeDevice.run("device-a", attemptId);
        finish!();
        expect(read()).toMatchObject({ completionObserved: true, turnId: "bound-turn" });
        expect(uploadState()).toBe("completed");
      }
    },
  );

  it.each(["attachment-started", "attachment-ended"] as const)(
    "requires an independent %s permit to change the stored upload evidence",
    async (action) => {
      const f = await fixture();
      const { requestId, input } = await pinnedUpload(f, "Keep pinned");
      await f.control()("queue-add", { requestId, input });
      const ready = await f.prepare();
      const read = () =>
        withManagedLedgerReader(f.directory, (database) => {
          const row = database
            .prepare(
              "SELECT json_extract(evidence,'$.queuedSubmission') AS upload FROM managed_commands WHERE request_id=?",
            )
            .get(requestId);
          expect(row).toBeDefined();
          return typeof row?.upload === "string" ? JSON.parse(row.upload) : row?.upload;
        });
      expect(read()).toBeNull();
      const dispatched = {
        id: ready.itemId,
        requestId: ready.requestId,
        turnId: "one-native-turn",
        status: "dispatched",
      };
      let finish: (() => void) | undefined;
      const realAuthority = transitionAuthority.transitionAuthority;
      let refusals = 0;
      const refuse = vi.spyOn(transitionAuthority, "transitionAuthority");
      onTestFinished(() => refuse.mockRestore());
      refuse.mockImplementation(((intent: transitionAuthority.TransitionIntent) => {
        if (intent.kind === "queue-evidence-write" && intent.write === action) {
          refusals++;
          return { effect: "reject" };
        }
        return (realAuthority as (value: transitionAuthority.TransitionIntent) => unknown)(intent);
      }) as typeof realAuthority);
      const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
      onTestFinished(() => warning.mockRestore());
      f.send.mockImplementationOnce(
        async (request, dispatch, _policy, _item, _check, attachment) => {
          recordScheduledSendClaim(f, request, f.mode);
          dispatch();
          const dispatchId = String(request.requestId);
          dispatchManagedCommand(f.directory, dispatchId);
          attachment!.started("one-native-turn");
          f.requests.push(request);
          finish = () => attachment!.ended("one-native-turn");
          const accepted = {
            accepted: true,
            completed: false,
            requestId: dispatchId,
            runtimeBootId: request.runtimeBootId,
            sessionId: request.sessionId,
            controlOutcome: "accepted",
          };
          finishManagedCommand(f.directory, dispatchId, accepted);
          return accepted;
        },
      );
      const result = await f.queue.schedule(ready);
      if (action === "attachment-started") {
        expect(refusals).toBe(1);
        expect(result).toMatchObject({ controlOutcome: "unknown" });
        expect(f.requests).toHaveLength(0);
        expect(read()).toBeNull();
      } else {
        expect(result).toMatchObject({ accepted: true });
        expect(f.requests).toHaveLength(1);
        expect(read()).toEqual(dispatched);
        finish!();
        expect(refusals).toBe(1);
        expect(read()).toEqual(dispatched);
        refuse.mockRestore();
        finish!();
        expect(read()).toEqual({ ...dispatched, status: "completed" });
        const completion = f.queue.receipt(
          readControlReceipt(f.directory, { requestId, deviceId: "device-a" }),
        );
        expect(completion).toMatchObject({ completionObserved: true, turnId: "one-native-turn" });
      }
    },
  );

  it("consumes the attachment association permit on the real dispatch path", async () => {
    const f = await fixture();
    const { requestId, input } = await pinnedUpload(f, "Bound association");
    await f.control()("queue-add", { requestId, input });
    const ready = await f.prepare();
    let consumed:
      | {
          permit: transitionAuthority.TransitionPermit;
          action: string;
          objectId: string;
          writeSet: readonly string[];
        }
      | undefined;
    const original = transitionAuthority.consumeTransitionPermit;
    const consume = vi.spyOn(transitionAuthority, "consumeTransitionPermit");
    consume.mockImplementation((permit, action, objectId, writeSet) => {
      if (action === "attachment-started") consumed = { permit, action, objectId, writeSet };
      return original(permit, action, objectId, writeSet);
    });
    onTestFinished(() => consume.mockRestore());
    f.send.mockImplementationOnce(async (request, dispatch, _policy, _item, _check, attachment) => {
      recordScheduledSendClaim(f, request, f.mode);
      dispatch();
      dispatchManagedCommand(f.directory, request.requestId);
      attachment!.started("bound-native-turn");
      const accepted = {
        accepted: true,
        completed: false,
        requestId: request.requestId,
        runtimeBootId: request.runtimeBootId,
        sessionId: request.sessionId,
        controlOutcome: "accepted",
      };
      finishManagedCommand(f.directory, request.requestId, accepted);
      return accepted;
    });

    await expect(f.queue.schedule(ready)).resolves.toMatchObject({ accepted: true });
    expect(
      consumed,
      JSON.stringify(
        consume.mock.calls.map(([, action, objectId, writeSet]) => ({
          action,
          objectId,
          writeSet,
        })),
      ),
    ).toBeDefined();
    const spent = consumed!;
    expect(spent.action).toBe("attachment-started");
    expect(spent.writeSet).toEqual(["command:attachment-started"]);
    expect(() => original(spent.permit, spent.action, spent.objectId, spent.writeSet)).toThrow(
      "transition-permit-mismatch",
    );
    const upload = withManagedLedgerReader(f.directory, (database) =>
      database
        .prepare(
          "SELECT json_extract(evidence,'$.queuedSubmission.status') AS status FROM managed_commands WHERE request_id=?",
        )
        .get(requestId),
    );
    expect(upload?.status).toBe("dispatched");
  });

  it.each(["devin", "antigravity"] as const)(
    "keeps %s upload references over pause and restart without exposing them or accepting edits",
    async (agent) => {
      const f = await fixture(agent);
      const kinds = { image: true, files: false };
      const live = { features: { attachments: { available: true, attachmentKinds: kinds } } };
      expect(f.queue.features(f.sessionId, live, true)["queue-add"]).not.toHaveProperty(
        "attachmentKinds",
      );
      expect(f.queue.features(f.sessionId, live, true, true, true)["queue-add"]).toMatchObject({
        attachmentKinds: kinds,
      });
      expect(
        f.queue.features(f.sessionId, live, false, true, true)["queue-add"],
      ).not.toHaveProperty("attachmentKinds");
      expect(f.queue.features(f.sessionId, {}, true, true, true)["queue-add"]).not.toHaveProperty(
        "attachmentKinds",
      );
      const { requestId, input, file } = await pinnedUpload(f, "draft", true);
      for (const invalid of [
        [input[0], { ...file, path: "/private/unsafe" }],
        [input[0], file, file],
        [input[0], { ...file, version: "" }],
      ]) {
        await expect(f.control()("queue-add", { input: invalid, requestId })).rejects.toThrow(
          "invalid_attachments",
        );
      }
      await f.control()("queue-add", { input, requestId });
      const key = f.queue.scope(f.sessionId)!.key;
      const stored = f.queue.stateStore.peek(key)?.work[0]!.input;
      expect.soft(stored).toEqual([input[0], { ...file, type: "acpQueuedAttachmentV1" }]);
      const item = f.queue.list(f.sessionId).data[0]!;
      expect(item).toMatchObject({
        hasAttachments: true,
        text: "draft",
        input: [input[0], { type: "image" }],
        actions: { update: { available: false }, delete: { available: true } },
      });
      expect(JSON.stringify(item)).not.toContain(file.id);
      expect(
        await f.control()("queue-update", { queuedSubmissionId: item.id, text: "edited" }),
      ).toMatchObject({ accepted: false });
      expect(f.queue.stateStore.peek(key)?.settledRequests).toEqual([]);
      await f.control()("queue-pause");
      const reopened = f.open("new-boot");
      expect(await reopened.scheduleList()).toMatchObject([{ paused: true, next: null }]);
      await f.control(reopened)("queue-resume");
      f.send.mockImplementationOnce(async (request, dispatch) => {
        recordScheduledSendClaim(f, request, f.mode);
        dispatch();
        dispatchManagedCommand(f.directory, request.requestId);
        f.requests.push(request);
        return { accepted: false, controlOutcome: "unknown" };
      });
      await reopened.schedule(await f.prepare(reopened));
      expect(f.requests).toMatchObject([{ input }]);
      const next = f.open("next-boot");
      expect.soft(next.list(f.sessionId)).toMatchObject({
        paused: true,
        data: [
          {
            id: item.id,
            status: "unknown",
            hasAttachments: true,
            actions: { update: { available: false }, delete: { available: false } },
          },
        ],
      });
      expect
        .soft(await f.control(next)("queue-delete", { queuedSubmissionId: item.id }))
        .toMatchObject({
          controlOutcome: "not-dispatched",
          reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
        });
      expect(next.stateStore.peek(key)?.work[0]).toMatchObject({ id: item.id, input: stored });
      expect(next.stateStore.peek(key)?.settledRequests).not.toContain(requestId);
      seedSerialQueueFixture(next.stateStore, key, (state) => {
        state.work[0]!.requiresAttachments = false;
      });
      expect(next.list(f.sessionId).data[0]).toMatchObject({
        hasAttachments: true,
        actions: { delete: { available: false } },
      });
      expect(await f.control(next)("queue-delete", { queuedSubmissionId: item.id })).toMatchObject({
        controlOutcome: "not-dispatched",
        reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
      });
      expect(
        next.receipt(readControlReceipt(f.directory, { requestId, deviceId: "device-a" })),
      ).toMatchObject({
        completionObserved: false,
        turnId: null,
      });
      expect(await next.scheduleList()).toMatchObject([{ next: null }]);
      expect(f.send).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["devin", "antigravity"] as const)(
    "keeps %s mixed and file-only queue rows unreadable to the direct prompt decoder",
    async (agent) => {
      const f = await fixture(agent);
      for (const caption of ["caption", ""]) {
        const { requestId, input, file } = await pinnedUpload(f, caption);
        const text = { type: "text", text: caption };
        for (const invalid of [
          [file, text],
          [text, file, text],
        ]) {
          await expect(f.control()("queue-add", { input: invalid, requestId })).rejects.toThrow(
            "invalid_attachments",
          );
        }
        await f.control()("queue-add", { input, requestId });
        const key = f.queue.scope(f.sessionId)!.key;
        const stored = f.queue.stateStore.peek(key)?.work.at(-1)!.input;
        expect
          .soft(stored)
          .toEqual([...input.slice(0, -1), { ...file, type: "acpQueuedAttachmentV1" }]);
        if (!Array.isArray(stored)) throw new Error("expected queued references");
        await expect(
          acpPromptInput(f.directory, undefined, stored, {
            image: true,
            embeddedContext: true,
            resourceLink: true,
          }),
        ).rejects.toThrow("invalid_attachments");
      }
      expect(f.queue.list(f.sessionId).data).toHaveLength(2);
    },
  );

  it.each(["queue-add", "send"] as const)(
    "requires an upload bound to the %s request before accepting a queued attachment",
    async (operation) => {
      const f = await fixture();
      f.live({ status: "running", sendEnabled: false });
      const { input } = await pinnedUpload(f, "caption");
      const requestId = randomUUID();
      const result =
        operation === "queue-add"
          ? f.control()(operation, { input, requestId })
          : f.queue.tryQueueAcpSend(
              {
                operation,
                requestId,
                input,
                deviceId: "device-a",
                sessionId: f.sessionId,
                runtimeBootId: "boot",
                expectedRevision: 4,
                experimentalEnabled: true,
              },
              requestId,
            );
      await expect(result).rejects.toThrow("attachment_changed");
      expect(f.queue.list(f.sessionId).data).toEqual([]);
      expect(f.requests).toEqual([]);
    },
  );

  it.each(["queue-add", "send"] as const)(
    "ties %s attachment settlement to its original device and request, across dispatch attempts",
    async (operation) => {
      const f = await fixture();
      const deviceId = "device-a";
      const read = (requestId: string, device = deviceId) =>
        f.queue.receipt(readControlReceipt(f.directory, { requestId, deviceId: device }));
      async function enqueue() {
        const { requestId, input } = await pinnedUpload(f, "");
        if (operation === "send") {
          f.live({ status: "running", sendEnabled: false });
          const request = {
            operation,
            requestId,
            deviceId,
            input,
            sessionId: f.sessionId,
            runtimeBootId: "boot",
            expectedRevision: 4,
            experimentalEnabled: true,
          };
          await f.queue.tryQueueAcpSend(request, controlReceiptFingerprint(stableJson(request)));
          f.live({ status: "idle", sendEnabled: true });
        } else await f.control()("queue-add", { input, requestId });
        expect(read(requestId)).toMatchObject({ found: true, completionObserved: false });
        return { requestId, input };
      }
      const { requestId: cancelled } = await enqueue();
      const { requestId: pending, input } = await enqueue();
      const [first] = f.queue.list(f.sessionId).data;
      const withdrawn = await f.prepare();
      expect(f.queue.list(f.sessionId).data[0]).toMatchObject({
        id: first!.id,
        status: "claimed",
        actions: { delete: { available: false } },
      });
      expect(await f.control()("queue-delete", { queuedSubmissionId: first!.id })).toMatchObject({
        controlOutcome: "not-dispatched",
      });
      await f.control()("queue-pause");
      await f.control()("queue-delete", { queuedSubmissionId: first!.id });
      await f.control()("queue-resume");
      await expect(f.queue.schedule(withdrawn)).rejects.toThrow("schedule-permit-unavailable");
      expect(f.requests).toEqual([]);
      expect(read(cancelled)).toMatchObject({ completionObserved: true, turnId: null });
      expect(read(pending)).toMatchObject({ completionObserved: false, turnId: null });
      const prepared = await f.prepare();
      expect(prepared.requestId).not.toBe(pending);
      let finish: (turn: string) => void;
      f.send.mockImplementationOnce(
        async (request, dispatch, _policy, _item, _check, attachment) => {
          recordScheduledSendClaim(f, request, "devin-print");
          dispatch();
          f.requests.push(request);
          dispatchManagedCommand(f.directory, String(request.requestId));
          attachment!.started("turn");
          finish = (turn) => attachment!.ended(turn);
          const receipt = {
            accepted: true,
            completed: false,
            requestId: request.requestId,
            runtimeBootId: request.runtimeBootId,
            sessionId: request.sessionId,
          };
          finishManagedCommand(f.directory, String(request.requestId), receipt);
          return receipt;
        },
      );
      await f.queue.schedule(prepared);
      expect(read(pending, "device-b")).toMatchObject({ found: false });
      expect(read(pending)).toMatchObject({ completionObserved: false, turnId: null });
      finish!("other-turn");
      expect(read(pending)).toMatchObject({ completionObserved: false, turnId: null });
      finish!("turn");
      expect(read(pending)).toMatchObject({ completionObserved: true, turnId: "turn" });
      expect(f.requests).toMatchObject([{ input }]);
    },
  );

  it.each(["unknown", "accepted"])(
    "holds an early matching terminal until the attempt is confirmed (%s)",
    async (outcome) => {
      const f = await fixture();
      const { requestId, input } = await pinnedUpload(f, "early");
      const read = () =>
        f.queue.receipt(readControlReceipt(f.directory, { requestId, deviceId: "device-a" }));
      await f.control()("queue-add", { requestId, input });
      let early: unknown;
      f.send.mockImplementationOnce(
        async (request, dispatch, _policy, _item, _check, attachment) => {
          recordScheduledSendClaim(f, request, "devin-print");
          dispatch();
          const id = String(request.requestId);
          dispatchManagedCommand(f.directory, id);
          attachment!.started("early");
          attachment!.ended("early");
          early = read();
          const receipt = {
            accepted: outcome === "accepted",
            completed: false,
            controlOutcome: outcome,
            requestId: id,
            sessionId: request.sessionId,
            runtimeBootId: request.runtimeBootId,
          };
          finishManagedCommand(f.directory, id, receipt);
          return receipt;
        },
      );
      await f.queue.schedule(await f.prepare());
      expect(early).toMatchObject({ completionObserved: false });
      expect(read()).toMatchObject({ completionObserved: outcome === "accepted" });
      if (outcome === "unknown")
        expect(f.queue.list(f.sessionId).data).toMatchObject([{ status: "unknown" }]);
    },
  );

  it.each(["missing", "malformed", "lost-flag", "direct-reference"])(
    "retains a queued attachment with %s evidence instead of silently sending text",
    async (fault) => {
      const f = await fixture();
      const text = { type: "text", text: "must not be sent alone" };
      const { requestId, input, file } = await pinnedUpload(f, text.text);
      await f.control()("queue-add", { input, requestId });
      const key = f.queue.scope(f.sessionId)!.key;
      const prepared = await f.prepare();
      const corrupted = seedSerialQueueFixture(f.queue.stateStore, key, (state) => {
        const work = state.work[0]!;
        if (fault === "lost-flag") work.requiresAttachments = false;
        else if (fault === "direct-reference") work.input = [text, file];
        else if (fault === "missing") work.input = text.text;
        else work.input = [text, { ...file, type: "acpQueuedAttachmentV1", version: "" }];
        return structuredClone(work.input);
      });
      const result = await f.queue.schedule(prepared);
      expect(result).toMatchObject({
        accepted: false,
        reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
      });
      expect(f.requests).toEqual([]);
      expect(await f.queue.scheduleList()).toMatchObject([{ next: null }]);
      expect(f.queue.list(f.sessionId)).toMatchObject({
        data: [
          {
            id: prepared.itemId,
            hasAttachments: true,
            actions: { update: { available: false } },
          },
        ],
      });
      const beforeEdit = f.queue.stateStore.peek(key)?.work[0]!.input;
      expect(beforeEdit).toEqual(corrupted);
      expect(JSON.stringify(f.queue.list(f.sessionId))).not.toContain(file.id);
      expect(
        await f.control()("queue-update", { queuedSubmissionId: prepared.itemId, text: "replace" }),
      ).toMatchObject({ controlOutcome: "not-dispatched" });
      expect(f.queue.stateStore.peek(key)?.work[0]?.input).toEqual(beforeEdit);
    },
  );

  const unknownCodexAttempt = { reconcile: async () => ({ outcome: "unknown" as const }) };

  it.each([
    ["devin", undefined],
    ["antigravity", undefined],
    ["deepseek-harness", undefined],
    ["codex", unknownCodexAttempt],
  ] as const)(
    "keeps %s pending work paused after a person stops and releases a prepared permit",
    async (agent, codex) => {
      const f = await fixture(agent, codex);
      await f.control()("queue-add", { text: "First" });
      await f.control()("queue-add", { text: "Second" });
      const first = await f.prepare();

      f.queue.stopUserQueue(f.sessionId);

      expect(f.queue.list(f.sessionId)).toMatchObject({
        paused: true,
        requiresResume: true,
        reason: "cancelled",
        data: [{ id: first.itemId, status: "pending" }, { status: "pending" }],
      });
      await expect(f.queue.schedule(first)).rejects.toThrow("schedule-permit-unavailable");
      expect(f.requests).toEqual([]);
      const reopened = f.open("new-boot");
      expect(await reopened.scheduleList()).toMatchObject([{ paused: true, next: null }]);
      expect(await f.control(reopened)("queue-resume")).toMatchObject({
        accepted: true,
        resumeOutcome: "applied",
        pauseScope: "provider",
        recovery: "dispatch-after-turn",
      });
      expect(f.diagnostics.at(-1)).toMatchObject({
        sessionId: f.sessionId,
        scope: "provider",
        reason: "cancelled",
        source: "user",
        resumeOutcome: "applied",
        queueRevision: reopened.stateStore.peek(reopened.scope(f.sessionId)!.key)?.revision,
        pendingReports: null,
      });
      const resumed = await f.prepare(reopened);
      expect(resumed.itemId).toBe(first.itemId);
      expect(resumed.permitId).not.toBe(first.permitId);
      expect(await reopened.schedule(resumed)).toMatchObject({ accepted: true });
      expect(await reopened.schedule(await f.prepare(reopened))).toMatchObject({ accepted: true });
      expect(f.requests).toHaveLength(2);
      expect(reopened.list(f.sessionId)).toMatchObject({ paused: false, data: [] });
    },
  );

  it("uses the persisted queue revision and redacts an unrecognized pause reason", async () => {
    const f = await fixture();
    await f.control()("queue-add", { text: "private draft" });
    await f.control()("queue-pause");
    const state = () => f.queue.stateStore.peek(f.queue.scope(f.sessionId)!.key)!;
    expect(f.diagnostics).toEqual([
      {
        sessionId: f.sessionId,
        scope: "provider",
        reason: "user-paused",
        source: "user",
        queueRevision: state().revision,
        pendingReports: null,
        resumeOutcome: "held",
      },
    ]);
    await f.queue.schedule({
      operation: "schedule-pause",
      sessionId: f.sessionId,
      deviceId: "device-a",
      runtimeBootId: f.queue.bootId,
      requestId: randomUUID(),
      reason: "fixture-unregistered-reason",
    });
    expect(state().reason).toBe("fixture-unregistered-reason");
    const original = state().work;
    expect(await f.control()("queue-resume")).toMatchObject({ resumeOutcome: "applied" });
    expect(f.diagnostics.at(-1)).toMatchObject({
      reason: "unknown",
      source: "recovery",
      queueRevision: state().revision,
    });
    expect(state().work).toEqual(original);
    expect(f.requests).toEqual([]);
  });

  it("only pauses with pending work and preserves a stronger settings pause", async () => {
    const f = await fixture();
    const scope = f.queue.scope(f.sessionId)!;
    f.queue.stopUserQueue(f.sessionId);
    expect(f.queue.stateStore.peek(scope.key)).toBeNull();

    await f.control()("queue-add", { text: "First" });
    await f.queue.schedule({
      operation: "schedule-pause",
      sessionId: f.sessionId,
      requestId: randomUUID(),
      runtimeBootId: f.queue.bootId,
      deviceId: "device-a",
      reason: "unsupported-model",
    });
    f.queue.stopUserQueue(f.sessionId);
    expect(f.queue.list(f.sessionId)).toMatchObject({ paused: true, reason: "unsupported-model" });
    await f.queue.observeSettings(f.sessionId, Promise.resolve({ accepted: true }));
    expect(f.queue.list(f.sessionId)).toMatchObject({ paused: true, reason: "unsupported-model" });
    expect(await f.control()("queue-resume")).toMatchObject({ accepted: true });
    expect(await f.queue.scheduleList()).toMatchObject([
      { paused: false, next: expect.anything() },
    ]);
  });

  it("keeps a fenced Codex add unconfirmed when the person stops before native start", async () => {
    const f = await fixture("codex", unknownCodexAttempt);
    await f.control()("queue-add", { text: "In flight" });
    const first = await f.prepare();
    f.send.mockImplementationOnce(async (_request, dispatch, _restrict, _item, assertCurrent) => {
      dispatch();
      f.queue.stopUserQueue(f.sessionId);
      expect(assertCurrent).toThrow("schedule-paused");
      return { accepted: false, controlOutcome: "unknown" };
    });
    expect(await f.queue.schedule(first)).toMatchObject({ controlOutcome: "unknown" });
    expect(f.queue.list(f.sessionId)).toMatchObject({
      paused: true,
      reason: "cancelled",
      data: [{ id: first.itemId, requestId: first.requestId, status: "unknown" }],
    });
    await expect(f.control()("queue-resume")).rejects.toThrow("control-outcome-unconfirmed");
  });

  it("shows the stronger Codex quota hold and retains the stop after quota recovers", async () => {
    const f = await fixture("codex", unknownCodexAttempt);
    const { service } = reportPump(f, () => "workspace");
    try {
      const host = codexReports(f, service);
      await host.queue("Next");
      expect(await host.list(true)).toMatchObject({
        paused: true,
        reason: "usage-limit",
        requiresResume: false,
      });
      host.serial.stopUserQueue(f.sessionId);
      expect(await host.list(true)).toMatchObject({ paused: true, reason: "usage-limit" });
      expect(await host.list(false)).toMatchObject({
        paused: true,
        reason: "cancelled",
        requiresResume: true,
      });
    } finally {
      await service.close();
    }
  });

  it("uses the DSH native stop's dispatch signal and skips forwarded stops", async () => {
    const f = await fixture("deepseek-harness");
    await f.control()("queue-add", { text: "Next" });
    const atStop: Array<boolean> = [];
    const native = vi.fn(async (value: Record<string, unknown>) => {
      if (value.operation === "queue-list") return { data: [] };
      capturePersonStop(String(value.requestId))?.();
      atStop.push(f.queue.list(f.sessionId).paused);
      return { accepted: true };
    });
    let capable = true;
    const bridge = {
      request: native,
      delegatedRequest: native,
      handles: (id: string) => id === f.sessionId,
      sessionOperations: new Map([["stop", native]]),
      supportsIdlePrompt: () => capable,
      live: () => ({ status: "idle", executionLocation: "terminal", queuedCount: 0 }),
    } as unknown as DshBridge;
    const dsh = new DshHostQueue(f.queue, bridge);
    const forwarded = vi.fn();
    const provider = new DshSessionProvider(bridge, forwarded, (request, origin) =>
      dsh.request(request, origin),
    );
    const stop = (requestId: string) => ({
      operation: "stop" as const,
      sessionId: f.sessionId,
      requestId,
      turnId: "native-turn",
      runtimeBootId: f.queue.bootId,
      expectedRevision: 4,
      experimentalEnabled: true,
    });
    await provider.orchestrationRequest(stop(randomUUID()), true, () => {});
    await provider.request(stop(randomUUID()));
    expect(atStop).toEqual([false, true]);
    expect(forwarded.mock.calls).toEqual([
      [f.sessionId, "stop"],
      [f.sessionId, "stop", true],
    ]);
    expect(f.queue.list(f.sessionId)).toMatchObject({
      paused: true,
      reason: "cancelled",
      data: [{ text: "Next" }],
    });
    const list = () =>
      dsh.request({ operation: "queue-list", sessionId: f.sessionId }, { kind: "person" });
    capable = false;
    expect(await list()).toMatchObject({ paused: true, reason: "queue-unavailable" });
    capable = true;
    expect(await list()).toMatchObject({ paused: true, reason: "cancelled" });
  });

  it.each([
    ["devin", undefined],
    ["antigravity", undefined],
    ["deepseek-harness", undefined],
    ["codex", unknownCodexAttempt],
  ] as const)(
    "dispatches %s queued delegations in order after a different device resumes the Lead",
    async (agent, codex) => {
      const f = await fixture(agent, codex);
      const lead = registerWorker(f, agent);
      const enqueue = async (text: string, delegated = false) => {
        const requestId = randomUUID();
        if (delegated) lead.register(requestId);
        expect(await f.control()("queue-add", { text, requestId }, delegated)).toMatchObject({
          accepted: true,
        });
      };
      await enqueue("Delegated first", true);
      await enqueue("Personal");
      await enqueue("Delegated second", true);
      const [first, personal, second] = f.queue.list(f.sessionId).data;
      lead.hold(true);
      expect(await f.queue.scheduleList()).toMatchObject([{ next: { itemId: personal!.id } }]);
      lead.hold(false, "device-b");
      const staleRequest = randomUUID();
      lead.register(staleRequest);
      expect(
        await f.control()("queue-add", { text: "New task from A", requestId: staleRequest }, true),
      ).toMatchObject({ accepted: false, reason: REMOTE_ERROR_CODES.delegationPaused });

      for (const item of [first, personal, second]) {
        const prepared = await f.prepare();
        expect(prepared.itemId).toBe(item!.id);
        expect(await f.queue.schedule(prepared)).toMatchObject({
          accepted: true,
          schedulePaused: false,
        });
      }
      expect(f.requests.map(({ text }) => text)).toEqual([
        "Delegated first",
        "Personal",
        "Delegated second",
      ]);
      expect(f.queue.list(f.sessionId)).toMatchObject({ paused: false, reason: null, data: [] });
    },
  );

  it.each([
    ["devin", false],
    ["antigravity", false],
    ["deepseek-harness", true],
  ] as const)(
    "settles only the removed %s delegation and card when registration is lost after prepare",
    async (agent, dropsRefusalReason) => {
      const f = await fixture(agent);
      const lead = registerWorker(f, agent);
      const observed = (requestId: string) =>
        withManagedLedgerReader(f.directory, (database) =>
          database
            .prepare("SELECT status,reason FROM worker_dispatches WHERE request_id=?")
            .get(requestId),
        );
      const origin = randomUUID();
      const otherOrigin = randomUUID();
      const dispatchChanged = vi.fn((_leadId: string) => ({
        removed: observed(origin),
        other: observed(otherOrigin),
        queue: f.queue.list(f.sessionId),
      }));
      const ledger = new WorkerDispatchLedger(lead.registry, dispatchChanged);
      onTestFinished(() => ledger.close());
      const current = lead.registry.get(lead.leadId)!;
      const queueTask = async (requestId: string, text: string) => {
        const task = { requestId, operation: "queue-add" as const, text };
        ledger.registerTask(
          current,
          current.lanes[0]!,
          task,
          undefined,
          task.text.length,
          undefined,
        )!();
        ledger.initial(task, { controlOutcome: "accepted" }, "queued");
        expect(await f.control()("queue-add", { text, requestId }, true)).toMatchObject({
          accepted: true,
        });
      };
      await queueTask(origin, "Delegated");
      await f.control()("queue-add", { text: "Personal" });
      await queueTask(otherOrigin, "Later delegation");
      expect(observed(origin)).toMatchObject({ status: "queued" });
      dispatchChanged.mockClear();
      const prepared = await f.prepare();
      f.send.mockImplementationOnce(async (request, dispatch, _policy, _item, drain) => {
        lead.forget(origin);
        if (!dropsRefusalReason) {
          dispatch();
          f.requests.push(request);
          return { accepted: true };
        }
        const permit = {
          id: randomUUID(),
          generation: randomUUID(),
          expiresAt: Date.now() + 10_000,
        };
        const admission = new DshIdleAdmission(
          "device-a",
          {
            type: "idle-prompt",
            commandId: randomUUID(),
            sessionId: f.sessionId,
            requestId: String(prepared.requestId),
            content: [{ type: "text", text: "Delegated" }],
            permit,
          },
          dispatch,
          { target: () => {}, drain },
        );
        const response = { destroyed: false, writableEnded: false, end: vi.fn() };
        const status = admission.authorize(permit, response, () => {}) ? "accepted" : "revoked";
        const native = idlePromptReply(admission.issued, { status });
        return {
          accepted: native.ok,
          reason: native.error,
          controlOutcome: native.ok ? "accepted" : "not-dispatched",
        };
      });

      expect(await f.queue.schedule(prepared)).toMatchObject({
        accepted: false,
        completed: true,
        reason: REMOTE_ERROR_CODES.accessChanged,
        controlOutcome: "not-dispatched",
      });
      expect(dispatchChanged).toHaveBeenCalledExactlyOnceWith(lead.leadId);
      expect(dispatchChanged.mock.results[0]?.value).toMatchObject({
        removed: { status: "not-dispatched", reason: REMOTE_ERROR_CODES.accessChanged },
        other: { status: "queued", reason: null },
        queue: {
          paused: false,
          reason: null,
          data: [
            { status: "pending", text: "Personal" },
            { status: "pending", text: "Later delegation" },
          ],
        },
      });
      expect(await f.queue.schedule(await f.prepare())).toMatchObject({ accepted: true });
      expect(await f.queue.schedule(await f.prepare())).toMatchObject({ accepted: true });
      expect(f.requests.map(({ text }) => text)).toEqual(["Personal", "Later delegation"]);
    },
  );

  it("checks the original registration of an edited Devin delegation", async () => {
    const f = await fixture("devin");
    const lead = registerWorker(f, "devin");
    const origin = randomUUID();
    lead.register(origin);
    await f.control()("queue-add", { text: "Delegated", requestId: origin }, true);
    await f.control()("queue-add", { text: "Personal" });
    const [item] = f.queue.list(f.sessionId).data;
    expect(
      await f.control()("queue-update", { queuedSubmissionId: item!.id, text: "Edited task" }),
    ).toMatchObject({ accepted: true });

    const prepared = await f.prepare();
    f.send.mockImplementationOnce(async (request, dispatch) => {
      lead.forget(origin);
      dispatch();
      f.requests.push(request);
      return { accepted: true };
    });
    expect(await f.queue.schedule(prepared)).toMatchObject({
      accepted: false,
      completed: true,
      reason: REMOTE_ERROR_CODES.accessChanged,
      controlOutcome: "not-dispatched",
    });
    expect(f.queue.list(f.sessionId)).toMatchObject({
      paused: false,
      data: [{ status: "pending", text: "Personal" }],
    });
    expect(await f.queue.schedule(await f.prepare())).toMatchObject({ accepted: true });
    expect(f.requests.map(({ text }) => text)).toEqual(["Personal"]);
  });

  async function heldEditFixture(
    serialAgent: SerialQueueTarget["agent"],
    column: "evidence" | "result" | null,
    workerAgent: Parameters<typeof registerWorker>[1] = serialAgent,
  ) {
    const f = await fixture(serialAgent);
    const lead = registerWorker(f, workerAgent);
    const origin = randomUUID();
    lead.register(origin);
    const control = f.control();
    await control("queue-add", { text: "Delegated", requestId: origin }, true);
    await control("queue-add", { text: "Personal" });
    const [delegated, personal] = f.queue.list(f.sessionId).data;
    expect(
      await control("queue-update", {
        queuedSubmissionId: delegated!.id,
        text: "Edited delegation",
      }),
    ).toMatchObject({ accepted: true });
    if (column) {
      const ledger = openManagedLedger(f.directory)!;
      try {
        ledger.prepare(`UPDATE managed_commands SET ${column}='{' WHERE request_id=?`).run(origin);
      } finally {
        ledger.close();
      }
    }
    lead.hold(true);
    return { f, delegated: delegated!, personal: personal! };
  }

  it.each([
    ["devin", null],
    ["devin", "evidence"],
    ["devin", "result"],
    ["antigravity", null],
    ["antigravity", "evidence"],
    ["antigravity", "result"],
  ] as const)(
    "holds edited %s delegations with original receipt damage in %s",
    async (agent, column) => {
      const { f, delegated, personal } = await heldEditFixture(agent, column);
      expect(await f.queue.scheduleList()).toMatchObject([{ next: { itemId: personal.id } }]);
      expect(await f.queue.schedule(await f.prepare())).toMatchObject({ accepted: true });
      expect(await f.queue.scheduleList()).toMatchObject([{ next: null }]);
      expect(f.requests.map(({ text }) => text)).toEqual(["Personal"]);
      expect(f.queue.list(f.sessionId).data).toMatchObject([
        { id: delegated.id, text: "Edited delegation", status: "pending" },
      ]);
    },
  );

  it("holds a Claude queue edit when the paused lane's add receipt is unreadable", async () => {
    const { f, personal } = await heldEditFixture("devin", "result", "claude-code");
    const store = new ClaudeHostStateStore(f.directory, f.queue.bootId);
    const [key] = store.keysWithPrefix("serial-session-queue:");
    const work = store.peek(key!)!.work;
    store.update(f.sessionId, (state) => {
      state.work = work;
    });
    expect(store.next(f.sessionId)?.id).toBe(personal.id);
  });

  it.each([
    "malformed edit evidence",
    "malformed add evidence",
    "malformed add result",
    "different edit session",
    "different add session",
    "different item ID",
    "unresolved add",
    "non-dispatch registration",
    "different worker lane",
  ] as const)("requires matching receipts to hold an edited item (%s)", async (mismatch) => {
    const f = await fixture("devin");
    const lead = registerWorker(f, "devin");
    const origin = randomUUID();
    const otherOrigin = randomUUID();
    lead.register(origin);
    lead.register(otherOrigin);
    const control = f.control();
    await control("queue-add", { text: "Delegated", requestId: origin }, true);
    await control("queue-add", { text: "Personal" });
    const [delegated, personal] = f.queue.list(f.sessionId).data;
    const delegatedEdit = randomUUID();
    const personalEdit = randomUUID();
    for (const [item, requestId, text] of [
      [delegated!, delegatedEdit, "Edited delegation"],
      [personal!, personalEdit, "Edited personal message"],
    ] as const) {
      expect(
        await control("queue-update", { queuedSubmissionId: item.id, requestId, text }),
      ).toMatchObject({ accepted: true });
    }
    claimManagedCommand(f.directory, otherOrigin, f.sessionId, "fixture", "device-a", {
      operation: "queue-add",
    });
    finishManagedCommand(f.directory, otherOrigin, {
      accepted: true,
      queuedSubmission: { id: mismatch === "different item ID" ? randomUUID() : personal!.id },
    });
    const otherLane = randomUUID();
    if (mismatch === "different worker lane")
      lead.registry.update(lead.leadId, (record) => {
        record.lanes.push({
          ...record.lanes[0]!,
          id: otherLane,
          name: "worker-2",
          sessionId: "another-worker",
        });
      });
    const database = openManagedLedger(f.directory)!;
    try {
      switch (mismatch) {
        case "malformed edit evidence":
        case "malformed add evidence":
          database
            .prepare("UPDATE managed_commands SET evidence='{' WHERE request_id=?")
            .run(mismatch === "malformed edit evidence" ? personalEdit : otherOrigin);
          break;
        case "malformed add result":
          database
            .prepare("UPDATE managed_commands SET result='{' WHERE request_id=?")
            .run(otherOrigin);
          break;
        case "different edit session":
        case "different add session":
          database
            .prepare("UPDATE managed_commands SET session_id='another-worker' WHERE request_id=?")
            .run(mismatch === "different edit session" ? personalEdit : otherOrigin);
          break;
        case "unresolved add":
          database
            .prepare("UPDATE managed_commands SET phase='dispatched' WHERE request_id=?")
            .run(otherOrigin);
          break;
        case "non-dispatch registration":
          database
            .prepare(
              "UPDATE orchestration_worker_tasks SET source='host-forwarded' WHERE request_id=?",
            )
            .run(otherOrigin);
          break;
        case "different worker lane":
          database
            .prepare("UPDATE orchestration_worker_tasks SET lane_id=? WHERE request_id=?")
            .run(otherLane, otherOrigin);
      }
      expect(queuedWorkerTaskRequestId(database, f.sessionId, delegated!.id, delegatedEdit)).toBe(
        origin,
      );
      expect(queuedWorkerTaskRequestId(database, f.sessionId, personal!.id, personalEdit)).toBe(
        mismatch === "different worker lane" ? otherOrigin : undefined,
      );
      expect(registeredQueuedWorkerTask(database, f.sessionId, origin)).toBe(true);
      if (mismatch === "different worker lane")
        expect(registeredQueuedWorkerTask(database, f.sessionId, otherOrigin)).toBe(false);
    } finally {
      database.close();
    }
    lead.hold(true);
    // Delegation and content ownership are independent. Any competing receipt claiming
    // this item or corrupting its committed edit blocks delivery without assigning a lane.
    const unprovenOwnership = mismatch !== "different item ID";
    expect(await f.queue.scheduleList()).toMatchObject([
      { next: unprovenOwnership ? null : { itemId: personal!.id } },
    ]);
  });

  it.each(["not-dispatched", "unknown"] as const)(
    "settles a removed Codex delegation only on proven withdrawal (%s)",
    async (controlOutcome) => {
      const f = await fixture("codex", unknownCodexAttempt);
      const lead = registerWorker(f, "codex");
      const origin = randomUUID();
      lead.register(origin);
      await f.control()("queue-add", { text: "Delegated", requestId: origin }, true);
      await f.control()("queue-add", { text: "Personal" });
      const prepared = await f.prepare();
      f.send.mockImplementationOnce(async (_request, dispatch, _restrict, _item, assertCurrent) => {
        dispatch();
        lead.forget(origin);
        try {
          assertCurrent();
        } catch {
          return { accepted: false, controlOutcome };
        }
        throw new Error("expected missing task refusal before native start");
      });

      const result = await f.queue.schedule(prepared);
      if (controlOutcome === "unknown") {
        expect(result).toMatchObject({ controlOutcome: "unknown" });
        expect(f.queue.list(f.sessionId).data).toMatchObject([
          { id: prepared.itemId, status: "unknown" },
          { status: "pending", text: "Personal" },
        ]);
        expect(await f.queue.scheduleList()).toMatchObject([{ next: null }]);
        return;
      }
      expect(result).toMatchObject({
        accepted: false,
        completed: true,
        reason: REMOTE_ERROR_CODES.accessChanged,
        controlOutcome: "not-dispatched",
      });
      expect(f.queue.list(f.sessionId)).toMatchObject({
        paused: false,
        data: [{ status: "pending", text: "Personal" }],
      });
      expect(await f.queue.schedule(await f.prepare())).toMatchObject({ accepted: true });
      expect(f.requests.map(({ text }) => text)).toEqual(["Personal"]);
    },
  );

  it.each([
    "released",
    "generation changed",
    "edited then moved",
    "paused",
    "different device",
  ] as const)(
    "rechecks Codex report authorization after queue acceptance (%s)",
    async (scenario) => {
      const f = await fixture("codex", unknownCodexAttempt);
      const { service, lead } = reportPump(f, () => "workspace");
      try {
        const host = codexReports(f, service, scenario === "different device");
        const authorize = vi.fn();
        expect(await host.queue("Queued report", { beforeDispatch: authorize })).toMatchObject({
          accepted: true,
        });
        expect(await host.queue("Personal message")).toMatchObject({ accepted: true });
        if (scenario === "edited then moved") {
          const [report] = host.serial.list(f.sessionId).data;
          expect(
            await f.control(host.serial)("queue-update", {
              queuedSubmissionId: report!.id,
              text: "Edited report",
            }),
          ).toMatchObject({ accepted: true });
        }
        const attempt = await f.prepare(host.serial);
        if (
          scenario === "released" ||
          scenario === "generation changed" ||
          scenario === "edited then moved"
        ) {
          service.registry.remove(f.sessionId);
          if (scenario !== "released")
            service.registry.create({ ...lead, createdAt: "2026-12-07T00:01:00.000Z" });
        } else {
          service.registry.update(f.sessionId, (current) => {
            if (scenario === "paused") {
              current.paused = true;
              current.reason = "user-paused";
            } else {
              current.deviceId = "device-b";
            }
          });
        }
        expect(await host.serial.schedule(attempt)).toMatchObject({
          accepted: false,
          completed: true,
          controlOutcome: "not-dispatched",
          reason: REMOTE_ERROR_CODES.accessChanged,
        });
        expect(authorize).toHaveBeenCalledOnce();
        expect(f.requests).toEqual([]);
        expect(host.serial.list(f.sessionId).data.map(({ text }) => text)).toEqual([
          "Personal message",
        ]);
        expect(
          service.registry.get(f.sessionId)?.reportDeliveries?.map(({ text }) => text) ?? [],
        ).toEqual(
          scenario === "paused" || scenario === "different device" ? ["Queued report"] : [],
        );
      } finally {
        await service.close();
      }
    },
  );

  it.each(["withdrawn", "unknown"] as const)(
    "rechecks the Codex report before native start and handles withdrawal outcome %s",
    async (outcome) => {
      const f = await fixture("codex", unknownCodexAttempt);
      const { service } = reportPump(f, () => "workspace");
      try {
        const host = codexReports(f, service);
        await host.queue("Queued report", { beforeDispatch() {} });
        const attempt = await f.prepare(host.serial);
        const denied = Promise.withResolvers<unknown>();
        f.send.mockImplementationOnce(
          async (_request, beforeAdd, _restricted, _item, beforeStart) => {
            beforeAdd();
            service.pause(f.sessionId, "user-paused");
            try {
              beforeStart();
              f.requests.push({ text: "Unexpected native start" });
              return { accepted: true };
            } catch (error) {
              denied.resolve(error);
              return {
                accepted: false,
                controlOutcome: outcome === "withdrawn" ? "not-dispatched" : "unknown",
                reason:
                  outcome === "withdrawn"
                    ? REMOTE_ERROR_CODES.accessChanged
                    : REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
              };
            }
          },
        );
        expect(await host.serial.schedule(attempt)).toMatchObject({
          accepted: false,
          controlOutcome: outcome === "withdrawn" ? "not-dispatched" : "unknown",
        });
        expect(await denied.promise).toEqual(new Error(REMOTE_ERROR_CODES.accessChanged));
        expect(f.requests).toEqual([]);
        const kept = host.serial.list(f.sessionId).data;
        const handedBack = service.registry.get(f.sessionId)?.reportDeliveries ?? [];
        if (outcome === "withdrawn") {
          expect(kept).toEqual([]);
          expect(handedBack).toMatchObject([{ text: "Queued report" }]);
        } else {
          expect(kept).toMatchObject([
            { id: attempt.itemId, requestId: attempt.requestId, status: "unknown" },
          ]);
          expect(handedBack).toEqual([]);
        }
      } finally {
        await service.close();
      }
    },
  );

  it("retains or edits Codex attachments without projecting their paths", async () => {
    const f = await fixture("codex", unknownCodexAttempt);
    const attachment = { type: "localImage", path: path.join(f.directory, "image.png") };
    await f.control()("queue-add", {
      input: [{ type: "text", text: "with image" }, attachment],
    });
    const [item] = f.queue.list(f.sessionId).data;
    expect(item).toMatchObject({
      input: [{ type: "text", text: "with image" }, { type: "localImage" }],
      hasAttachments: true,
    });
    expect(item?.input[1]).toEqual({ type: "localImage" });
    await f.control()("queue-update", { queuedSubmissionId: item?.id, text: "edited" });
    await f.queue.schedule(await f.prepare());
    expect(f.requests).toEqual([
      expect.objectContaining({ input: [{ type: "text", text: "edited" }, attachment] }),
    ]);
  });

  it("binds retained Codex report details to the new native attempt after a refusal", async () => {
    const f = await fixture("codex", unknownCodexAttempt);
    const { service } = reportPump(f, () => "workspace");
    try {
      const host = codexReports(f, service);
      const text = "Queued Worker report";
      const reportId = randomUUID();
      expect(await host.queue(text, { beforeDispatch() {} })).toMatchObject({ accepted: true });
      const [queued] = host.serial.list(f.sessionId).data;
      expect(queued).toBeDefined();
      rememberWorkerReport(f.directory, f.sessionId, { reportId, text });
      // Restore the retained report IDs that require a native-message binding after rotation.
      const scope = host.serial.scope(f.sessionId)!;
      seedSerialQueueFixture(host.serial.stateStore, scope.key, (state) => {
        state.work.find(({ id }) => id === queued!.id)!.workerReportIds = [reportId];
      });
      const proof = (requestId: string) =>
        withManagedLedgerReader(f.directory, (database) =>
          database
            .prepare(
              "SELECT session_id,proof_type,report_ids FROM worker_report_messages WHERE proof_id=?",
            )
            .get(requestId),
        );
      expect(proof(queued!.requestId)).toBeUndefined();
      const attempt = await f.prepare(host.serial);
      f.send.mockImplementationOnce(async (_request, dispatch) => {
        dispatch();
        return { accepted: false, controlOutcome: "not-dispatched", reason: "session-busy" };
      });
      expect(await host.serial.schedule(attempt)).toMatchObject({
        controlOutcome: "not-dispatched",
      });
      const [retry] = host.serial.list(f.sessionId).data;
      expect(retry).toMatchObject({ id: queued!.id, status: "pending", text });
      expect(retry!.requestId).not.toBe(attempt.requestId);
      expect(proof(retry!.requestId)).toEqual({
        session_id: f.sessionId,
        proof_type: "native-message",
        report_ids: JSON.stringify([reportId]),
      });
    } finally {
      await service.close();
    }
  });

  it("withdraws a confirmed prior Codex attempt without clearing a manual pause", async () => {
    const reconcile = vi.fn(async () => ({ outcome: "not-dispatched" as const }));
    const f = await fixture("codex", { reconcile });
    await f.control()("queue-add", { text: "first" });
    await f.control()("queue-add", { text: "second" });
    const first = await f.prepare();
    f.send.mockImplementationOnce(async (_request, dispatch) => {
      dispatch();
      await f.control()("queue-pause");
      throw new Error("restart");
    });
    await f.queue.schedule(first);
    const reopened = f.open("new-boot");
    await reopened.scheduleList();
    await reopened.scheduleList();
    expect(reconcile).toHaveBeenCalledExactlyOnceWith(f.sessionId, first.requestId);
    expect(reopened.list(f.sessionId)).toMatchObject({
      paused: true,
      reason: "user-paused",
      data: [{ id: first.itemId, text: "first" }, { text: "second" }],
    });
    await f.control(reopened)("queue-resume");
    const retry = await f.prepare(reopened);
    expect(retry).toMatchObject({ itemId: first.itemId });
    expect(retry.requestId).not.toBe(first.requestId);
    await reopened.schedule(retry);
    expect(f.requests.map(({ text }) => text)).toEqual(["first"]);
  });

  it("keeps the native Codex fence through delete and resume until the attempt is settled", async () => {
    const reconcile = vi
      .fn<NonNullable<ConstructorParameters<typeof SerialSessionQueue>[7]>["reconcile"]>()
      .mockResolvedValue({ outcome: "not-dispatched" });
    const f = await fixture("codex", { reconcile });
    const control = f.control();
    await control("queue-add", { text: "Unconfirmed native add" });
    await control("queue-add", { text: "Next" });
    const first = await f.prepare();
    f.send.mockImplementationOnce(async (_request, dispatch) => {
      dispatch();
      throw new Error("lost reply after the native add");
    });
    expect(await f.queue.schedule(first)).toMatchObject({ controlOutcome: "unknown" });

    expect(f.queue.list(f.sessionId).data[0]).toMatchObject({
      id: first.itemId,
      status: "unknown",
      actions: {
        delete: { available: false, reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed },
      },
    });
    expect(await control("queue-delete", { queuedSubmissionId: first.itemId })).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
    });
    await expect(control("queue-resume")).rejects.toThrow("control-outcome-unconfirmed");
    expect(f.queue.list(f.sessionId).data[0]?.requestId).toBe(first.requestId);
    expect(f.requests).toEqual([]);

    await f.queue.scheduleList();
    expect(reconcile).toHaveBeenCalledExactlyOnceWith(f.sessionId, first.requestId);
    expect(await control("queue-delete", { queuedSubmissionId: first.itemId })).toMatchObject({
      accepted: true,
    });
    expect(await control("queue-resume")).toMatchObject({ accepted: true });
    expect(await f.queue.schedule(await f.prepare())).toMatchObject({ accepted: true });
    expect(f.requests.map(({ text }) => text)).toEqual(["Next"]);
  });

  it.each(["unknown", "read error"] as const)(
    "retries an unconfirmed Codex attempt after a first read of %s in the same process",
    async (firstRead) => {
      const reconcile = vi
        .fn<NonNullable<ConstructorParameters<typeof SerialSessionQueue>[7]>["reconcile"]>()
        .mockResolvedValue({ outcome: "not-dispatched" });
      if (firstRead === "unknown") reconcile.mockResolvedValueOnce({ outcome: "unknown" });
      else reconcile.mockRejectedValueOnce(new Error("temporary native read failure"));
      reconcile.mockResolvedValueOnce({ outcome: "unknown" });
      const f = await fixture("codex", { reconcile });
      await f.control()("queue-add", { text: "First" });
      const first = await f.prepare();
      f.send.mockImplementationOnce(async (_request, dispatch) => {
        dispatch();
        throw new Error("lost reply after the native add");
      });
      expect(await f.queue.schedule(first)).toMatchObject({ controlOutcome: "unknown" });

      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        await f.queue.scheduleList();
        expect(f.queue.list(f.sessionId).data[0]).toMatchObject({
          id: first.itemId,
          requestId: first.requestId,
          status: "unknown",
        });
        now += 1_000;
        await f.queue.scheduleList();
        expect(reconcile).toHaveBeenCalledOnce();
        now += 4_000;
        await f.queue.scheduleList();
        expect(reconcile).toHaveBeenCalledTimes(2);
        now += 9_999;
        await f.queue.scheduleList();
        expect(reconcile).toHaveBeenCalledTimes(2);
        now += 1;
        await f.queue.scheduleList();
      } finally {
        clock.mockRestore();
      }
      expect(reconcile.mock.calls).toEqual([
        [f.sessionId, first.requestId],
        [f.sessionId, first.requestId],
        [f.sessionId, first.requestId],
      ]);
      const recovered = f.queue.list(f.sessionId).data[0]!;
      expect(recovered).toMatchObject({ id: first.itemId, status: "pending" });
      expect(recovered.requestId).not.toBe(first.requestId);
      expect(f.requests).toEqual([]);
    },
  );

  it("retires a missing Codex delegation and keeps its card unconfirmed", async () => {
    const reconcile = vi.fn(async () => ({ outcome: "retired-unconfirmed" as const }));
    const f = await fixture("codex", { reconcile });
    const { registry, leadId } = registerWorker(f, "codex");
    const lead = registry.get(leadId)!;
    const ledger = new WorkerDispatchLedger(registry);
    const task = {
      requestId: randomUUID(),
      operation: "queue-add" as const,
      text: "Unconfirmed native add",
    };
    try {
      ledger.registerTask(lead, lead.lanes[0]!, task, undefined, task.text.length, undefined)!();
      const queue = new CodexHostQueue(
        f.directory,
        f.queue.bootId,
        () => ({ agent: "codex", workspaceId: "workspace", nativeId: "native", enabled: true }),
        async () => ({
          sessionId: f.sessionId,
          workspaceId: "workspace",
          runtimeBootId: f.queue.bootId,
          revision: 4,
          status: "idle",
          sendEnabled: true,
        }),
        f.send,
        () => {},
        { reconcile },
        async () => ({ complete: true, data: [] }),
      );
      const added = await queue.control(
        {
          ...task,
          sessionId: f.sessionId,
          deviceId: "device-a",
          runtimeBootId: f.queue.bootId,
          expectedRevision: 4,
          experimentalEnabled: true,
        },
        true,
        () => {},
      );
      expect(added).toMatchObject({ accepted: true });
      ledger.initial(task, { controlOutcome: "accepted" }, "queued");
      const card = () => {
        const db = openManagedLedger(f.directory)!;
        try {
          return db
            .prepare(`SELECT dispatch.status, dispatch.reason, item.work_id
            FROM worker_dispatches dispatch JOIN worker_dispatch_queue_items item ON item.dispatch_id=dispatch.request_id
            WHERE dispatch.request_id=?`)
            .get(task.requestId);
        } finally {
          db.close();
        }
      };
      expect(card()).toMatchObject({
        status: "queued",
        work_id: f.queue.list(f.sessionId).data[0]!.id,
      });
      await f.control()("queue-add", { text: "Next" });
      const first = await f.prepare();
      f.send.mockImplementationOnce(async (_request, dispatch) => {
        dispatch();
        throw new Error("lost reply after the native add");
      });
      expect(await f.queue.schedule(first)).toMatchObject({ controlOutcome: "unknown" });
      const reopened = f.open("new-boot");
      expect(await reopened.scheduleList()).toMatchObject([{ paused: true, next: null }]);
      expect(reconcile).toHaveBeenCalledExactlyOnceWith(f.sessionId, first.requestId);
      ledger.readReceipt(task.requestId);
      expect(card()).toMatchObject({
        status: "unknown",
        reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
        work_id: first.itemId,
      });
      const scope = reopened.scope(f.sessionId)!;
      expect(reopened.stateStore.peek(scope.key)?.work).toMatchObject([
        {
          id: first.itemId,
          requestId: first.requestId,
          status: "cancelled",
          outcomeUnconfirmed: true,
        },
        { status: "pending" },
      ]);
      expect(f.requests).toEqual([]);
      expect(await f.control(reopened)("queue-resume")).toMatchObject({ accepted: true });
      expect(await reopened.schedule(await f.prepare(reopened))).toMatchObject({ accepted: true });
      expect(f.requests.map(({ text }) => text)).toEqual(["Next"]);
    } finally {
      ledger.close();
    }
  });

  it.each(["before native write", "after a confirmed withdrawal"] as const)(
    "holds only the Codex delegation when the Lead stops %s",
    async (stage) => {
      const f = await fixture("codex", unknownCodexAttempt);
      const delegation = registerWorker(f, "codex");
      const task = randomUUID();
      delegation.register(task);
      await f.control()("queue-add", { text: "Delegated", requestId: task });
      await f.control()("queue-add", { text: "Personal first" });
      await f.control()("queue-add", { text: "Personal second" });
      const prepared = await f.prepare();
      f.send.mockImplementationOnce(async (_request, dispatch, _restrict, _item, assertCurrent) => {
        if (stage === "before native write") {
          delegation.hold(true);
          dispatch();
        } else {
          dispatch();
          delegation.hold(true);
          expect(assertCurrent).toThrow(REMOTE_ERROR_CODES.delegationPaused);
        }
        return {
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: REMOTE_ERROR_CODES.delegationPaused,
        };
      });

      expect(await f.queue.schedule(prepared)).toMatchObject({
        controlOutcome: "not-dispatched",
        reason: REMOTE_ERROR_CODES.delegationPaused,
        schedulePaused: false,
      });
      expect(f.queue.list(f.sessionId)).toMatchObject({
        paused: false,
        data: [
          { id: prepared.itemId, status: "pending", text: "Delegated" },
          { status: "pending", text: "Personal first" },
          { status: "pending", text: "Personal second" },
        ],
      });
      await f.queue.schedule(await f.prepare());
      await f.queue.schedule(await f.prepare());
      expect(f.requests.map(({ text }) => text)).toEqual(["Personal first", "Personal second"]);
      expect(await f.queue.scheduleList()).toMatchObject([
        { paused: false, pending: true, next: null },
      ]);
      delegation.hold(false);
      await f.queue.schedule(await f.prepare());
      expect(f.requests.map(({ text }) => text)).toEqual([
        "Personal first",
        "Personal second",
        "Delegated",
      ]);
    },
  );

  it("keeps the Codex fence when a held delegation has an unconfirmed native withdrawal", async () => {
    const f = await fixture("codex", unknownCodexAttempt);
    const delegation = registerWorker(f, "codex");
    const task = randomUUID();
    delegation.register(task);
    await f.control()("queue-add", { text: "Delegated", requestId: task });
    await f.control()("queue-add", { text: "Personal" });
    const prepared = await f.prepare();
    f.send.mockImplementationOnce(async (_request, dispatch, _restrict, _item, assertCurrent) => {
      dispatch();
      delegation.hold(true);
      expect(assertCurrent).toThrow(REMOTE_ERROR_CODES.delegationPaused);
      return { accepted: false, controlOutcome: "unknown" };
    });

    expect(await f.queue.schedule(prepared)).toMatchObject({ controlOutcome: "unknown" });
    expect(f.queue.list(f.sessionId)).toMatchObject({
      data: [{ id: prepared.itemId, status: "unknown" }, { status: "pending" }],
    });
    expect(await f.queue.scheduleList()).toMatchObject([{ next: null }]);
  });

  it("checks a Codex permit again after fencing if the user pauses", async () => {
    const f = await fixture("codex", unknownCodexAttempt);
    await f.control()("queue-add", { text: "first" });
    const first = await f.prepare();
    f.send.mockImplementationOnce(async (_request, dispatch, _restrict, _item, assertCurrent) => {
      dispatch();
      await f.control()("queue-pause");
      expect(assertCurrent).toThrow("schedule-paused");
      return { accepted: false, controlOutcome: "not-dispatched", reason: "session-busy" };
    });
    await expect(f.queue.schedule(first)).resolves.toMatchObject({
      reason: "session-busy",
      controlOutcome: "not-dispatched",
    });
    expect(f.queue.list(f.sessionId)).toMatchObject({
      paused: true,
      reason: "user-paused",
      data: [{ id: first.itemId, text: "first" }],
    });
  });

  it("settles a Codex attempt from its native start even when the RPC reply is lost", async () => {
    const f = await fixture("codex", unknownCodexAttempt);
    const originRequestId = randomUUID();
    await f.control()("queue-add", { text: "first", requestId: originRequestId });
    const attempt = await f.prepare();
    const observed = vi.fn();
    f.send.mockImplementationOnce(async (_request, dispatch) => {
      dispatch();
      observeCodexStart(
        { observeLane: (notify) => notify({ taskStarted: observed }) },
        { isAutomaticContinue: () => false, observeHostQueueStart: () => {} },
        f.sessionId,
        "native",
        {
          method: "item/started",
          params: {
            threadId: "native",
            turnId: "turn",
            item: { type: "userMessage", clientId: attempt.requestId },
          },
        },
        (id, notify) => f.queue.observeTaskStart(f.sessionId, id, notify),
      );
      throw new Error("lost response");
    });
    await expect(f.queue.schedule(attempt)).resolves.toMatchObject({
      accepted: true,
      controlOutcome: "accepted",
    });
    expect(observed).toHaveBeenCalledExactlyOnceWith(
      f.sessionId,
      originRequestId,
      "turn",
      undefined,
      undefined,
      attempt.itemId,
    );
    expect(f.queue.list(f.sessionId)).toMatchObject({ paused: false, data: [] });
  });

  describe.each(["devin", "antigravity", "deepseek-harness"] as const)(
    "%s Worker delegations",
    (agent) => {
      it.each(["selection", "claim", "dispatch"] as const)(
        "holds only Lead work when the Lead stops before %s",
        async (stage) => {
          const f = await fixture(agent, undefined, "worker:with:colons");
          const lead = registerWorker(f, agent);
          const control = f.control();
          const firstOrigin = randomUUID();
          const secondOrigin = randomUUID();
          lead.register(firstOrigin);
          lead.register(secondOrigin);
          await control("queue-add", { text: "Delegated first", requestId: firstOrigin });
          await control("queue-add", { text: "Delegated second", requestId: secondOrigin });
          await control("queue-add", { text: "Personal first" });
          await control("queue-add", { text: "Personal second" });
          const [first, second, personal] = f.queue.list(f.sessionId).data;
          expect(
            await control("queue-update", {
              queuedSubmissionId: second!.id,
              text: "Edited delegation",
            }),
          ).toMatchObject({ accepted: true });
          const [ready] = await f.queue.scheduleList();
          expect(ready?.next?.itemId).toBe(first!.id);

          if (stage === "dispatch") {
            const prepared = await f.prepare();
            f.send.mockImplementationOnce(async (_request, start) => {
              lead.hold(true);
              start();
              return { accepted: true };
            });
            expect(await f.queue.schedule(prepared)).toMatchObject({
              controlOutcome: "not-dispatched",
              reason: REMOTE_ERROR_CODES.delegationPaused,
              schedulePaused: false,
            });
            expect(f.requests).toEqual([]);
          } else {
            lead.hold(true);
            if (stage === "claim")
              await expect(
                f.queue.schedule({
                  operation: "schedule-prepare",
                  sessionId: f.sessionId,
                  itemId: first!.id,
                  requestId: ready!.next!.requestId,
                  deviceId: ready!.next!.deviceId,
                  expectedRevision: ready!.revision,
                  runtimeBootId: f.queue.bootId,
                }),
              ).rejects.toThrow("schedule-paused");
          }
          expect(await f.queue.scheduleList()).toMatchObject([
            {
              paused: false,
              pending: true,
              next: { itemId: personal!.id },
            },
          ]);
          await f.queue.schedule(await f.prepare());
          await f.queue.schedule(await f.prepare());
          expect(f.requests.map(({ text }) => text)).toEqual(["Personal first", "Personal second"]);
          expect(await f.queue.scheduleList()).toMatchObject([
            { paused: false, pending: true, next: null },
          ]);
          expect(f.queue.list(f.sessionId).data).toMatchObject([
            { id: first!.id, text: "Delegated first", status: "pending" },
            { id: second!.id, text: "Edited delegation", status: "pending" },
          ]);
          lead.hold(false);
          await f.queue.schedule(await f.prepare());
          await f.queue.schedule(await f.prepare());
          expect(f.requests.map(({ text }) => text)).toEqual([
            "Personal first",
            "Personal second",
            "Delegated first",
            "Edited delegation",
          ]);
        },
      );
    },
  );

  it.each([
    ["devin", "retry", "sent"],
    ["antigravity", "delete", "not-dispatched"],
    ["deepseek-harness", "forget unknown", "queued"],
  ] as const)(
    "projects a %s queue item's verified outcome after an edit (%s)",
    async (agent, delivery, expectedStatus) => {
      const f = await fixture(agent);
      const registry = new LeadRegistry(f.directory, f.queue.bootId);
      const changed = vi.fn();
      const ledger = new WorkerDispatchLedger(registry, changed);
      try {
        const lead = registry.create({
          sessionId: randomUUID(),
          deviceId: "device-a",
          createdAt: new Date().toISOString(),
          paused: false,
          reason: null,
          scope: { workspaceIds: ["workspace"], policies: [], maxLanes: 2, maxAutoTurns: 5 },
        });
        const worker = {
          id: randomUUID(),
          sessionId: f.sessionId,
          name: "worker-1",
          agent,
          workspaceId: "workspace",
          policyId: null,
          title: null,
          createdAt: lead.createdAt,
          reportedTurns: [],
          lastReport: null,
        };
        registry.registerWorkers(lead.sessionId, () => [worker], null);
        const request = {
          requestId: randomUUID(),
          operation: "queue-add" as const,
          text: "Assigned task",
        };
        ledger.registerTask(lead, worker, request, undefined, request.text.length, undefined)!();
        const control = f.control();
        const added = await control(request.operation, request, true);
        expect(added).toMatchObject({ accepted: true });
        ledger.initial(request, { controlOutcome: "accepted" }, "queued");
        const [{ id: queuedSubmissionId }] = f.queue.list(f.sessionId).data;
        const status = () => {
          const db = openManagedLedger(f.directory)!;
          try {
            return db
              .prepare("SELECT status FROM worker_dispatches WHERE request_id=?")
              .get(request.requestId)?.status;
          } finally {
            db.close();
          }
        };
        expect(status()).toBe("queued");
        changed.mockClear();
        const updated = await control("queue-update", { queuedSubmissionId, text: "Edited task" });
        expect(updated).toMatchObject({ accepted: true });
        if (delivery === "retry") {
          const first = await f.prepare();
          refuseRegisteredFixture(f);
          expect(await f.queue.schedule(first)).toMatchObject({ controlOutcome: "not-dispatched" });
          expect(status()).toBe("queued");
          await control("queue-resume");
          const next = await f.prepare();
          expect(next).toMatchObject({ itemId: first.itemId });
          expect(next.requestId).not.toBe(first.requestId);
          expect(await f.queue.schedule(next)).toMatchObject({ accepted: true });
          expect(f.requests).toMatchObject([{ text: "Edited task", requestId: next.requestId }]);
        } else {
          if (delivery === "forget unknown") {
            f.send.mockImplementationOnce(async (request, beforeDispatch) => {
              recordScheduledSendClaim(f, request, "dsh-follower");
              beforeDispatch();
              dispatchManagedCommand(f.directory, request.requestId);
              throw new Error("synthetic missing ack after dispatch");
            });
            expect(await f.queue.schedule(await f.prepare())).toMatchObject({
              controlOutcome: "unknown",
            });
          }
          expect(await control("queue-delete", { queuedSubmissionId })).toMatchObject({
            accepted: true,
          });
          expect(f.queue.list(f.sessionId).data).toEqual([]);
        }
        expect(status()).toBe(expectedStatus);
        if (expectedStatus === "queued") expect(changed).not.toHaveBeenCalled();
        else expect(changed).toHaveBeenCalledExactlyOnceWith(lead.sessionId);
      } finally {
        ledger.close();
      }
    },
  );

  it.each([
    ["antigravity", "release"],
    ["devin", "replace"],
    ["devin", "authorization"],
  ] as const)("discards only a %s report after a late %s", async (agent, change) => {
    const f = await fixture(agent);
    const { registry, lead } = registerLead(f);
    const control = f.control();
    await expect(
      control("queue-add", { text: "Worker report" }, { beforeDispatch() {} }),
    ).resolves.toMatchObject({ accepted: true });
    await control("queue-add", { text: "Personal message" });
    const prepared = await f.prepare();

    f.send.mockImplementationOnce(async (request, beforeNativeDispatch) => {
      recordScheduledSendClaim(f, request, f.mode);
      if (change === "release" || change === "replace") {
        registry.remove(f.sessionId);
        if (change === "replace")
          registry.create({ ...lead, createdAt: "2026-12-07T00:01:00.000Z" });
      } else {
        registry.update(f.sessionId, (current) => {
          if (change === "authorization") current.reason = "authorization-changed";
        });
      }
      try {
        beforeNativeDispatch();
      } catch (error) {
        const refusal = {
          requestId: request.requestId,
          sessionId: request.sessionId,
          runtimeBootId: request.runtimeBootId,
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          reason: (error as Error).message,
        };
        finishManagedCommand(f.directory, request.requestId, refusal);
        return refusal;
      }
      throw new Error("Changed report authorization must block the write");
    });

    expect(await f.queue.schedule(prepared)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: REMOTE_ERROR_CODES.accessChanged,
    });
    expect(f.requests).toEqual([]);
    expect(f.queue.list(f.sessionId)).toMatchObject({
      paused: false,
      data: [{ text: "Personal message", status: "pending" }],
    });
    await expect(f.queue.schedule(await f.prepare())).resolves.toMatchObject({ accepted: true });
    expect(f.requests.map(({ text }) => text)).toEqual(["Personal message"]);
  });

  it.each(["active", "parked", "other report"] as const)(
    "rechecks a late AGY report hold before native delivery: %s",
    async (at) => {
      const f = await fixture("antigravity");
      const { registry, lead } = registerLead(f);
      const owner = f.open("report-boot", { check: () => "send", return: () => undefined });
      const admitted = await f.control(owner)(
        "queue-add",
        { text: "Original" },
        { beforeDispatch() {} },
      );
      const permit = await f.prepare(owner);
      f.send.mockImplementationOnce(async (request, mark) => {
        seedLeadFixture(registry, lead.sessionId, (current) => {
          const hold = {
            reportId:
              at === "other report" ? randomUUID() : admitted.queuedSubmission.clientUserMessageId,
            text: "Original",
            failure: { phase: "confirmation", code: "legacy-outcome-unknown" } as const,
          };
          if (at === "parked") current.providerParkedReports = [hold];
          else current.reportDeliveries = [hold];
        });
        return acceptScheduledFixture(
          f.directory,
          request,
          "workspace",
          "antigravity-acp-managed",
          mark,
          () => f.requests.push(request),
        );
      });
      const result = await owner.schedule(permit);
      if (at === "other report") {
        expect(result).toMatchObject({ accepted: true });
        expect(f.requests.map(({ text }) => text)).toEqual(["Original"]);
      } else {
        expect(result).toMatchObject({ accepted: false, controlOutcome: "unknown" });
        expect(f.requests).toEqual([]);
        expect(f.queue.stateStore.peek(f.queue.scope(f.sessionId)!.key)?.work[0]).toMatchObject({
          requestId: permit.requestId,
          input: "Original",
        });
      }
    },
  );

  it.each(["none", "private unknown", "durable contradiction", "withdrawal observed"] as const)(
    "keeps the report draft when late denial has unresolved execution (%s)",
    async (fact) => {
      const f = await fixture("antigravity");
      const { registry } = registerLead(f);
      const control = f.control();
      const admitted = await control(
        "queue-add",
        { text: "Transferred body" },
        { beforeDispatch() {} },
      );
      const permit = await f.prepare();
      const key = f.queue.scope(f.sessionId)!.key;
      const origin = admitted.queuedSubmission.clientUserMessageId;
      const read = () => f.queue.stateStore.peek(key)!;
      const db = openManagedLedger(f.directory, true)!;
      onTestFinished(() => db.close());
      const receipt = (requestId: string) =>
        db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(requestId);
      const original = receipt(origin);
      const envelope = {
        requestId: permit.requestId,
        sessionId: f.sessionId,
        runtimeBootId: permit.runtimeBootId,
      };
      const unwritten = {
        ...envelope,
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
      };
      let conflict: ReturnType<typeof receipt>;
      const withdrawalId = randomUUID();
      f.send.mockImplementationOnce(async (request, mark) => {
        if (fact !== "none") {
          claimManagedCommand(
            f.directory,
            permit.requestId,
            f.sessionId,
            controlReceiptFingerprint(stableJson(request)),
            permit.deviceId,
            {
              operation: "send",
              executionMode: "antigravity-acp-managed",
              workspaceId: "workspace",
              expectedRevision: permit.expectedRevision,
              runtimeBootId: permit.runtimeBootId,
              ...(fact === "private unknown" && { controlOutcome: "unknown" }),
            },
          );
        }
        registry.remove(f.sessionId);
        expect(mark).toThrow();
        if (fact === "withdrawal observed") {
          claimManagedCommand(
            f.directory,
            withdrawalId,
            f.sessionId,
            "old-withdrawal",
            permit.deviceId,
            {
              operation: "queue-delete",
              executionMode: "antigravity-acp-managed",
              workspaceId: "workspace",
              runtimeBootId: permit.runtimeBootId,
              queuedWithdrawal: {
                originRequestId: origin,
                itemId: permit.itemId,
                initialRequestId: permit.requestId,
                attemptRequestId: permit.requestId,
              },
            },
          );
          // Seed the late observation as an already-committed withdrawal receipt.
          db.prepare(
            "UPDATE managed_commands SET phase='resolved',result=? WHERE request_id=?",
          ).run(
            JSON.stringify({
              ...envelope,
              requestId: withdrawalId,
              accepted: true,
              completed: true,
              controlOutcome: "accepted",
            }),
            withdrawalId,
          );
        }
        if (fact !== "none")
          finishManagedCommand(
            f.directory,
            permit.requestId,
            fact === "durable contradiction" ? { ...envelope, accepted: true } : unwritten,
          );
        conflict = receipt(permit.requestId);
        return unwritten;
      });
      expect(await f.queue.schedule(permit)).toMatchObject({
        accepted: false,
        controlOutcome: fact === "none" ? "not-dispatched" : "unknown",
      });
      expect(read().settledRequests.includes(origin)).toBe(fact === "none");
      const item = read().work.find(({ id }) => id === permit.itemId);
      if (fact === "none") expect(item).toBeUndefined();
      else
        expect(item).toMatchObject({
          requestId: permit.requestId,
          input: "Transferred body",
          status: "unknown",
        });
      expectQueueAdmission(
        original,
        receipt(origin),
        fact === "none" ? undefined : permit.requestId,
      );
      expect(receipt(permit.requestId)).toEqual(conflict);
      if (fact === "withdrawal observed") {
        expect(receipt(withdrawalId)).toMatchObject({ phase: "resolved" });
        expect((await f.queue.scheduleList())[0]?.next).toBeNull();
      }
      expect(f.requests).toEqual([]);
    },
  );

  it.each([
    ["devin", "paused"],
    ["antigravity", "new device"],
  ] as const)(
    "returns a %s report to orchestration before removing the item for %s",
    async (agent, reason) => {
      const f = await fixture(agent);
      const { registry } = registerLead(f);
      const returned = vi.fn<QueuedLeadReportAuthority["return"]>((report, database) => {
        expect(database.isTransaction).toBe(true);
        retainReturnedLeadReport(registry, report, database);
      });
      const owner = f.open("report-boot", { check: () => "return", return: returned });
      const control = f.control(owner);
      await control("queue-add", { text: "Worker report" }, { beforeDispatch() {} });
      await control("queue-add", { text: "Personal message" });
      const prepared = await f.prepare(owner);
      registry.update(f.sessionId, (lead) => {
        if (reason === "paused") lead.paused = true;
        else lead.deviceId = "device-b";
      });
      expect(await owner.schedule(prepared)).toMatchObject({
        completed: true,
        controlOutcome: "not-dispatched",
      });
      expect(returned).toHaveBeenCalledOnce();
      expect(registry.get(f.sessionId)?.reportDeliveries?.map(({ text }) => text)).toEqual([
        "Worker report",
      ]);
      expect(f.requests).toEqual([]);
      expect(owner.list(f.sessionId).data).toMatchObject([{ text: "Personal message" }]);
    },
  );

  it("rolls back a returned report when the original queue removal cannot commit", async () => {
    const f = await fixture("antigravity");
    const { registry } = registerLead(f);
    const wake = vi.fn();
    const returned = vi.fn<QueuedLeadReportAuthority["return"]>((report, database) => {
      retainReturnedLeadReport(registry, report, database);
      return wake;
    });
    const owner = f.open("return-boot", { check: () => "return", return: returned });
    await f.control(owner)(
      "queue-add",
      { text: "Keep the original report" },
      { beforeDispatch() {} },
    );
    const permit = await f.prepare(owner);
    const key = owner.scope(f.sessionId)!.key;
    const original = owner.stateStore.peek(key)!.work;
    const db = openManagedLedger(f.directory, true)!;
    onTestFinished(() => db.close());
    db.exec(`CREATE TRIGGER interrupt_report_return BEFORE UPDATE OF record ON claude_host_states
      WHEN json_extract(old.record, '$.work[0].status')='claimed'
        AND json_array_length(new.record, '$.work')=0
      BEGIN SELECT RAISE(ABORT, 'fixture interrupted report return'); END`);
    await expect(owner.schedule(permit)).rejects.toThrow("fixture interrupted report return");
    expect(returned).toHaveBeenCalledOnce();
    expect(wake).not.toHaveBeenCalled();
    expect(registry.observeLead(f.sessionId)?.reportDeliveries ?? []).toEqual([]);
    expect(owner.stateStore.peek(key)!.work).toEqual(original);
    expect(f.requests).toEqual([]);
  });

  it.each(["assigned", "removed", "moved"] as const)(
    "checks the %s Worker of a queued quit report at native dispatch",
    async (scenario) => {
      const f = await fixture("devin");
      let workspaceId = "workspace";
      const { service } = reportPump(f, () => workspaceId);
      try {
        service.registry.registerWorkers(
          f.sessionId,
          () => [
            {
              id: "worker-lane",
              sessionId: "worker-session",
              name: "Worker",
              agent: "devin",
              workspaceId,
              policyId: null,
              title: null,
              createdAt: "2026-12-07T00:00:00.000Z",
              reportedTurns: [],
              lastReport: null,
            },
          ],
          null,
        );
        const owner = f.open("report-boot", service.serialLeadReports);
        await f.control(owner)(
          "queue-add",
          { text: "Quit report" },
          {
            beforeDispatch() {},
            queueRouting: { quitLaneId: "worker-lane" },
          },
        );
        const prepared = await f.prepare(owner);
        service.pause(f.sessionId, "auto-turn-limit");
        if (scenario === "removed")
          service.registry.update(f.sessionId, (lead) => {
            lead.lanes = [];
          });
        if (scenario === "moved") workspaceId = "other-workspace";
        const result = await owner.schedule(prepared);
        expect(result).toMatchObject(
          scenario === "assigned"
            ? { accepted: true }
            : {
                accepted: false,
                controlOutcome: "not-dispatched",
                reason: REMOTE_ERROR_CODES.accessChanged,
              },
        );
        expect(f.requests.map(({ text }) => text)).toEqual(
          scenario === "assigned" ? ["Quit report"] : [],
        );
      } finally {
        await service.close();
      }
    },
  );

  it("takes an AGY report only against its committed edition, original receipt and members", async () => {
    const f = await fixture("antigravity");
    const { registry } = registerLead(f);
    const authority = queuedLeadReportAuthority({
      registry: () => registry,
      enabled: () => true,
      ready: () => true,
      wake: () => {},
    });
    const owner = f.open("report-boot", authority);
    const originRequestId = randomUUID();
    const text = "Queued report with two ordered members";
    const members = [randomUUID(), randomUUID()];
    for (const reportId of members)
      rememberWorkerReport(f.directory, f.sessionId, { reportId, text });
    expect(
      bindWorkerReportMessage(
        f.directory,
        f.sessionId,
        { type: "request", id: originRequestId },
        members,
        text,
      ),
    ).toBe(true);
    expect(
      await f.control(owner)(
        "queue-add",
        { requestId: originRequestId, text },
        { beforeDispatch() {} },
      ),
    ).toMatchObject({ accepted: true });
    const scope = owner.scope(f.sessionId)!;
    const [item] = owner.stateStore.peek(scope.key)!.work;
    const database = openManagedLedger(f.directory, true)!;
    const consumed = vi.spyOn(transitionAuthority, "consumeTransitionPermit");
    try {
      const origin = queuedLeadReportOrigin(database, f.sessionId, item!.id, originRequestId)!;
      const candidate = {
        sessionId: f.sessionId,
        deviceId: item!.deviceId,
        itemId: item!.id,
        attemptRequestId: item!.requestId,
        originRequestId,
        text,
        ...origin,
      };
      const takes = () => consumed.mock.calls.filter(([, action]) => action === "take");
      expect(authority.check(database, candidate, scope, false)).toBe("send");
      expect(authority.check(database, candidate, scope, true)).toBe("hold");
      expect(takes()).toHaveLength(0);
      database.exec("BEGIN IMMEDIATE");
      expect(authority.check(database, candidate, scope, true)).toBe("send");
      expect(takes()).toHaveLength(1);
      const [[originalPermit]] = takes();
      expect(originalPermit.objectId).not.toBe(item!.id);
      for (const id of [
        ...members,
        originRequestId,
        item!.requestId,
        candidate.generation,
        scope.key,
      ])
        expect(originalPermit.objectId).toContain(id);
      for (const altered of [
        { ...candidate, attemptRequestId: randomUUID() },
        { ...candidate, originRequestId: randomUUID() },
        { ...candidate, text: "Different body" },
        { ...candidate, routing: { quitLaneId: "elsewhere" } },
      ])
        expect(authority.check(database, altered, scope, true)).toBe("hold");
      expect(authority.check(database, { ...candidate, generation: "other" }, scope, true)).toBe(
        "hold",
      );
      expect(authority.check(database, candidate, { ...scope, nativeId: "other" }, true)).toBe(
        "hold",
      );
      database
        .prepare("UPDATE worker_report_messages SET report_ids=? WHERE proof_id=?")
        .run(JSON.stringify([...members].reverse()), originRequestId);
      expect(authority.check(database, candidate, scope, true)).toBe("hold");
      database
        .prepare("UPDATE worker_report_messages SET report_ids=? WHERE proof_id=?")
        .run(JSON.stringify([randomUUID()]), originRequestId);
      expect(authority.check(database, candidate, scope, true)).toBe("hold");
      database.exec("ROLLBACK");
      expect(takes()).toHaveLength(1);
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
      consumed.mockRestore();
    }
    expect(await owner.schedule(await f.prepare(owner))).toMatchObject({ accepted: true });
    expect(f.requests).toEqual([expect.objectContaining({ text, requestId: item!.requestId })]);
  });

  it.each([
    "projection only",
    "no members",
    "no members or Lead",
    "complete report",
    "ordinary input",
  ] as const)(
    "keeps an AGY report with missing custody out of scheduler attempts: %s",
    async (variant) => {
      const f = await fixture("antigravity");
      const { registry } = registerLead(f);
      const authority = queuedLeadReportAuthority({
        registry: () => (variant === "no members or Lead" ? undefined : registry),
        enabled: () => true,
        ready: () => false,
        wake: () => {},
      });
      const originRequestId = randomUUID();
      const text = "Original queued text";
      const hold = variant.startsWith("no members") || variant === "projection only";
      if (variant === "projection only" || variant === "complete report") {
        const reportId = randomUUID();
        rememberWorkerReport(f.directory, f.sessionId, { reportId, text });
        expect(
          bindWorkerReportMessage(
            f.directory,
            f.sessionId,
            { type: "request", id: originRequestId },
            [reportId],
            text,
          ),
        ).toBe(true);
      }
      expect(
        await f.control(f.queue)(
          "queue-add",
          { requestId: originRequestId, text },
          variant === "ordinary input" ? undefined : { beforeDispatch() {} },
        ),
      ).toMatchObject({ accepted: true });
      const scope = f.queue.scope(f.sessionId)!;
      if (variant === "projection only")
        seedSerialQueueFixture(f.queue.stateStore, scope.key, (state) => {
          delete state.work[0]!.workerReportIds;
        });
      const owner = f.open("next-boot", authority);
      const original = owner.stateStore.peek(scope.key)!.work[0]!;
      const control = f.control(owner);
      const sendReceipts = () =>
        withManagedLedgerReader(f.directory, (database) =>
          database
            .prepare(
              `SELECT request_id FROM managed_commands WHERE session_id=?
               AND json_extract(evidence,'$.operation')='send' ORDER BY rowid`,
            )
            .all(f.sessionId)
            .map(({ request_id }) => request_id),
        );
      expect(await control("queue-resume")).toMatchObject({ accepted: true });
      const [session] = await owner.scheduleList();
      if (hold) {
        expect((await owner.scheduleList()).every(({ next }) => next === null)).toBe(true);
        await expect(
          owner.schedule({
            operation: "schedule-prepare",
            sessionId: f.sessionId,
            itemId: original.id,
            requestId: original.requestId,
            deviceId: original.deviceId,
            expectedRevision: session?.revision ?? 4,
            runtimeBootId: owner.bootId,
          }),
        ).rejects.toThrow(/control-outcome-unconfirmed|stale-queue-order/);
      }
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      const preparations: unknown[] = [];
      const scheduler = new ClaudeHostScheduler(async (input) => {
        const request = input as Record<string, unknown>;
        if (request.operation === "schedule-list") return { sessions: await owner.scheduleList() };
        if (request.operation === "schedule-prepare") preparations.push(request.requestId);
        return owner.schedule(request);
      }, true);
      const stop = scheduler.register({
        owns: (device) => device === "device-a",
        authorize: async () => {},
        reserve: () => true,
        release: () => {},
        settled: async () => true,
      });
      try {
        await vi.advanceTimersByTimeAsync(40_000);
        expect(preparations).toEqual(hold ? [] : [original.requestId]);
        expect(sendReceipts()).toEqual(hold ? [] : [original.requestId]);
        expect(f.requests.map(({ text }) => text)).toEqual(hold ? [] : [text]);
        if (hold) {
          expect(owner.stateStore.peek(scope.key)!.work).toEqual([original]);
          const later = await control("queue-add", { text: "Independent later input" });
          expect(later).toMatchObject({ accepted: true });
          expect(await control("queue-delete", { queuedSubmissionId: original.id })).toMatchObject({
            accepted: true,
          });
          scheduler.sessionWorkChanged(f.sessionId);
          await vi.advanceTimersByTimeAsync(10_000);
          expect(preparations).toEqual([later.queuedSubmission.requestId]);
          expect(sendReceipts()).toEqual([later.queuedSubmission.requestId]);
          expect(f.requests.map(({ text }) => text)).toEqual(["Independent later input"]);
        }
      } finally {
        stop();
        vi.useRealTimers();
      }
    },
  );

  it.each(["recreate before resume", "recreate after resume", "reopen after recreate"] as const)(
    "keeps an archived AGY report intact through Lead replacement: %s",
    async (timing) => {
      const f = await fixture("antigravity");
      const { registry } = registerLead(f);
      const authority = queuedLeadReportAuthority({
        registry: () => registry,
        enabled: () => true,
        ready: () => true,
        wake: () => {},
      });
      const requestId = randomUUID();
      const text = "Original archived report";
      expect(
        await f.control(f.queue)("queue-add", { requestId, text }, { beforeDispatch() {} }),
      ).toMatchObject({ accepted: true });
      seedSerialQueueFixture(f.queue.stateStore, f.queue.scope(f.sessionId)!.key, (state, db) => {
        const [item] = state.work;
        db.exec(activationWorkTable);
        db.prepare("INSERT INTO provider_activation_work VALUES('queue',?,?)").run(
          f.queue.scope(f.sessionId)!.key,
          activationQueueKey(item!),
        );
      });
      let owner = f.open("restored", authority);
      const key = owner.scope(f.sessionId)!.key;
      const original = owner.stateStore.peek(key)!.work[0]!;
      const receipt = () =>
        withManagedLedgerReader(f.directory, (db) =>
          db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(requestId),
        );
      const oldReceipt = receipt();
      const replace = () => {
        expect(registry.remove(f.sessionId)).toBe(true);
        registry.create({
          sessionId: f.sessionId,
          deviceId: "device-a",
          createdAt: "2026-12-14T00:00:00.000Z",
          paused: false,
          reason: null,
          scope: defaultLeadScope(["workspace"]),
        });
      };
      if (timing === "recreate before resume") replace();
      expect(await f.control(owner)("queue-resume")).toMatchObject({ accepted: true });
      if (timing !== "recreate before resume") replace();
      if (timing === "reopen after recreate") owner = f.open("reopened", authority);
      expect(await f.control(owner)("queue-add", { text: "Independent next input" })).toMatchObject(
        {
          accepted: true,
        },
      );
      const nextItem = (await owner.scheduleList())[0]?.next;
      expect(nextItem).toMatchObject({ itemId: expect.any(String) });
      expect(nextItem?.itemId).not.toBe(original.id);
      const next = await f.prepare(owner);
      expect(await owner.schedule(next)).toMatchObject({ accepted: true });
      expect(f.requests.map(({ text }) => text)).toEqual(["Independent next input"]);
      expect(owner.stateStore.peek(key)!.work.find(({ id }) => id === original.id)).toEqual(
        original,
      );
      expect(owner.stateStore.peek(key)!.settledRequests).not.toContain(requestId);
      expect(receipt()).toEqual(oldReceipt);
      expect(owner.list(f.sessionId).data).toContainEqual(
        expect.objectContaining({ id: original.id, archived: true, text }),
      );
    },
  );

  it.each(["before claim", "after claim", "still verified"] as const)(
    "keeps the AGY report attempt when custody disappears during handoff: %s",
    async (phase) => {
      const f = await fixture("antigravity");
      const { registry } = registerLead(f);
      const authority = queuedLeadReportAuthority({
        registry: () => registry,
        enabled: () => true,
        ready: () => false,
        wake: () => {},
      });
      const owner = f.open("report-boot", authority);
      const originRequestId = randomUUID();
      const reportId = randomUUID();
      const text = "Original report awaiting handoff";
      rememberWorkerReport(f.directory, f.sessionId, { reportId, text });
      expect(
        bindWorkerReportMessage(
          f.directory,
          f.sessionId,
          { type: "request", id: originRequestId },
          [reportId],
          text,
        ),
      ).toBe(true);
      expect(
        await f.control(owner)(
          "queue-add",
          { requestId: originRequestId, text },
          { beforeDispatch() {} },
        ),
      ).toMatchObject({ accepted: true });
      const ready = await f.prepare(owner);
      const scope = owner.scope(f.sessionId)!;
      const loseProjection = () => {
        const database = openManagedLedger(f.directory)!;
        try {
          expect(
            database
              .prepare("DELETE FROM worker_report_messages WHERE session_id=? AND proof_id=?")
              .run(f.sessionId, originRequestId).changes,
          ).toBe(1);
        } finally {
          database.close();
        }
      };
      if (phase === "before claim") loseProjection();
      if (phase === "after claim") {
        f.send.mockImplementationOnce(async (request, beforeDispatch) => {
          recordScheduledSendClaim(f, request, f.mode);
          loseProjection();
          try {
            beforeDispatch();
          } catch (error) {
            const refused = {
              accepted: false,
              completed: false,
              controlOutcome: "not-dispatched",
              reason: (error as Error).message,
              sessionId: request.sessionId,
              runtimeBootId: request.runtimeBootId,
              requestId: request.requestId,
            };
            finishManagedCommand(f.directory, request.requestId, refused);
            return refused;
          }
          throw new Error("Missing report custody must block the native frame");
        });
      }
      const result = await owner.schedule(ready);
      if (phase === "still verified") {
        expect(result).toMatchObject({ accepted: true });
        expect(f.requests).toMatchObject([{ requestId: ready.requestId, text }]);
        return;
      }
      expect(result).toMatchObject({
        accepted: false,
        controlOutcome: "unknown",
        reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
        schedulePaused: true,
      });
      expect(f.requests).toEqual([]);
      const [item] = owner.stateStore.peek(scope.key)!.work;
      expect(item).toMatchObject({ requestId: ready.requestId, input: text });
      expect((await owner.scheduleList())[0]).toMatchObject({ paused: true, next: null });
      expect(
        withManagedLedgerReader(f.directory, (database) =>
          database
            .prepare(`SELECT request_id FROM managed_commands WHERE session_id=?
              AND json_extract(evidence,'$.operation')='send'`)
            .all(f.sessionId)
            .map(({ request_id }) => request_id),
        ),
      ).toEqual(phase === "after claim" ? [ready.requestId] : []);
    },
  );

  it.each([
    "missing projection",
    "restored projection",
    "restored after Lead replacement",
    "archived original",
  ] as const)(
    "distinguishes stable archives from missing AGY report projections: %s",
    async (variant) => {
      const f = await fixture("antigravity");
      initializeProviderWork(
        f.directory,
        {
          sessions: {
            get: (id) =>
              id === f.sessionId
                ? { agent: "antigravity", title: null, workspace_id: "workspace" }
                : null,
          },
          close: vi.fn(),
        },
        { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" },
      );
      const { registry } = registerLead(f);
      const queue = f.open(
        "report-boot",
        queuedLeadReportAuthority({
          registry: () => registry,
          enabled: () => true,
          ready: () => true,
          wake: () => {},
        }),
      );
      const requestId = randomUUID();
      const reportId = randomUUID();
      const text = "Original projection evidence";
      const bindProjection = () =>
        bindWorkerReportMessage(
          f.directory,
          f.sessionId,
          { type: "request", id: requestId },
          [reportId],
          text,
        );
      rememberWorkerReport(f.directory, f.sessionId, { reportId, text });
      expect(bindProjection()).toBe(true);
      expect(
        await f.control(queue)("queue-add", { requestId, text }, { beforeDispatch() {} }),
      ).toMatchObject({ accepted: true });
      const scope = queue.scope(f.sessionId)!;
      const archiveExpected = variant === "archived original";
      if (archiveExpected)
        seedSerialQueueFixture(queue.stateStore, scope.key, (state) => {
          delete state.work[0]!.workerReportIds;
        });
      const state = () => queue.stateStore.peek(scope.key)!;
      const original = state().work[0]!;
      const receipts = () =>
        withManagedLedgerReader(f.directory, (db) =>
          db
            .prepare("SELECT * FROM managed_commands WHERE session_id=? ORDER BY rowid")
            .all(f.sessionId),
        );
      const prior = receipts();
      const database = openManagedLedger(f.directory)!;
      try {
        expect(
          database
            .prepare("DELETE FROM worker_report_messages WHERE session_id=? AND proof_id=?")
            .run(f.sessionId, requestId).changes,
        ).toBe(1);
      } finally {
        database.close();
      }
      const before = queue.list(f.sessionId).data[0];
      expect.soft(before?.archived === true).toBe(archiveExpected);
      expect(before).toMatchObject({
        status: "unknown",
        reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
        actions: { update: { available: false }, delete: { available: false } },
      });
      expect((await queue.scheduleList()).every(({ next }) => next === null)).toBe(true);
      if (variant !== "missing projection") expect(bindProjection()).toBe(true);
      if (variant === "restored after Lead replacement") {
        expect(registry.remove(f.sessionId)).toBe(true);
        registry.create({
          sessionId: f.sessionId,
          deviceId: "device-a",
          createdAt: "2026-12-14T00:00:00.000Z",
          paused: false,
          reason: null,
          scope: defaultLeadScope(["workspace"]),
        });
      }
      expect(queue.list(f.sessionId).data[0]?.archived === true).toBe(archiveExpected);
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      const prepares: unknown[] = [];
      const scheduler = new ClaudeHostScheduler(async (input) => {
        const request = input as Record<string, unknown>;
        if (request.operation === "schedule-list") return { sessions: await queue.scheduleList() };
        if (request.operation === "schedule-prepare") prepares.push(request.requestId);
        return queue.schedule(request);
      }, true);
      const stop = scheduler.register({
        owns: (id) => id === "device-a",
        authorize: async () => {},
        reserve: () => true,
        release: () => {},
        settled: async () => true,
      });
      try {
        await vi.advanceTimersByTimeAsync(40_000);
      } finally {
        stop();
        vi.useRealTimers();
      }
      if (variant === "missing projection" || archiveExpected) {
        expect(prepares).toEqual([]);
        expect(f.requests).toEqual([]);
        expect(state().work).toEqual([original]);
        expect(state().settledRequests).not.toContain(requestId);
        expect(receipts()).toEqual(prior);
      } else {
        expect(prepares).toEqual([original.requestId]);
        expect(f.requests.map((request) => request.text)).toEqual(
          variant === "restored projection" ? [text] : [],
        );
        expect(state().settledRequests).toContain(requestId);
      }
    },
  );

  it("only lets automatic reports extend the unchanged pending tail", async () => {
    const f = await fixture("devin");
    registerLead(f);
    const control = f.control();
    const report = { beforeDispatch() {}, expectedQueuedText: "First report" };
    await control("queue-add", { text: "First report" }, report);
    const queuedSubmissionId = f.queue.list(f.sessionId).data[0]!.id;
    const extend = () =>
      control("queue-update", { queuedSubmissionId, text: "First report plus second" }, report);
    await control("queue-update", { queuedSubmissionId, text: "Edited by user" });
    expect(await extend()).toMatchObject({
      accepted: false,
      reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail,
    });
    await control("queue-update", { queuedSubmissionId, text: "First report" });
    await control("queue-add", { text: "Person" });
    expect(await extend()).toMatchObject({
      accepted: false,
      reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail,
    });
    expect(f.queue.list(f.sessionId).data.map(({ text }) => text)).toEqual([
      "First report",
      "Person",
    ]);
  });

  it("delivers returned reports in their serial queue order after resume", async () => {
    const f = await fixture("devin");
    const { service, lead, sent, twoReports } = reportPump(f, () => "workspace");
    try {
      const owner = f.open("report-boot", service.serialLeadReports);
      const messages = ["First report", "Second report"];
      for (const text of messages)
        await f.control(owner)("queue-add", { text }, { beforeDispatch() {} });

      service.pause(f.sessionId, "user-paused");
      for (const _ of messages) {
        expect(await owner.schedule(await f.prepare(owner))).toMatchObject({
          controlOutcome: "not-dispatched",
          completed: true,
        });
      }
      expect(f.requests).toEqual([]);
      expect(sent).toEqual([]);
      expect(service.registry.get(f.sessionId)?.reportDeliveries?.map(({ text }) => text)).toEqual(
        messages,
      );
      service.resume(f.sessionId, lead.deviceId);
      await twoReports;
      expect(sent).toEqual(messages);
    } finally {
      await service.close();
    }
  });

  it("keeps the serial queue item when the report pump could not take it back", async () => {
    const f = await fixture("devin");
    const { registry } = registerLead(f);
    const owner = f.open("report-boot", {
      check: () => "return",
      return: () => {
        throw new Error("ledger-write-failed");
      },
    });
    await f.control(owner)("queue-add", { text: "Worker report" }, { beforeDispatch() {} });
    registry.update(f.sessionId, (lead) => {
      lead.paused = true;
    });
    expect(await owner.schedule(await f.prepare(owner))).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: REMOTE_ERROR_CODES.workerBusy,
    });
    expect(f.requests).toEqual([]);
    expect(registry.get(f.sessionId)?.reportDeliveries ?? []).toEqual([]);
    expect(owner.list(f.sessionId).data).toMatchObject([
      { text: "Worker report", status: "pending" },
    ]);
  });

  it.each(["report control", "person editing a report", "old report receipt"] as const)(
    "excludes AGY report updates from the serial queue (%s)",
    async (path) => {
      const f = await fixture("antigravity");
      registerLead(f);
      const control = f.control();
      const requestId = randomUUID();
      const editId = randomUUID();
      const text = "Original";
      const report = { beforeDispatch: vi.fn() };
      await expect(
        control(
          "queue-add",
          { requestId, text },
          path === "person editing a report" ? report : undefined,
        ),
      ).resolves.toMatchObject({ accepted: true });
      const [item] = f.queue.list(f.sessionId).data;
      const edit = () =>
        control(
          "queue-update",
          { requestId: editId, queuedSubmissionId: item!.id, text: "Edited", deviceId: "editor" },
          path === "report control" ? report : undefined,
        );

      if (path === "old report receipt") {
        // Recreate pre-sealing history by attaching ownership only after the edit.
        await expect(edit()).resolves.toMatchObject({ accepted: true });
        rememberWorkerReport(f.directory, f.sessionId, { reportId: requestId, text });
        expect(
          bindWorkerReportMessage(
            f.directory,
            f.sessionId,
            { type: "request", id: requestId },
            [requestId],
            text,
          ),
        ).toBe(true);

        const reopened = f.open("next-boot");
        const original = reopened.list(f.sessionId).data;
        await expect(f.control(reopened)("queue-resume")).resolves.toMatchObject({
          accepted: false,
        });
        await expect(
          f.control(reopened)("queue-delete", {
            queuedSubmissionId: item!.id,
          }),
        ).resolves.toMatchObject({ accepted: false });
        expect((await reopened.scheduleList())[0]?.next).toBeNull();
        expect(reopened.list(f.sessionId).data).toEqual(original);
        expect(reopened.list(f.sessionId).data).toMatchObject([{ text: "Edited" }]);
        expect(f.requests).toEqual([]);
        return;
      }

      report.beforeDispatch.mockClear();
      await expect(edit()).resolves.toMatchObject({
        accepted: false,
        reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail,
      });
      expect(report.beforeDispatch).not.toHaveBeenCalled();
      expect(f.queue.list(f.sessionId).data).toMatchObject([
        { id: item!.id, text, status: "pending" },
      ]);
      if (path === "report control") {
        expect(
          readControlReceipt(f.directory, {
            requestId: editId,
            deviceId: "editor",
          }),
        ).toMatchObject({ found: false });
      }
      expect(f.requests).toEqual([]);
      expect(await f.queue.schedule(await f.prepare())).toMatchObject({ accepted: true });
      expect(f.requests.map(({ text }) => text)).toEqual([text]);
    },
  );

  it.each(["devin", "antigravity"] as const)(
    "checks the send guard before appending a busy %s send and leaves its receipt unset",
    async (agent) => {
      const f = await fixture(agent);
      f.live({ status: "running" });
      const request = {
        operation: "send",
        sessionId: f.sessionId,
        requestId: randomUUID(),
        deviceId: "device-a",
        runtimeBootId: f.queue.bootId,
        expectedRevision: 4,
        experimentalEnabled: true,
        text: "Keep in draft",
      } as const;
      const guard = vi.fn(() => {
        throw new Error("binding-changed");
      });
      const enqueue = async (check?: () => void) =>
        f.queue.tryQueueAcpSend(
          request,
          controlReceiptFingerprint(stableJson(request)),
          undefined,
          check,
        );

      await expect(enqueue(guard)).rejects.toThrow("binding-changed");
      expect(guard).toHaveBeenCalledOnce();
      expect(f.queue.list(f.sessionId).data).toEqual([]);
      const { requestId, deviceId } = request;
      expect(readControlReceipt(f.directory, { requestId, deviceId })).toMatchObject({
        found: false,
      });
      await expect(enqueue()).resolves.toMatchObject({ status: "queued" });
      expect(f.queue.list(f.sessionId).data).toMatchObject([{ text: "Keep in draft" }]);
    },
  );

  it.each(["devin", "antigravity"] as const)(
    "checks the scope guard before %s upload custody admission on both busy send and queue-add",
    async (agent) => {
      const f = await fixture(agent);
      f.live({ status: "running" });

      const sendUpload = await pinnedUpload(f, "Busy upload", true);
      const sendRequest = {
        operation: "send",
        sessionId: f.sessionId,
        requestId: sendUpload.requestId,
        deviceId: "device-a",
        runtimeBootId: f.queue.bootId,
        expectedRevision: 4,
        experimentalEnabled: true,
        input: sendUpload.input,
      } as const;
      const fingerprint = controlReceiptFingerprint(stableJson(sendRequest));
      const sendGuard = vi.fn(() => {
        throw new Error("binding-changed");
      });
      await expect(
        f.queue.tryQueueAcpSend(sendRequest, fingerprint, undefined, sendGuard),
      ).rejects.toThrow("binding-changed");
      expect(sendGuard).toHaveBeenCalledOnce();
      expect(f.queue.list(f.sessionId).data).toEqual([]);
      expect(
        readControlReceipt(f.directory, {
          requestId: sendUpload.requestId,
          deviceId: "device-a",
        }),
      ).toMatchObject({ found: false });

      // Even a tampered upload must not bypass or preempt the scope guard.
      const tamperedVersion =
        sendUpload.file.version === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64);
      const tamperedInput = [sendUpload.input[0], { ...sendUpload.file, version: tamperedVersion }];
      const tamperedRequest = { ...sendRequest, input: tamperedInput };
      const tamperedFingerprint = controlReceiptFingerprint(stableJson(tamperedRequest));
      const tamperedGuard = vi.fn(() => {
        throw new Error("binding-changed");
      });
      await expect(
        f.queue.tryQueueAcpSend(tamperedRequest, tamperedFingerprint, undefined, tamperedGuard),
      ).rejects.toThrow("binding-changed");
      expect(tamperedGuard).toHaveBeenCalledOnce();
      await expect(f.queue.tryQueueAcpSend(tamperedRequest, tamperedFingerprint)).rejects.toThrow(
        "attachment_changed",
      );

      const addUpload = await pinnedUpload(f, "Queued upload", false);
      const tamperedAddVersion =
        addUpload.file.version === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64);
      const tamperedAddInput = [
        addUpload.input[0],
        { ...addUpload.file, version: tamperedAddVersion },
      ];
      const addGuard = vi.fn(() => {
        throw new Error("binding-changed");
      });
      await expect(
        f.queue.control(
          {
            operation: "queue-add",
            sessionId: f.sessionId,
            requestId: addUpload.requestId,
            deviceId: "device-a",
            expectedRevision: 4,
            runtimeBootId: f.queue.bootId,
            experimentalEnabled: true,
            input: tamperedAddInput,
          },
          false,
          undefined,
          undefined,
          addGuard,
        ),
      ).rejects.toThrow("binding-changed");
      expect(addGuard).toHaveBeenCalledOnce();
      expect(f.queue.list(f.sessionId).data).toEqual([]);
      expect(
        readControlReceipt(f.directory, {
          requestId: addUpload.requestId,
          deviceId: "device-a",
        }),
      ).toMatchObject({ found: false });
      await expect(
        f.queue.control({
          operation: "queue-add",
          sessionId: f.sessionId,
          requestId: addUpload.requestId,
          deviceId: "device-a",
          expectedRevision: 4,
          runtimeBootId: f.queue.bootId,
          experimentalEnabled: true,
          input: tamperedAddInput,
        }),
      ).rejects.toThrow("attachment_changed");

      await expect(f.queue.tryQueueAcpSend(sendRequest, fingerprint)).resolves.toMatchObject({
        status: "queued",
      });
      expect(f.queue.list(f.sessionId).data).toMatchObject([
        { text: "Busy upload", hasAttachments: true },
      ]);
    },
  );

  it.each([
    null,
    "scheduled-dispatch-refused",
    "user-paused",
    "control-outcome-unconfirmed",
  ] as const)("orders a DSH send without lifting the %s pause", async (reason) => {
    const f = await fixture("deepseek-harness");
    await f.control()("queue-add", { text: "Already waiting" });
    const scope = f.queue.scope(f.sessionId)!;
    if (reason) f.queue.stateStore.pause(scope.key, reason);
    const requestId = randomUUID();
    const accepted = f.queue.tryQueuePersonalSend(
      scope,
      {
        sessionId: f.sessionId,
        requestId,
        deviceId: "device-b",
        fingerprint: controlReceiptFingerprint(
          stableDshWireValue({
            operation: "send",
            requestId,
            sessionId: f.sessionId,
            deviceId: "device-b",
            expectedRevision: 4,
            text: "New message",
          }),
        ),
        runtimeBootId: f.queue.bootId,
        expectedRevision: 4,
        workspaceId: scope.workspaceId,
        receiptEvidence: { executionMode: "dsh-follower" },
      },
      { input: "New message", requiresAttachments: false },
    );
    if (reason) {
      expect(accepted).toBeUndefined();
      expect(f.queue.list(f.sessionId)).toMatchObject({
        paused: true,
        reason,
        data: [{ text: "Already waiting" }],
      });
      return;
    }
    expect(accepted).toMatchObject({ status: "queued", requestId });
    await f.queue.schedule(await f.prepare());
    await f.queue.schedule(await f.prepare());
    expect(f.requests.map(({ text, deviceId }) => [text, deviceId])).toEqual([
      ["Already waiting", "device-a"],
      ["New message", "device-b"],
    ]);
  });

  it("keeps DSH attachment references durable while withholding file paths from the queue view", async () => {
    const f = await fixture("deepseek-harness");
    const input = [
      { type: "text", text: "with image" },
      {
        type: "image",
        path: path.join(f.directory, "staged-image.png"),
        name: "image.png",
        sha256: "c".repeat(64),
        size: 42,
        mediaType: "image/png",
      },
    ];
    const response = await f.control()("queue-add", { input });
    expect(response).toMatchObject({ accepted: true });
    const [queued] = f.queue.list(f.sessionId).data;
    expect(queued).toMatchObject({
      input: [{ type: "text", text: "with image" }, { type: "image" }],
      hasAttachments: true,
      actions: { update: { available: true } },
    });
    expect(queued?.input[1]).toEqual({ type: "image" });
    await expect(
      f.control()("queue-update", {
        queuedSubmissionId: queued?.id,
        text: "rewrite",
      }),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.queue.owns(f.sessionId, queued!.id)).toBe(true);
    expect(f.queue.owns(f.sessionId, randomUUID())).toBe(false);

    const restarted = f.open("boot-2");
    await expect(restarted.scheduleList()).resolves.toEqual([
      expect.objectContaining({ paused: true, next: null }),
    ]);
    await f.control(restarted)("queue-resume");
    const next = await f.prepare(restarted);
    await restarted.schedule(next);
    expect(f.requests).toEqual([
      expect.objectContaining({ input: [{ type: "text", text: "rewrite" }, input[1]] }),
    ]);
    expect(restarted.list(f.sessionId).data).toEqual([]);
  });

  it("waits for the DSH native queue to empty before preparing host work", async () => {
    const f = await fixture("deepseek-harness");
    await f.control()("queue-add", { text: "host work" });
    f.live({ queuedCount: 1 });
    await expect(f.queue.scheduleList()).resolves.toMatchObject([{ pending: true, next: null }]);
    expect(f.send).not.toHaveBeenCalled();
    f.live({ queuedCount: 0 });
    await f.queue.schedule(await f.prepare());
    expect(f.requests.map(({ text }) => text)).toEqual(["host work"]);
  });

  it("returns a DSH native busy refusal to the head without taking later work", async () => {
    const f = await fixture("deepseek-harness");
    await f.control()("queue-add", { text: "first" });
    await f.control()("queue-add", { text: "second" });
    const first = await f.prepare();
    f.send.mockImplementationOnce(async ({ requestId, sessionId, runtimeBootId }) => {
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
    await expect(f.queue.schedule(first)).resolves.toMatchObject({
      reason: "worker-busy",
      controlOutcome: "not-dispatched",
    });
    expect(f.queue.list(f.sessionId)).toMatchObject({
      paused: false,
      data: [{ id: first.itemId, text: "first" }, { text: "second" }],
    });
    const retry = await f.prepare();
    expect(retry.itemId).toBe(first.itemId);
    expect(retry.requestId).not.toBe(first.requestId);
    await f.queue.schedule(retry);
    await f.queue.schedule(await f.prepare());
    expect(f.requests.map(({ text }) => text)).toEqual(["first", "second"]);
  });

  it("routes DSH queue edits by observed ID and refuses stale or ambiguous IDs", async () => {
    const f = await fixture("deepseek-harness");
    await f.control()("queue-add", { text: "host only" });
    const [host] = f.queue.list(f.sessionId).data;
    const nativeId = randomUUID();
    const native = vi.fn(async () => ({ native: true }));
    const ids = [nativeId];
    const remove = (id: string, queueSource?: string) =>
      routeDshHostQueue(
        f.queue,
        {
          operation: "queue-delete",
          sessionId: f.sessionId,
          requestId: randomUUID(),
          deviceId: "device-a",
          experimentalEnabled: true,
          expectedRevision: 4,
          runtimeBootId: f.queue.bootId,
          queuedSubmissionId: id,
          ...(queueSource ? { queueSource } : {}),
        },
        async () => ({ data: ids.map((id) => ({ id })) }),
        native,
        false,
      );

    await expect(remove(nativeId)).resolves.toEqual({ native: true });
    await expect(remove(randomUUID())).resolves.toMatchObject({ controlOutcome: "not-dispatched" });
    ids.push(host!.id);
    await expect(remove(host!.id)).resolves.toMatchObject({ controlOutcome: "not-dispatched" });
    expect(native).toHaveBeenCalledTimes(1);
    expect(f.queue.list(f.sessionId).data.map(({ id }) => id)).toEqual([host!.id]);
    ids.pop();
    await expect(remove(host!.id, "native")).resolves.toMatchObject({ accepted: true });
    expect(native).toHaveBeenCalledTimes(1);
    expect(f.queue.list(f.sessionId).data).toEqual([]);
  });

  it.each([
    ["queue-delete", "native queue read", true],
    ["queue-delete", "native queue read", false],
    ["queue-delete", "staged queue row", true],
    ["queue-delete", "staged queue row", false],
    ["queue-update", "staged queue row", true],
    ["queue-update", "staged queue row", false],
  ] as const)(
    "rechecks the original DSH report at the host queue write (%s, %s, %s)",
    async (operation, at, continuous) => {
      const f = await fixture("deepseek-harness");
      if (operation === "queue-update") registerLead(f);
      const existing = await f.control()("queue-add", { text: "Pending report" });
      const [reportRow] = f.queue.list(f.sessionId).data;
      expect(existing.accepted).toBe(true);
      let current = true;
      const bridge = {
        request: vi.fn(async (value: Record<string, unknown>) => {
          expect(value.operation).toBe("queue-list");
          if (at === "native queue read") current = continuous;
          return { data: [] };
        }),
        delegatedRequest: vi.fn(),
        supportsIdlePrompt: () => true,
        live: () => ({ status: "idle", executionLocation: "terminal", queuedCount: 0 }),
      } as unknown as DshBridge;
      const queue = new DshHostQueue(f.queue, bridge);
      const provider = new DshSessionProvider(bridge, undefined, (request, origin) =>
        queue.request(request, origin),
      );
      const assertCurrent = () => {
        if (!current) throw new Error("report-authorization-changed");
      };
      const queueKey = f.queue.scope(f.sessionId)!.key;
      const requestId = randomUUID();
      let staged = 0;
      const run = StatementSync.prototype.run;
      const observer = vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
        this: StatementSync,
        ...args
      ) {
        const reply = Reflect.apply(run, this, args) as ReturnType<StatementSync["run"]>;
        if (
          this.sourceSQL.startsWith("UPDATE claude_host_states SET record=") &&
          args[1] === queueKey
        ) {
          staged += Number(reply.changes);
          if (at === "staged queue row") current = continuous;
        }
        return reply;
      });
      try {
        const result = provider.reportRequest(
          {
            operation,
            sessionId: f.sessionId,
            requestId,
            deviceId: "device-a",
            queuedSubmissionId: reportRow!.id,
            runtimeBootId: f.queue.bootId,
            expectedRevision: 4,
            experimentalEnabled: true,
            ...(operation === "queue-update" && { text: "Merged report" }),
          },
          {
            beforeDispatch: assertCurrent,
            beforeQueueWithdrawal(_database, item) {
              expect(item.id).toBe(reportRow!.id);
              assertCurrent();
            },
          },
        );
        if (continuous) await expect(result).resolves.toMatchObject({ accepted: true });
        else await expect(result).rejects.toThrow("report-authorization-changed");
      } finally {
        observer.mockRestore();
      }
      expect(staged).toBe(at === "native queue read" && !continuous ? 0 : 1);
      expect(f.queue.list(f.sessionId).data.map(({ id, text }) => ({ id, text }))).toEqual(
        continuous && operation === "queue-delete"
          ? []
          : [{ id: reportRow!.id, text: continuous ? "Merged report" : "Pending report" }],
      );
      const receipt = readControlReceipt(f.directory, { requestId, deviceId: "device-a" });
      if (continuous) expect(receipt).toMatchObject({ status: "accepted" });
      else expect(receipt.found).toBe(false);
      expect(bridge.delegatedRequest).not.toHaveBeenCalled();
    },
  );

  it("keeps DSH host dispatch on a capable replacement and projects unsupported retained work as paused", async () => {
    const f = await fixture("deepseek-harness");
    const scope = f.queue.scope(f.sessionId)!;
    f.queue.stateStore.update(scope.key, () => undefined);
    const live = { status: "idle", sendEnabled: true, executionLocation: "agentkib" };
    const native = vi.fn(async (request: Record<string, unknown>) => {
      if (request.operation === "queue-list") return { data: [] };
      if (request.operation === "capabilities") return { features: {} };
      return { native: true };
    });
    const supportsIdlePrompt = vi.fn(() => false);
    const dsh = new DshHostQueue(f.queue, {
      live: () => live,
      request: native,
      delegatedRequest: native,
      queueMigrationConnection: () => undefined,
      dispatchIdlePrompt: async () => ({}),
      replayQueueSubmission: () => undefined,
      supportsIdlePrompt,
    });
    const request = (operation: string) => ({
      operation,
      sessionId: f.sessionId,
      requestId: randomUUID(),
      deviceId: "device-a",
      runtimeBootId: f.queue.bootId,
      experimentalEnabled: true,
      expectedRevision: 4,
      text: "host input",
    });
    await expect(dsh.live(f.sessionId)).resolves.toEqual(live);
    const personal = { kind: "person" } as const;
    await expect(dsh.request(request("capabilities"), personal)).resolves.toEqual({ features: {} });
    await expect(dsh.request(request("queue-add"), personal)).resolves.toEqual({ native: true });

    supportsIdlePrompt.mockReturnValue(true);
    await expect(dsh.request(request("capabilities"), personal)).resolves.toMatchObject({
      features: { "stop-pauses-queue": { available: true } },
    });
    await expect(dsh.live(f.sessionId)).resolves.toMatchObject({
      sendEnabled: true,
      queueEnabled: true,
    });
    await expect(dsh.request(request("queue-add"), personal)).resolves.toMatchObject({
      accepted: true,
    });
    expect(f.queue.list(f.sessionId).data).toHaveLength(1);

    supportsIdlePrompt.mockReturnValue(false);
    await expect(dsh.live(f.sessionId)).resolves.toMatchObject({
      sendEnabled: false,
      queueEnabled: false,
      reason: "worker-queue-paused",
      workerQueue: { paused: true, reason: "system", requiresResume: true, canQueue: false },
    });
    await expect(dsh.request(request("queue-list"), personal)).resolves.toMatchObject({
      paused: true,
      requiresResume: true,
      data: [{ queueSource: "host", text: "host input" }],
    });
    await expect(dsh.request(request("queue-add"), personal)).resolves.toMatchObject({
      controlOutcome: "not-dispatched",
    });
    await expect(dsh.request(request("capabilities"), personal)).resolves.toMatchObject({
      features: {
        "queue-add": { available: false },
        "queue-resume": { available: false },
        "queue-delete": { available: true },
      },
    });
    const retained = f.queue.list(f.sessionId).data;
    supportsIdlePrompt.mockReturnValue(true);
    await expect(dsh.live(f.sessionId)).resolves.toMatchObject({
      sendEnabled: true,
      queueEnabled: true,
    });
    expect(f.queue.list(f.sessionId).data).toEqual(retained);
    expect(retained).toHaveLength(1);
  });

  it.each(["healthy", "other workspace", "unknown version", "native write"] as const)(
    "seals pre-upgrade Antigravity reservations before scheduled dispatch (%s)",
    async (scenario) => {
      const f = await fixture("antigravity");
      const pending = ["First pending", "Second pending"];
      const inputs = [
        "Already accepted",
        "Outcome unknown",
        ...pending,
        "Confirmed refusal",
        "Dispatched without receipt",
        "Unknown without receipt",
      ];
      for (const text of inputs) persistHistoricalQueue(f, text);
      const store = new ClaudeHostStateStore(f.directory, f.queue.bootId);
      const [key] = store.keysWithPrefix("serial-session-queue:");
      const work = store.peek(key!)!.work;
      seedSerialQueueFixture(store, key!, (state) => {
        state.work[0]!.status = "dispatched";
        state.work[1]!.status = "unknown";
        state.work[3]!.status = "pending";
        state.work[4]!.status = "dispatched";
        state.work[5]!.status = "dispatched";
        state.work[6]!.status = "unknown";
      });
      for (const [index, result] of [
        [0, { accepted: true }],
        [1, { accepted: false, controlOutcome: "unknown" }],
        [4, { accepted: false, controlOutcome: "not-dispatched" }],
      ] as const) {
        const { requestId, deviceId } = work[index]!;
        persistScheduledClaimFixture(
          f.directory,
          requestId,
          f.sessionId,
          "0.37.4-fixture",
          deviceId,
          {
            operation: "send",
            executionMode: "antigravity-acp-managed",
            workspaceId:
              index === 4 && scenario === "other workspace" ? "other-workspace" : "workspace",
            ...(index === 4 && scenario === "native write" && { agyFirstPromptWritten: true }),
          },
        );
        dispatchManagedCommand(f.directory, requestId);
        finishManagedCommand(f.directory, requestId, result);
        if (index === 4 && scenario === "unknown version") {
          const database = openManagedLedger(f.directory, true)!;
          try {
            expect(
              database
                .prepare("UPDATE managed_commands SET claim_version=2 WHERE request_id=?")
                .run(requestId).changes,
            ).toBe(1);
          } finally {
            database.close();
          }
        }
      }
      for (const { requestId, deviceId } of work.slice(5))
        expect(readControlReceipt(f.directory, { requestId, deviceId })).toMatchObject({
          found: false,
        });
      const resetsAt = Date.now() - 1;
      saveManagedUsageLimit(f.directory, f.sessionId, {
        agent: "antigravity",
        resetsAt,
        continueAt: resetsAt,
        autoContinues: 1,
        deviceId: "device-a",
      });
      const isolate = () =>
        initializeProviderWork(
          f.directory,
          {
            sessions: {
              get: (id) =>
                id === f.sessionId
                  ? { agent: "antigravity", title: null, workspace_id: "workspace" }
                  : null,
            },
            close: vi.fn(),
          },
          process.platform === "darwin" ? {} : { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" },
        );
      const oldReceipt = readControlReceipt(f.directory, {
        requestId: work[4]!.requestId,
        deviceId: "device-a",
      });
      isolate();
      const parked = store.peek(key!)!;
      expect(parked).toMatchObject({ paused: true, reason: "user-paused" });
      expect(parked.work.map(({ id }) => id)).toEqual(work.map(({ id }) => id));
      expect(parked.work.slice(0, 4).map(({ requestId }) => requestId)).toEqual(
        work.slice(0, 4).map(({ requestId }) => requestId),
      );
      // The pre-activation envelope can be read, but lacks the request version
      // and input needed to authorize a new reservation.
      expect(parked.work[4]!.requestId).toBe(work[4]!.requestId);
      expect(parked.work[4]!.input).toEqual(work[4]!.input);
      expect(parked.settledRequests).not.toContain(work[4]!.originRequestId);
      expect(parked.settledRequests).toContain(work[0]!.originRequestId);
      expect(parked.work[0]!.input).toBe("");
      expect(
        readControlReceipt(f.directory, { requestId: work[4]!.requestId, deviceId: "device-a" }),
      ).toEqual(oldReceipt);
      expect(parked.work).toMatchObject([
        { status: "succeeded" },
        { status: "cancelled", outcomeUnconfirmed: true },
        { status: "pending", requiresUpgradeResume: true },
        { status: "pending", requiresUpgradeResume: true },
        { status: "cancelled", outcomeUnconfirmed: true, requestId: work[4]!.requestId },
        { status: "cancelled", outcomeUnconfirmed: true, requestId: work[5]!.requestId },
        { status: "cancelled", outcomeUnconfirmed: true, requestId: work[6]!.requestId },
      ]);
      expect(readManagedUsageLimit(f.directory, f.sessionId)?.limit).toMatchObject({
        resetsAt,
        continueAt: null,
        manual: "cancelled",
        autoContinues: 1,
        deviceId: "device-a",
      });
      isolate();
      expect(store.peek(key!)).toEqual(parked);
      const restarted = f.open("upgraded");
      restarted.invalidate("device-a", true);
      restarted.invalidate("device-a");
      expect(await restarted.scheduleList()).toMatchObject([{ paused: true, next: null }]);
      expect(f.send).not.toHaveBeenCalled();
      expect(restarted.list(f.sessionId).data.some(({ id }) => id === work[4]!.id)).toBe(false);
      expect(
        await f.control(restarted)("queue-delete", {
          queuedSubmissionId: work[4]!.id,
        }),
      ).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      await f.control(restarted)("queue-resume");
      for (let index = 2; index < 2 + pending.length; index++) {
        const request = await f.prepare(restarted);
        expect(request).toMatchObject({
          requestId: parked.work[index]!.requestId,
          itemId: work[index]!.id,
        });
        expect(await restarted.schedule(request)).toMatchObject({ accepted: true });
      }
      isolate();
      expect(await f.open("after-recovery").scheduleList()).toEqual([]);
      expect(f.requests.map(({ text }) => text)).toEqual(pending);
      expect(store.peek(key!)!.work[4]).toEqual(parked.work[4]);
      expect(store.peek(key!)!.settledRequests).not.toContain(work[4]!.originRequestId);

      await f.control(restarted)("queue-add", { text: "Added after activation" });
      isolate();
      expect(await restarted.scheduleList()).toMatchObject([
        { paused: false, next: { kind: "queue" } },
      ]);
      // A downgraded writer does not know the side table when it admits new work.
      seedSerialQueueFixture(store, key!, (state) => {
        const item = state.work.find(({ status }) => status === "pending")!;
        state.work.push({
          ...item,
          id: randomUUID(),
          requestId: randomUUID(),
          originRequestId: randomUUID(),
          input: "Added while downgraded",
        });
      });
      isolate();
      expect(await f.open("upgraded-again").scheduleList()).toMatchObject([
        { paused: true, next: null },
      ]);
      expect(f.requests.map(({ text }) => text)).toEqual(pending);
    },
  );

  it.each(["expiry", "revision", "schedule-pause", "preflight"] as const)(
    "preserves a reopened legacy dispatch time through %s",
    async (action) => {
      const f = await fixture("antigravity");
      await f.control()("queue-add", { text: "Keep the legacy attempt" });
      const key = f.queue.scope(f.sessionId)!.key;
      seedSerialQueueFixture(f.queue.stateStore, key, (state) => {
        state.work[0]!.dispatchedAt = Date.now() - 1_000;
      });
      const restarted = f.open("replacement-boot");
      await f.control(restarted)("queue-resume");
      const prior = restarted.stateStore.peek(key)!.work[0]!;
      const permit = await f.prepare(restarted);
      if (action === "expiry") {
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15_001);
        try {
          await restarted.scheduleList();
        } finally {
          clock.mockRestore();
        }
      } else if (action === "schedule-pause") {
        expect(
          await restarted.schedule({
            operation: "schedule-pause",
            sessionId: f.sessionId,
            requestId: randomUUID(),
            deviceId: permit.deviceId,
            runtimeBootId: restarted.bootId,
            itemId: permit.itemId,
            scheduledRequestId: permit.requestId,
          }),
        ).toMatchObject({ schedulePaused: true });
      } else {
        if (action === "revision") f.live({ revision: 5 });
        // If called, the provider returns a new unwritten result which cannot settle old evidence.
        f.send.mockResolvedValueOnce({ accepted: false, controlOutcome: "not-dispatched" });
        expect(await restarted.schedule(permit)).toMatchObject({
          accepted: false,
          controlOutcome: action === "preflight" ? "unknown" : "not-dispatched",
        });
      }
      expect(f.send).not.toHaveBeenCalled();
      expect(restarted.stateStore.peek(key)!.work[0]).toEqual({
        ...prior,
        status: action === "preflight" ? "unknown" : "pending",
      });
      if (action === "preflight")
        expect(await restarted.scheduleList()).toMatchObject([{ next: null, paused: true }]);
    },
  );

  it("does not publish or claim a pending ID that already has a command receipt", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "Blocked head" });
    await f.control()("queue-add", { text: "Healthy later item" });
    const [row] = await f.queue.scheduleList();
    const head = row!.next!;
    const request = {
      operation: "send",
      sessionId: f.sessionId,
      requestId: head.requestId,
      deviceId: head.deviceId,
      runtimeBootId: f.queue.bootId,
      expectedRevision: row!.revision,
      experimentalEnabled: true,
      text: "Blocked head",
    };
    recordScheduledSendClaim(f, request, "antigravity-acp-managed", true);
    expect(await f.queue.scheduleList()).toMatchObject([{ next: null }]);
    await expect(
      f.queue.schedule({
        operation: "schedule-prepare",
        sessionId: f.sessionId,
        requestId: head.requestId,
        deviceId: head.deviceId,
        runtimeBootId: f.queue.bootId,
        expectedRevision: row!.revision,
        itemId: head.itemId,
      }),
    ).rejects.toThrow("control-outcome-unconfirmed");
    expect(f.queue.list(f.sessionId).data[0]).toMatchObject({
      requestId: head.requestId,
      status: "pending",
    });
    expect(f.send).not.toHaveBeenCalled();
  });

  it("binds a queue.prepare ticket to its exact item, request, device, revision, and boot", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "Prepared exactly once" });
    const [row] = await f.queue.scheduleList();
    const item = row!.next!;
    const fields = {
      sessionId: f.sessionId,
      requestId: item.requestId,
      deviceId: item.deviceId,
      runtimeBootId: f.queue.bootId,
      expectedRevision: row!.revision,
      itemId: item.itemId,
    };
    const ticket = await f.queue.schedule({ operation: "schedule-prepare", ...fields });
    expect(ticket).toMatchObject({ accepted: true, permitId: expect.any(String) });
    for (const mismatch of [
      { itemId: randomUUID() },
      { requestId: randomUUID() },
      { deviceId: "device-b" },
      { expectedRevision: fields.expectedRevision + 1 },
      { runtimeBootId: randomUUID() },
      { permitId: randomUUID() },
    ]) {
      const refused = await f.queue
        .schedule({
          operation: "schedule-dispatch",
          ...fields,
          permitId: ticket.permitId,
          ...mismatch,
        })
        .catch(() => ({ accepted: false }));
      expect(refused.accepted).toBe(false);
      expect(f.requests).toEqual([]);
    }
    const dispatch = { operation: "schedule-dispatch", ...fields, permitId: ticket.permitId };
    await expect(f.queue.schedule(dispatch)).resolves.toMatchObject({ accepted: true });
    await expect(f.queue.schedule(dispatch)).rejects.toThrow("schedule-permit-unavailable");
    expect(f.requests).toMatchObject([{ text: "Prepared exactly once" }]);
  });

  it("rejects the wrong request at queue.prepare, then prepares and sends for the rightful request", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "Only the rightful request may claim this draft" });
    const [row] = await f.queue.scheduleList();
    const next = row!.next!;
    const key = f.queue.scope(f.sessionId)!.key;
    const before = f.queue.stateStore.peek(key);
    const fields = {
      sessionId: f.sessionId,
      requestId: next.requestId,
      deviceId: next.deviceId,
      runtimeBootId: f.queue.bootId,
      expectedRevision: row!.revision,
      itemId: next.itemId,
    };
    await expect(
      f.queue.schedule({ ...fields, operation: "schedule-prepare", requestId: randomUUID() }),
    ).rejects.toThrow("stale-schedule-item");
    expect(f.queue.stateStore.peek(key)).toEqual(before);
    expect(f.requests).toEqual([]);
    const rightful = await f.queue.schedule({ ...fields, operation: "schedule-prepare" });
    expect(rightful).toMatchObject({ accepted: true, permitId: expect.any(String) });
    expect(f.queue.stateStore.peek(key)?.work[0]?.status).toBe("claimed");
    expect(f.requests).toEqual([]);
    await expect(
      f.queue.schedule({ ...fields, operation: "schedule-dispatch", permitId: rightful.permitId }),
    ).resolves.toMatchObject({ accepted: true });
    expect(f.requests).toEqual([expect.objectContaining({ requestId: fields.requestId })]);
  });

  it("cannot claim or dispatch a managed queue item through the general Claude storage methods", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "Keep the prepared queue draft" });
    const scope = f.queue.scope(f.sessionId)!;
    const { key } = scope;
    // A separate unconfigured store must recognize the managed row from its persisted key.
    const unconfigured = new ClaudeHostStateStore(f.directory, f.queue.bootId);
    function throughCommit(
      proposal:
        | Omit<Extract<QueueScheduleIntent, { action: "claim" }>, "permit">
        | Omit<Extract<QueueScheduleIntent, { action: "handoff" }>, "permit">,
    ) {
      const database = openManagedLedger(f.directory, true)!;
      try {
        database.exec("BEGIN IMMEDIATE");
        const record = String(
          database.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(key)
            ?.record,
        );
        const state: NonNullable<ReturnType<typeof unconfigured.peek>> = JSON.parse(record);
        const item = state.work[0]!;
        const prepare = proposal.action === "claim";
        // A verdict on caller-provided facts does not furnish a store-issued proof.
        const verdict = transitionAuthority.transitionAuthority({
          kind: "facts",
          facts: permits,
          action: prepare ? "prepare" : "handoff",
          binding: {
            subject: stableJson([key, state.bootId, state.revision, item, proposal.request]),
            writes: [prepare ? "queue:item:claim" : "queue:item:dispatch"],
          },
        });
        const commit = beginQueueStoreCommit(database, key, record, state);
        item.status = prepare ? "claimed" : "dispatched";
        if (!prepare) item.dispatchedAt = Date.now();
        state.revision++;
        expect(verdict.permit).toBeDefined();
        expect(() => commit.stage(state, { ...proposal, permit: verdict.permit! })).toThrow(
          "transition-permit-mismatch",
        );
      } finally {
        database.exec("ROLLBACK");
        database.close();
      }
    }
    const pending = unconfigured.peek(key)!;
    const [item] = pending.work;
    expect(() => unconfigured.claim(key, item!.id, item!.deviceId)).toThrow(
      "invalid-schedule-request",
    );
    expect(unconfigured.peek(key)).toEqual(pending);
    const preparation = {
      sessionId: f.sessionId,
      requestId: item!.requestId,
      deviceId: item!.deviceId,
      runtimeBootId: f.queue.bootId,
      expectedRevision: (await f.queue.scheduleList())[0]!.revision,
      itemId: item!.id,
    };
    throughCommit({ action: "claim", itemId: item!.id, request: preparation });
    expect(unconfigured.peek(key)).toEqual(pending);

    const reserve = vi.spyOn(f.queue.stateStore, "reserveSerial");
    const ticket = await f.prepare();
    const { reservation } = reserve.mock.results[0]!.value!;
    reserve.mockRestore();
    const prepared = unconfigured.peek(key);
    expect(prepared?.work[0]?.status).toBe("claimed");
    expect(() => f.queue.stateStore.dispatched(key, ticket.itemId)).toThrow(
      "invalid-schedule-request",
    );
    expect(() => unconfigured.dispatched(key, ticket.itemId)).toThrow("invalid-schedule-request");
    const actualInput = queuedSendRequest(ticket, item!.input);
    throughCommit({ action: "handoff", itemId: item!.id, request: actualInput });
    expect(() =>
      unconfigured.dispatchSerial(scope, ticket.itemId, reservation, actualInput, false),
    ).toThrow("schedule-permit-unavailable");
    expect(() =>
      f.queue.stateStore.dispatchSerial(
        scope,
        ticket.itemId,
        reservation,
        queuedSendRequest(ticket, "Different input"),
        false,
      ),
    ).toThrow("stale-schedule-item");
    expect(unconfigured.peek(key)).toEqual(prepared);
    expect(f.requests).toEqual([]);
    await expect(f.queue.schedule(ticket)).resolves.toMatchObject({ accepted: true });
    expect(f.requests).toEqual([expect.objectContaining({ requestId: ticket.requestId })]);
  });

  it("expires a queue.prepare ticket before native handoff", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "Expired ticket" });
    const ticket = await f.prepare();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15_001);
    try {
      await expect(f.queue.schedule(ticket)).rejects.toThrow("schedule-permit-unavailable");
      expect(f.send).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects queue.prepare when the current queue item is no longer the ticket owner", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "Ticket owner" });
    const [row] = await f.queue.scheduleList();
    const item = row!.next!;
    const ticket = await f.queue.schedule({
      operation: "schedule-prepare",
      sessionId: f.sessionId,
      requestId: item.requestId,
      deviceId: item.deviceId,
      runtimeBootId: f.queue.bootId,
      expectedRevision: row!.revision,
      itemId: item.itemId,
    });
    seedSerialQueueFixture(f.queue.stateStore, f.queue.scope(f.sessionId)!.key, (state) => {
      state.work = [];
    });
    const refused = await f.queue
      .schedule({
        operation: "schedule-dispatch",
        sessionId: f.sessionId,
        requestId: item.requestId,
        deviceId: item.deviceId,
        runtimeBootId: f.queue.bootId,
        expectedRevision: row!.revision,
        itemId: item.itemId,
        permitId: ticket.permitId,
      })
      .catch((error) => ({ reason: error instanceof Error ? error.message : String(error) }));
    expect(refused).toMatchObject({ accepted: false });
    expect(f.requests).toEqual([]);
  });

  it("rejects a foreign command using a reserved attempt without recording a receipt", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "Keep reserved" });
    const permit = await f.prepare();
    const before = f.queue.list(f.sessionId);
    expect(() =>
      claimManagedCommand(
        f.directory,
        permit.requestId,
        "another-session",
        "foreign-claim",
        "device-a",
        {
          operation: "settings",
        },
      ),
    ).toThrow("request-id-reused-with-different-input");
    expect(
      readControlReceipt(f.directory, { requestId: permit.requestId, deviceId: "device-a" }),
    ).toMatchObject({ found: false });
    expect(f.queue.list(f.sessionId)).toEqual(before);
    expect(await f.queue.schedule(permit)).toMatchObject({ accepted: true });
    expect(f.requests.map(({ text }) => text)).toEqual(["Keep reserved"]);
  });

  it("keeps a removed item's actual number owned by its admission", async () => {
    const f = await fixture("antigravity");
    const control = f.control();
    const added = await control("queue-add", { text: "Remove pending" });
    const item = added.queuedSubmission as { id: string; requestId: string };
    expect(await control("queue-delete", { queuedSubmissionId: item.id })).toMatchObject({
      accepted: true,
    });
    expect(await control("queue-pause", { requestId: item.requestId })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(
      readControlReceipt(f.directory, { requestId: item.requestId, deviceId: "device-a" }),
    ).toMatchObject({ found: false });
    expect(f.queue.list(f.sessionId)).toMatchObject({ data: [], paused: false });
  });

  it("preserves the original attempt when a previously registered refusal row disappears", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "No proof after registration" });
    const permit = await f.prepare();
    f.send.mockImplementationOnce(async (request) => {
      recordScheduledSendClaim(f, request, "antigravity-acp-managed");
      const db = openManagedLedger(f.directory, true)!;
      try {
        expect(
          db.prepare("DELETE FROM managed_commands WHERE request_id=?").run(permit.requestId)
            .changes,
        ).toBe(1);
      } finally {
        db.close();
      }
      return { accepted: false, controlOutcome: "not-dispatched" };
    });
    expect(await f.queue.schedule(permit)).toMatchObject({ controlOutcome: "unknown" });
    expect(f.queue.list(f.sessionId).data).toMatchObject([
      { requestId: permit.requestId, status: "unknown" },
    ]);
    expect(await f.queue.scheduleList()).toMatchObject([{ next: null, paused: true }]);
    expect(f.requests).toEqual([]);
  });

  it("refuses the final queue write when an observed claim disappears", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "No claim at the final write" });
    const permit = await f.prepare();
    f.send.mockImplementationOnce(async (request, beforeWrite) => {
      recordScheduledSendClaim(f, request, "antigravity-acp-managed");
      const db = openManagedLedger(f.directory, true)!;
      try {
        expect(
          db.prepare("DELETE FROM managed_commands WHERE request_id=?").run(permit.requestId)
            .changes,
        ).toBe(1);
      } finally {
        db.close();
      }
      beforeWrite();
      f.requests.push(request);
      return { accepted: true, controlOutcome: "accepted" };
    });
    expect(await f.queue.schedule(permit)).toMatchObject({ controlOutcome: "unknown" });
    expect(f.queue.list(f.sessionId).data).toMatchObject([
      { requestId: permit.requestId, status: "unknown" },
    ]);
    expect(await f.queue.scheduleList()).toMatchObject([{ next: null, paused: true }]);
    expect(f.requests).toEqual([]);
  });

  it("keeps an interrupted serial preflight on the same number after host restart", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "Interrupted" });
    const permit = await f.prepare();
    const reopened = f.open("new-host");
    expect(await reopened.scheduleList()).toMatchObject([{ paused: true, next: null }]);
    expect(reopened.list(f.sessionId).data).toMatchObject([
      { id: permit.itemId, requestId: permit.requestId, status: "unknown" },
    ]);
    await expect(f.control(reopened)("queue-resume")).rejects.toThrow(
      "control-outcome-unconfirmed",
    );
    expect(f.send).not.toHaveBeenCalled();
  });

  it("does not use Claude schedule receipts to reopen a serial attempt", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "Interrupted serial input" });
    const permit = await f.prepare();
    const key = f.queue.scope(f.sessionId)!.key;
    persistScheduledClaimFixture(
      f.directory,
      permit.requestId,
      key,
      "wrong-scope",
      permit.deviceId,
      {
        operation: "send",
        executionMode: "claude-managed",
      },
    );
    const db = openManagedLedger(f.directory, true)!;
    try {
      expect(
        db
          .prepare("UPDATE managed_commands SET phase='resolved', result=? WHERE request_id=?")
          .run(
            JSON.stringify({ accepted: false, controlOutcome: "not-dispatched" }),
            permit.requestId,
          ).changes,
      ).toBe(1);
    } finally {
      db.close();
    }
    const reopened = f.open("new-host");
    expect(await reopened.scheduleList()).toMatchObject([{ paused: true, next: null }]);
    expect(reopened.list(f.sessionId).data).toMatchObject([
      { id: permit.itemId, requestId: permit.requestId, status: "unknown" },
    ]);
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each(["same attempt", "different attempt"] as const)(
    "releases only the claimed attempt owned by the expired permit (%s)",
    async (shape) => {
      const f = await fixture("antigravity");
      await f.control()("queue-add", { text: "Keep the claimed input" });
      const permit = await f.prepare();
      const { key } = f.queue.scope(f.sessionId)!;
      const before = seedSerialQueueFixture(f.queue.stateStore, key, (state) => {
        const item = state.work[0]!;
        expect(item.status).toBe("claimed");
        if (shape === "different attempt") item.requestId = randomUUID();
        return structuredClone(item);
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15_001);
      try {
        expect(await f.queue.scheduleList()).toMatchObject([
          { next: shape === "same attempt" ? { requestId: permit.requestId } : null },
        ]);
      } finally {
        clock.mockRestore();
      }
      expect(f.queue.stateStore.peek(key)?.work).toEqual([
        { ...before, status: shape === "same attempt" ? "pending" : "claimed" },
      ]);
      expect(f.send).not.toHaveBeenCalled();
    },
  );

  it("keeps an unresolved claim when the sending permit is revoked before the write", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "Keep the original claim" });
    const permit = await f.prepare();
    const key = f.queue.scope(f.sessionId)!.key;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.send.mockImplementationOnce(async (request, beforeWrite) => {
      recordScheduledSendClaim(f, request, "antigravity-acp-managed", true);
      entered.resolve();
      await resume.promise;
      beforeWrite();
      throw new Error("unexpected native write");
    });
    const sending = f.queue.schedule(permit);
    await entered.promise;
    try {
      f.queue.invalidate(permit.deviceId);
    } finally {
      resume.resolve();
    }
    expect(await sending).toMatchObject({ accepted: false });
    expect(f.queue.stateStore.peek(key)!.work[0]).toMatchObject({
      status: "unknown",
      requestId: permit.requestId,
    });
    expect(
      readControlReceipt(f.directory, {
        requestId: permit.requestId,
        deviceId: permit.deviceId,
      }),
    ).toMatchObject({ status: "unknown" });
    expect(await f.queue.scheduleList()).toMatchObject([{ paused: true, next: null }]);
  });

  it("keeps a dispatch timestamp that changes while the adapter returns", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "Keep the recorded time" });
    const permit = await f.prepare();
    const key = f.queue.scope(f.sessionId)!.key;
    let replacementTime = 0;
    f.send.mockImplementationOnce(async (request, markDispatched) => {
      recordScheduledSendClaim(f, request, "antigravity-acp-managed");
      markDispatched();
      dispatchManagedCommand(f.directory, request.requestId);
      replacementTime = seedSerialQueueFixture(f.queue.stateStore, key, (state) => {
        const item = state.work[0]!;
        item.dispatchedAt = item.dispatchedAt! + 1;
        return item.dispatchedAt;
      });
      return { accepted: false, controlOutcome: "not-dispatched" };
    });
    expect(await f.queue.schedule(permit)).toMatchObject({ controlOutcome: "unknown" });
    expect(f.queue.stateStore.peek(key)!.work[0]).toMatchObject({
      status: "unknown",
      requestId: permit.requestId,
      dispatchedAt: replacementTime,
    });
  });

  it.each(["requestId", "deviceId", "originRequestId", "originDeviceId"] as const)(
    "does not update a replacement text queue attempt when %s changes",
    async (field) => {
      const f = await fixture("antigravity");
      await f.control()("queue-add", { text: "Bound to its original attempt" });
      const permit = await f.prepare();
      const key = f.queue.scope(f.sessionId)!.key;
      const replacement = seedSerialQueueFixture(f.queue.stateStore, key, (state) => {
        state.work[0]![field] = randomUUID();
        return structuredClone(state.work[0]);
      });
      expect(await f.queue.schedule(permit)).toMatchObject({ accepted: false });
      expect(f.requests).toEqual([]);
      expect(f.queue.stateStore.peek(key)!.work[0]).toEqual(replacement);
    },
  );

  it.each([
    "wrong request",
    "wrong boot",
    "wrong session",
    "wrong device",
    "completed",
    "different input",
    "native terminal",
    "outstanding claim",
    "legacy unknown",
  ] as const)("preserves the original attempt when its receipt has %s", async (conflict) => {
    const f = await fixture("antigravity");
    const key = f.queue.scope(f.sessionId)!.key;
    await f.control()("queue-add", { text: "Hold conflicting receipts" });
    const permit = await f.prepare();
    const refusal = {
      accepted: false,
      completed: conflict === "completed",
      controlOutcome: "not-dispatched",
      requestId: conflict === "wrong request" ? randomUUID() : permit.requestId,
      sessionId: conflict === "wrong session" ? "another-session" : f.sessionId,
      runtimeBootId: conflict === "wrong boot" ? "older-boot" : f.queue.bootId,
      reason: "session-busy",
    };
    const database = openManagedLedger(f.directory)!;
    onTestFinished(() => database.close());
    const receipt = () =>
      database.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(permit.requestId);
    let before: ReturnType<typeof receipt>;
    f.send.mockImplementationOnce(async (request) => {
      recordScheduledSendClaim(
        f,
        {
          ...request,
          ...(conflict === "different input" && { text: "Different text" }),
          ...(conflict === "wrong device" && { deviceId: "another-device" }),
        },
        "antigravity-acp-managed",
      );
      if (conflict !== "outstanding claim")
        finishManagedCommand(f.directory, permit.requestId, {
          ...refusal,
          ...(conflict === "legacy unknown" && { outcome: "unknown" }),
        });
      if (conflict === "native terminal") {
        database
          .prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.agyPromptTerminal',json(?))
          WHERE request_id=?`)
          .run('{"rpcId":"1","outcome":"completed","at":1}', permit.requestId);
      }
      before = receipt();
      // A caller may receive an ordinary preflight refusal despite contradictory stored evidence.
      return { accepted: false, controlOutcome: "not-dispatched", reason: "session-busy" };
    });
    expect(await f.queue.schedule(permit)).toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
    });
    expect(receipt()).toEqual(before);
    expect(f.queue.stateStore.peek(key)!.work[0]).toMatchObject({
      status: "unknown",
      requestId: permit.requestId,
    });
    expect(await f.queue.scheduleList()).toMatchObject([{ paused: true, next: null }]);
    expect(f.requests).toEqual([]);
  });

  it.each([
    { queuedSubmission: { status: "pending" } },
    { status: "queued" },
    { status: "unknown" },
    { outcome: "unknown" },
    { operation: "queue-add" },
    { deviceId: "wrong-device" },
  ])(
    "holds a contradictory live refusal even without a durable claim (%j)",
    async (counterevidence) => {
      const f = await fixture("antigravity");
      await f.control()("queue-add", { text: "Keep the original attempt" });
      const permit = await f.prepare();
      f.send.mockResolvedValueOnce({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "session-busy",
        ...counterevidence,
      });
      expect(await f.queue.schedule(permit)).toMatchObject({
        accepted: false,
        controlOutcome: "unknown",
      });
      const key = f.queue.scope(f.sessionId)!.key;
      expect(f.queue.stateStore.peek(key)!.work[0]).toMatchObject({
        status: "unknown",
        requestId: permit.requestId,
      });
      expect(await f.queue.scheduleList()).toMatchObject([{ paused: true, next: null }]);
      expect(
        readControlReceipt(f.directory, {
          requestId: permit.requestId,
          deviceId: permit.deviceId,
        }),
      ).toMatchObject({ found: false });
      expect(f.requests).toEqual([]);
    },
  );

  it.each([
    ["antigravity", "antigravity-acp-managed"],
    ["devin", "devin-print"],
    ["deepseek-harness", "dsh-follower"],
  ] as const)(
    "rotates only a settled %s queue attempt and retains its receipt",
    async (agent, mode) => {
      const f = await fixture(agent);
      const originRequestId = randomUUID();
      await f.control()("queue-add", { requestId: originRequestId, text: "Keep queue order" });
      await f.control()("queue-add", { text: "Second item" });
      const old = await f.prepare();
      const key = f.queue.scope(f.sessionId)!.key;
      const persisted = (store = f.queue) => store.stateStore.peek(key)!.work;
      const refusal = {
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        requestId: old.requestId,
        sessionId: f.sessionId,
        runtimeBootId: f.queue.bootId,
        reason: "schedule-permit-unavailable",
      };
      f.send.mockImplementationOnce(async (request, markDispatched) => {
        recordScheduledSendClaim(f, request, mode);
        markDispatched();
        expect(persisted()[0]).toMatchObject({
          requestId: old.requestId,
          status: "dispatched",
          dispatchedAt: expect.any(Number),
        });
        finishManagedCommand(f.directory, old.requestId, refusal);
        return refusal;
      });
      expect(await f.queue.schedule(old)).toMatchObject(refusal);
      const restarted = f.open("replacement-boot");
      const [current] = persisted(restarted);
      expect(current).toMatchObject({
        id: old.itemId,
        status: "pending",
        originRequestId,
        input: "Keep queue order",
      });
      expect(current?.requestId).not.toBe(old.requestId);
      expect(current).not.toHaveProperty("dispatchedAt");
      expect(persisted(restarted).map(({ input }) => input)).toEqual([
        "Keep queue order",
        "Second item",
      ]);
      const receipt = (requestId: string) =>
        readControlReceipt(f.directory, { requestId, deviceId: old.deviceId });
      expect(receipt(old.requestId)).toMatchObject({ status: "not-dispatched", ack: refusal });
      expect(receipt(current!.requestId)).toMatchObject({ found: false });
      await expect(f.queue.schedule(old)).rejects.toThrow("schedule-permit-unavailable");
      expect(f.requests).toEqual([]);

      expect(restarted.list(f.sessionId)).toMatchObject({ paused: true });
      await f.control(restarted)("queue-resume");
      const fresh = await f.prepare(restarted);
      expect(fresh.requestId).toBe(current?.requestId);
      expect(await restarted.schedule(fresh)).toMatchObject({ accepted: true });
      expect(f.requests).toMatchObject([{ requestId: fresh.requestId, text: "Keep queue order" }]);
      expect(receipt(old.requestId)).toMatchObject({ status: "not-dispatched", ack: refusal });
    },
  );

  it("rolls back attempt rotation when the queue transaction cannot commit", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "Keep the original attempt" });
    const old = await f.prepare();
    const key = f.queue.scope(f.sessionId)!.key;
    const refusal = {
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      requestId: old.requestId,
      sessionId: f.sessionId,
      runtimeBootId: old.runtimeBootId,
      reason: "schedule-permit-unavailable",
    };
    let dispatchedAt: number | undefined;
    f.send.mockImplementationOnce(async (request, markDispatched) => {
      recordScheduledSendClaim(f, request, "antigravity-acp-managed");
      markDispatched();
      dispatchedAt = f.queue.stateStore.peek(key)?.work[0]?.dispatchedAt;
      finishManagedCommand(f.directory, old.requestId, refusal);
      const database = openManagedLedger(f.directory);
      try {
        database.exec(`
          CREATE TRIGGER interrupt_queue_rotation BEFORE UPDATE OF record ON claude_host_states
          WHEN json_extract(old.record, '$.work[0].status') = 'dispatched'
            AND json_extract(new.record, '$.work[0].status') = 'pending'
          BEGIN SELECT RAISE(ABORT, 'fixture interrupted attempt rotation'); END;
        `);
      } finally {
        database.close();
      }
      return refusal;
    });
    await expect(f.queue.schedule(old)).rejects.toThrow("fixture interrupted attempt rotation");
    expect(dispatchedAt).toEqual(expect.any(Number));
    expect(f.open("replacement-boot").stateStore.peek(key)?.work[0]).toMatchObject({
      id: old.itemId,
      requestId: old.requestId,
      status: "dispatched",
      dispatchedAt,
    });
    expect(
      readControlReceipt(f.directory, { requestId: old.requestId, deviceId: old.deviceId }),
    ).toMatchObject({ status: "not-dispatched", ack: refusal });
    expect(f.send).toHaveBeenCalledOnce();
  });

  it("retains the dispatched identity when a serial queue acknowledgement is unknown", async () => {
    const f = await fixture("antigravity");
    await f.control()("queue-add", { text: "Do not retry without evidence" });
    const old = await f.prepare();
    f.send.mockImplementationOnce(async (request, markDispatched) => {
      recordScheduledSendClaim(f, request, "antigravity-acp-managed");
      markDispatched();
      dispatchManagedCommand(f.directory, request.requestId);
      return { accepted: false, controlOutcome: "unknown" };
    });
    expect(await f.queue.schedule(old)).toMatchObject({ controlOutcome: "unknown" });
    const key = f.queue.scope(f.sessionId)!.key;
    expect(f.open("replacement-boot").stateStore.peek(key)?.work[0]).toMatchObject({
      requestId: old.requestId,
      status: "unknown",
      dispatchedAt: expect.any(Number),
    });
    expect(await f.queue.scheduleList()).toMatchObject([{ paused: true, next: null }]);
  });

  it("signals an active candidate that could not be read", async () => {
    const f = await fixture();
    await f.control()("queue-add", { text: "Keep waiting" });
    f.live({ workspaceId: "temporarily-unavailable" });
    const skipped = vi.fn();
    expect(await f.queue.scheduleList(skipped)).toEqual([]);
    expect(skipped).toHaveBeenCalledOnce();
    f.live({ workspaceId: "workspace" });
    expect(await f.queue.scheduleList()).toMatchObject([{ next: { kind: "queue" } }]);
  });

  it("withdraws a prepared permit at Provider disable and keeps the same submission pending", async () => {
    const f = await fixture();
    const request = await f.control()("queue-add", { text: "Keep waiting" });
    expect(request).toMatchObject({ accepted: true });
    const permit = await f.prepare();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.send.mockImplementationOnce(async (_request, beforeDispatch) => {
      entered.resolve();
      await release.promise;
      beforeDispatch();
      throw new Error("retired permit reached native dispatch");
    });
    const dispatched = f.queue.schedule(permit);
    await entered.promise;
    try {
      const policy = new ProviderPolicy(f.directory, {});
      policy.change("devin", false, (db) =>
        parkProviderWork(db, "devin", () => ({
          agent: "devin",
          title: null,
          workspace_id: "workspace",
        })),
      );
      f.queue.withdrawProviderPermits("devin");
      policy.change("devin", true, () => {});
    } finally {
      release.resolve();
    }
    expect(await dispatched).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "schedule-permit-unavailable",
    });
    expect(f.queue.list(f.sessionId)).toMatchObject({
      paused: true,
      reason: "user-paused",
      data: [
        {
          id: permit.itemId,
          requestId: expect.not.stringMatching(permit.requestId),
          text: "Keep waiting",
          status: "pending",
        },
      ],
    });
    expect(f.requests).toEqual([]);
    await f.control()("queue-resume");
    expect(await f.queue.schedule(await f.prepare())).toMatchObject({ accepted: true });
    expect(f.requests).toHaveLength(1);
  });

  it("filters 100 settled queues before projecting any sessions", async () => {
    const f = await fixture();
    const store = new ClaudeHostStateStore(f.directory, "boot");
    const target = { agent: "devin", workspaceId: "workspace", nativeId: "native" } as const;
    const identity = createHash("sha256")
      .update(JSON.stringify(Object.values(target)))
      .digest("hex");
    for (let index = 0; index < 100; index++)
      store.update(`serial-session-queue:${index}:${identity}`, () => undefined);
    const resolve = vi.fn(() => target);
    const live = vi.fn(async () => ({}));
    const queues = new SerialSessionQueue(f.directory, "boot", resolve, live, f.send);
    expect(await queues.scheduleList()).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
    expect(live).not.toHaveBeenCalled();
  });

  it("maps a native start back to the original queue request after the send receipt", async () => {
    const f = await fixture();
    const requestId = randomUUID();
    await f.control()("queue-add", { text: "Queued task", requestId });
    const dispatch = await f.prepare();
    expect(dispatch.requestId).not.toBe(requestId);
    const started = vi.fn();
    expect(await f.queue.schedule(dispatch)).toMatchObject({ accepted: true });
    expect(started).not.toHaveBeenCalled();
    f.queue.observeTaskStart(f.sessionId, dispatch.requestId, started);
    expect(started).toHaveBeenCalledExactlyOnceWith(requestId, dispatch.itemId);
  });

  it.each([
    ["devin", "devin-print"],
    ["antigravity", "antigravity-acp-managed"],
  ] as const)(
    "keeps %s queue admissions and receipts scoped to the real session",
    async (agent, mode) => {
      const f = await fixture(agent);
      expect(sessionProviderDeclaration(agent)?.queue?.actions).toEqual([
        "list",
        "add",
        "update",
        "delete",
        "reorder",
        "pause",
        "resume",
      ]);
      const control = f.control();
      const requestId = randomUUID();
      const publicInputHash = "a".repeat(64);
      f.live({ status: "running", sendEnabled: false });
      const first = await control("queue-add", { text: "First", requestId, publicInputHash });
      f.live({ revision: 5 });
      expect(
        await control("queue-add", {
          text: "First",
          requestId,
          publicInputHash,
          expectedRevision: 4,
        }),
      ).toEqual(first);
      await expect(control("queue-add", { text: "Changed", requestId })).rejects.toThrow(
        "request-id-reused",
      );
      expect(f.changed).toHaveBeenCalledTimes(1);
      expect(readControlReceipt(f.directory, { requestId, deviceId: "device-a" })).toMatchObject({
        found: true,
        sessionId: f.sessionId,
        executionMode: mode,
        workspaceId: "workspace",
        operation: "queue-add",
        publicInputHash,
        ack: { publicInputHash },
      });
      expect(readControlReceipt(f.directory, { requestId, deviceId: "device-b" })).toMatchObject({
        found: false,
      });
      expect(new ClaudeHostStateStore(f.directory, "boot").peek(f.sessionId)).toBeNull();
      await control("queue-add", { text: "Second" });
      const firstId = f.queue.list(f.sessionId).data[0]!.id;
      await control("queue-update", {
        queuedSubmissionId: firstId,
        text: "Edited",
        deviceId: "device-b",
      });
      expect(await f.queue.scheduleList()).toMatchObject([{ agent, next: null }]);
      f.live({ status: "idle", sendEnabled: true });
      const dispatch = await f.prepare();
      expect(dispatch.deviceId).toBe("device-a");
      expect(await control("queue-delete", { queuedSubmissionId: firstId })).toMatchObject({
        controlOutcome: "not-dispatched",
        reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail,
      });
      expect(await f.queue.schedule(dispatch)).toMatchObject({ accepted: true });
      await expect(f.queue.schedule(dispatch)).rejects.toThrow("schedule-permit-unavailable");
      expect(f.requests).toEqual([
        expect.objectContaining({ text: "Edited", deviceId: "device-a" }),
      ]);
      expect(f.queue.list(f.sessionId).data).toMatchObject([{ text: "Second", status: "pending" }]);
      const restarted = f.open("replacement-boot");
      expect(restarted.list(f.sessionId)).toMatchObject({
        paused: true,
        reason: "restart-confirmation-required",
      });
      expect(await restarted.scheduleList()).toMatchObject([{ paused: true, next: null }]);
      await f.control(restarted)("queue-resume");
      const next = await f.prepare(restarted);
      expect(await restarted.schedule(next)).toMatchObject({ accepted: true });
      expect(f.requests[1]).toMatchObject({ text: "Second", deviceId: "device-a" });
      f.scope({ agent, workspaceId: "elsewhere", nativeId: "native" });
      expect(restarted.list(f.sessionId).data).toEqual([]);
      expect(await restarted.scheduleList()).toEqual([]);
    },
  );

  it.each(["devin", "antigravity"] as const)(
    "persists the %s order while retaining existing items, device ownership and receipts",
    async (agent) => {
      const f = await fixture(agent);
      const control = f.control();
      await control("queue-add", { text: "First" });
      await control("queue-add", { text: "Second", deviceId: "device-b" });
      const [first, second] = f.queue.list(f.sessionId).data;

      for (const ids of [[first!.id], [first!.id, first!.id], [first!.id, randomUUID()]]) {
        expect(await control("queue-reorder", { queuedSubmissionIds: ids })).toMatchObject({
          controlOutcome: "not-dispatched",
          reason: REMOTE_ERROR_CODES.staleQueueOrder,
        });
      }
      expect(f.queue.list(f.sessionId).data).toEqual([first, second]);
      const requestId = randomUUID();
      const reverse = { requestId, queuedSubmissionIds: [second!.id, first!.id] };
      const reordered = await control("queue-reorder", reverse);
      expect(reordered).toMatchObject({ accepted: true, completed: true });
      expect(f.queue.list(f.sessionId).data).toEqual([second, first]);
      expect(await control("queue-reorder", reverse)).toEqual(reordered);
      await expect(
        control("queue-reorder", { requestId, queuedSubmissionIds: [first!.id, second!.id] }),
      ).rejects.toThrow("request-id-reused");
      expect(f.changed).toHaveBeenCalledTimes(3);
      expect(readControlReceipt(f.directory, { requestId, deviceId: "device-a" })).toMatchObject({
        found: true,
        sessionId: f.sessionId,
        operation: "queue-reorder",
      });

      const restarted = f.open("replacement-boot");
      expect(restarted.list(f.sessionId)).toMatchObject({
        paused: true,
        reason: "restart-confirmation-required",
        data: [second, first],
      });
      expect(await restarted.scheduleList()).toMatchObject([{ next: null }]);
      await f.control(restarted)("queue-resume");
      const next = await f.prepare(restarted);
      expect(next).toMatchObject({ itemId: second!.id, deviceId: "device-b" });
      expect(await restarted.schedule(next)).toMatchObject({ accepted: true });
      await expect(restarted.schedule(next)).rejects.toThrow("schedule-permit-unavailable");
      expect(f.requests).toEqual([
        expect.objectContaining({ text: "Second", deviceId: "device-b" }),
      ]);
      expect(restarted.list(f.sessionId).data).toEqual([first]);
    },
  );

  describe("manual Devin quota retry", () => {
    async function limited() {
      const f = await fixture();
      const control = f.control();
      await control("queue-add", { text: "Head" });
      f.live({ executionMode: "devin-print", usageLimit: { manual: "reset-unknown" } });
      const add = async (text: string) => {
        expect(await control("queue-add", { text })).toMatchObject({ accepted: true });
        return f.queue.list(f.sessionId).data.at(-1)!.id;
      };
      const withdraw = async (queuedSubmissionId: string) => {
        expect(await control("queue-delete", { queuedSubmissionId })).toMatchObject({
          accepted: true,
        });
      };
      const next = async () => (await f.queue.scheduleList())[0]?.next;
      expect(await next()).toBeNull();
      return { ...f, add, withdraw, next };
    }

    it.each(["earlier", "later", "neither"])(
      "combines personal sends into one FIFO attempt after withdrawing %s",
      async (which) => {
        const f = await limited();
        const earlier = await f.add("Earlier");
        const later = await f.add("Later");
        if (which !== "neither") await f.withdraw(which === "earlier" ? earlier : later);
        expect(await f.next()).toMatchObject({ itemId: f.queue.list(f.sessionId).data[0]!.id });
        expect(await f.queue.schedule(await f.prepare())).toMatchObject({ accepted: true });
        expect(f.requests.map(({ text }) => text)).toEqual(["Head"]);
        expect(await f.next()).toBeNull();
        expect(f.queue.list(f.sessionId).data.map(({ id }) => id)).toEqual(
          which === "neither" ? [earlier, later] : [which === "earlier" ? later : earlier],
        );
      },
    );

    it("cancels a coalesced retry only when all its senders withdraw", async () => {
      const f = await limited();
      const first = await f.add("First");
      const second = await f.add("Second");
      await f.withdraw(second);
      expect(await f.next()).not.toBeNull();
      await f.withdraw(first);
      expect(await f.next()).toBeNull();
      expect(f.requests).toEqual([]);
    });

    it("returns only the matching unissued claim and rejects stale permits after a new claim", async () => {
      const f = await limited();
      const origin = await f.add("Withdraw");
      const first = await f.prepare();
      await f.withdraw(origin);
      for (const mismatch of [
        { permitId: randomUUID() },
        { itemId: randomUUID() },
        { requestId: randomUUID() },
        { deviceId: "device-b" },
        { expectedRevision: first.expectedRevision + 1 },
      ]) {
        expect(await f.queue.schedule({ ...first, ...mismatch })).toMatchObject({
          controlOutcome: "not-dispatched",
        });
        expect(f.queue.list(f.sessionId).data[0]?.status).toBe("claimed");
      }
      expect(await f.queue.schedule(first)).toMatchObject({
        controlOutcome: "not-dispatched",
        reason: "session-busy",
      });
      expect(f.queue.list(f.sessionId).data).toMatchObject([
        { id: first.itemId, requestId: first.requestId, status: "pending" },
      ]);
      expect(await f.next()).toBeNull();
      await f.add("Try again");
      const second = await f.prepare();
      expect(second.permitId).not.toBe(first.permitId);
      await expect(f.queue.schedule(first)).rejects.toThrow("schedule-permit-unavailable");
      expect(await f.queue.schedule(second)).toMatchObject({ accepted: true });
      expect(f.requests.map(({ text }) => text)).toEqual(["Head"]);
    });

    it("never releases a replacement claim on an expired permit's failed live check", async () => {
      const f = await limited();
      const trigger = await f.add("Trigger");
      const expired = await f.prepare();
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15_001);
      try {
        const current = await f.prepare();
        expect(current.permitId).not.toBe(expired.permitId);
        await f.withdraw(trigger);
        expect(await f.queue.schedule(expired)).toMatchObject({ reason: "session-busy" });
        expect(f.queue.list(f.sessionId).data[0]?.status).toBe("claimed");
        await f.add("New trigger");
        expect(await f.queue.schedule(current)).toMatchObject({ accepted: true });
        expect(f.requests.map(({ text }) => text)).toEqual(["Head"]);
      } finally {
        clock.mockRestore();
      }
    });

    it("keeps a preflight claim on duplicate dispatch and rechecks withdrawal before native input", async () => {
      const f = await limited();
      const origin = await f.add("Withdraw");
      const attempt = await f.prepare();
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      f.send.mockImplementationOnce(async (request, write) => {
        entered.resolve();
        await resume.promise;
        write();
        f.requests.push(request);
        return { accepted: true };
      });
      const dispatch = f.queue.schedule(attempt);
      await entered.promise;
      try {
        await f.withdraw(origin);
        expect(await f.queue.schedule(attempt)).toMatchObject({ reason: "session-busy" });
        expect(f.queue.list(f.sessionId).data[0]?.status).toBe("claimed");
      } finally {
        resume.resolve();
      }
      expect(await dispatch).toMatchObject({
        controlOutcome: "not-dispatched",
        reason: "session-busy",
      });
      expect(f.send).toHaveBeenCalledOnce();
      expect(f.requests).toEqual([]);
      expect(f.queue.list(f.sessionId).data[0]?.status).toBe("pending");
      expect(await f.next()).toBeNull();
    });

    it("does not let a stale preflight use or discard a new revision's retry", async () => {
      const f = await limited();
      await f.add("First");
      const attempt = await f.prepare();
      f.send.mockImplementationOnce(async (request, write) => {
        f.live({ revision: 5 });
        await f.add("Second");
        write();
        f.requests.push(request);
        return { accepted: true };
      });
      expect(await f.queue.schedule(attempt)).toMatchObject({
        controlOutcome: "not-dispatched",
        reason: "session-busy",
      });
      expect(f.requests).toEqual([]);
      expect(await f.next()).toMatchObject({ itemId: attempt.itemId });
      expect(await f.queue.schedule(await f.prepare())).toMatchObject({ accepted: true });
      expect(f.requests.map(({ text }) => text)).toEqual(["Head"]);
      expect(await f.next()).toBeNull();
    });

    it.each(["revision", "pause"])("discards all origins after a %s change", async (change) => {
      const f = await limited();
      await f.add("First");
      await f.add("Second");
      if (change === "revision") f.live({ revision: 5 });
      else {
        await f.control()("queue-pause");
        await f.control()("queue-resume");
      }
      expect(await f.next()).toBeNull();
      const id = await f.add("Third");
      await f.withdraw(id);
      expect(await f.next()).toBeNull();
    });
  });

  it("reorders only pending rows and leaves a claimed head's one-time permit intact", async () => {
    const f = await fixture();
    const control = f.control();
    for (const text of ["Claimed", "Second", "Third"]) await control("queue-add", { text });
    const [first, second, third] = f.queue.list(f.sessionId).data;
    const prepared = await f.prepare();

    expect(
      await control("queue-reorder", { queuedSubmissionIds: [third!.id, second!.id, first!.id] }),
    ).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: REMOTE_ERROR_CODES.staleQueueOrder,
    });
    await control("queue-reorder", { queuedSubmissionIds: [third!.id, second!.id] });
    expect(f.queue.list(f.sessionId).data.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: first!.id, status: "claimed" },
      { id: third!.id, status: "pending" },
      { id: second!.id, status: "pending" },
    ]);
    expect(await f.queue.scheduleList()).toMatchObject([{ next: null }]);
    expect(await f.queue.schedule(prepared)).toMatchObject({ accepted: true });
    await expect(f.queue.schedule(prepared)).rejects.toThrow("schedule-permit-unavailable");
    const next = await f.prepare();
    expect(next.itemId).toBe(third!.id);
    await f.queue.schedule(next);
    expect(f.requests.map(({ text }) => text)).toEqual(["Claimed", "Third"]);
  });

  it("replays queue refusals from SQLite after a restart makes the operations valid", async () => {
    const f = await fixture();
    const control = f.control();
    await control("queue-add", { text: "First" });
    await control("queue-add", { text: "Second" });
    const [first, second] = f.queue.list(f.sessionId).data;
    await f.prepare();
    const before = f.queue.list(f.sessionId);
    const store = new ClaudeHostStateStore(f.directory, "boot");
    const [stateKey] = store.keysWithPrefix("serial-session-queue:");
    const revision = store.peek(stateKey!)!.revision;
    const changes = f.changed.mock.calls.length;
    const refusals = [
      {
        operation: "queue-reorder",
        fields: { queuedSubmissionIds: [second!.id, first!.id] },
        changedFields: { queuedSubmissionIds: [first!.id, second!.id] },
        reason: REMOTE_ERROR_CODES.staleQueueOrder,
      },
      {
        operation: "queue-update",
        fields: { queuedSubmissionId: first!.id, text: "Edited" },
        changedFields: { text: "Different" },
        reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail,
      },
    ];
    const receipts = [];
    for (const { operation, fields, changedFields, reason } of refusals) {
      const request = { ...fields, requestId: randomUUID(), publicInputHash: "a".repeat(64) };
      const ack = await control(operation, request);
      expect(ack).toMatchObject({
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        reason,
        requestId: request.requestId,
        sessionId: f.sessionId,
        runtimeBootId: "boot",
      });
      receipts.push({ operation, request, changedFields, ack });
    }
    expect(f.queue.list(f.sessionId)).toEqual(before);
    expect(store.peek(stateKey!)?.revision).toBe(revision);
    expect(f.changed).toHaveBeenCalledTimes(changes);

    // End the held permit cleanly so this receipt-replay test does not model a crash in preflight.
    const permitDeadline = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15_001);
    try {
      await f.queue.scheduleList();
    } finally {
      permitDeadline.mockRestore();
    }
    const afterRelease = f.changed.mock.calls.length;
    const restarted = f.open("replacement-boot");
    const after = restarted.list(f.sessionId);
    const restartedRevision = store.peek(stateKey!)!.revision;
    expect(f.changed).toHaveBeenCalledTimes(afterRelease + 1);
    expect(after.data).toMatchObject([
      { id: first!.id, status: "pending", text: "First" },
      { id: second!.id, status: "pending", text: "Second" },
    ]);
    const replay = f.control(restarted);
    for (const { operation, request, changedFields, ack } of receipts) {
      const { requestId, publicInputHash } = request;
      expect(readControlReceipt(f.directory, { requestId, deviceId: "device-a" })).toMatchObject({
        found: true,
        status: "not-dispatched",
        sessionId: f.sessionId,
        operation,
        publicInputHash,
        ack,
      });
      expect(readControlReceipt(f.directory, { requestId, deviceId: "device-b" })).toMatchObject({
        found: false,
      });
      expect(await replay(operation, request)).toEqual(ack);
      await expect(replay(operation, { ...request, ...changedFields })).rejects.toThrow(
        "request-id-reused",
      );
    }
    expect(restarted.list(f.sessionId)).toEqual(after);
    expect(store.peek(stateKey!)?.revision).toBe(restartedRevision);
    expect(f.changed).toHaveBeenCalledTimes(afterRelease + 1);

    for (const { operation, fields } of refusals)
      expect(await replay(operation, fields)).toMatchObject({ accepted: true });
    expect(restarted.list(f.sessionId).data).toMatchObject([
      { id: second!.id, text: "Second" },
      { id: first!.id, text: "Edited" },
    ]);
    expect(f.requests).toEqual([]);
  });

  it("revokes a permit during native preflight before any side effect can run", async () => {
    const f = await fixture();
    const control = f.control();
    await control("queue-add", { text: "Waiting" });
    const prepared = await f.prepare();
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    f.send.mockImplementationOnce(async (_request, beforeNativeDispatch) => {
      enter();
      await blocked;
      beforeNativeDispatch();
      throw new Error("unexpected provider dispatch");
    });
    const result = f.queue.schedule(prepared);
    await entered;
    f.queue.invalidate("device-a");
    unblock();
    expect(await result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
    expect(f.requests).toEqual([]);
    expect(f.queue.list(f.sessionId)).toMatchObject({
      paused: true,
      reason: "authorization-changed",
      data: [{ status: "pending" }],
    });
    await control("queue-resume", { deviceId: "device-b" });
    const fresh = await f.prepare();
    expect(fresh.requestId).not.toBe(prepared.requestId);
    expect(fresh.deviceId).toBe("device-a");
    expect(await f.queue.schedule(fresh)).toMatchObject({ accepted: true });
  });

  it("keeps known refusals pending with a new send receipt and replays an old pause safely", async () => {
    const f = await fixture();
    const control = f.control();
    await control("queue-add", { text: "Retry only on explicit resume" });
    const pauseRequest = randomUUID();
    const paused = await control("queue-pause", { requestId: pauseRequest });
    await control("queue-resume");
    const initial = await f.prepare();
    expect(await control("queue-pause", { requestId: pauseRequest })).toEqual(paused);
    refuseRegisteredFixture(f, "unsupported-model");
    expect(await f.queue.schedule(initial)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(f.queue.list(f.sessionId)).toMatchObject({
      paused: true,
      reason: "unsupported-model",
      data: [{ status: "pending" }],
    });
    await control("queue-resume");
    const retry = await f.prepare();
    expect(retry.requestId).not.toBe(initial.requestId);
    expect(await f.queue.schedule(retry)).toMatchObject({ accepted: true });
    expect(f.requests).toHaveLength(1);
  });

  it("leaves a transient refusal pending for the next host attempt", async () => {
    const f = await fixture();
    await f.control()("queue-add", { text: "Try again when idle" });
    const initial = await f.prepare();
    refuseRegisteredFixture(f, "session-busy");
    await expect(f.queue.schedule(initial)).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
    });
    expect(f.queue.list(f.sessionId)).toMatchObject({
      paused: false,
      data: [{ status: "pending" }],
    });
    const retry = await f.prepare();
    expect(retry.requestId).not.toBe(initial.requestId);
    await expect(f.queue.schedule(retry)).resolves.toMatchObject({ accepted: true });
    expect(f.requests).toHaveLength(1);
  });

  it.each(["edit", "settings"] as const)(
    "keeps an older DSH dispatch refusal paused after %s until explicitly resumed",
    async (change) => {
      const f = await fixture("deepseek-harness");
      await f.control()("queue-add", { text: "First message" });
      await f.control()("queue-add", { text: "Second message" });
      // Older versions persist only the generic reason, without the original refusal evidence.
      f.queue.stateStore.pause(f.queue.scope(f.sessionId)!.key, "scheduled-dispatch-refused");
      const restarted = f.open("next-boot");
      const control = f.control(restarted);
      const [first, second] = restarted.list(f.sessionId).data;
      const scheduler = new ClaudeHostScheduler(async (operation) =>
        operation.operation === "schedule-list"
          ? { sessions: await restarted.scheduleList() }
          : restarted.schedule(operation),
      );
      const unregister = scheduler.register({
        owns: () => true,
        authorize: async () => ({ restrictNativePolicy: true }),
        reserve: () => true,
        release: () => undefined,
        settled: async () => undefined,
      });
      try {
        if (change === "edit") {
          await expect(
            control("queue-update", { queuedSubmissionId: first!.id, text: "Edited" }),
          ).resolves.toMatchObject({ accepted: true });
        } else {
          await restarted.observeSettings(f.sessionId, Promise.resolve({ accepted: true }));
        }
        expect.soft(restarted.list(f.sessionId)).toMatchObject({
          paused: true,
          requiresResume: true,
          reason: "scheduled-dispatch-refused",
          data: [
            { id: first!.id, status: "pending" },
            { id: second!.id, status: "pending" },
          ],
        });
        expect.soft((await restarted.scheduleList())[0]?.next).toBeNull();
        await scheduler.tick();
        expect(f.requests).toEqual([]);

        await expect(control("queue-resume")).resolves.toMatchObject({ accepted: true });
        await scheduler.tick();
        expect(f.requests.map(({ text }) => text)).toEqual([
          change === "edit" ? "Edited" : "First message",
        ]);
        expect(restarted.list(f.sessionId).data).toMatchObject([
          { id: second!.id, text: "Second message", status: "pending" },
        ]);
      } finally {
        unregister();
      }
    },
  );

  it.each(["edit", "settings"])(
    "keeps a refused item across restart after %s until explicitly resumed",
    async (change) => {
      const f = await fixture();
      await f.control()("queue-add", { text: "Unsupported settings" });
      const initial = await f.prepare();
      refuseRegisteredFixture(f, "unsupported-effort");
      await f.queue.schedule(initial);
      const restarted = f.open("new-boot");
      const [first] = restarted.list(f.sessionId).data;
      expect(restarted.list(f.sessionId)).toMatchObject({
        paused: true,
        reason: "unsupported-effort",
      });
      expect((await restarted.scheduleList())[0]?.next).toBeNull();
      if (change === "edit")
        await f.control(restarted)("queue-update", {
          queuedSubmissionId: first!.id,
          text: "Changed",
        });
      else {
        await restarted.observeSettings(f.sessionId, Promise.resolve({ accepted: false }));
        expect(restarted.list(f.sessionId).paused).toBe(true);
        await restarted.observeSettings(f.sessionId, Promise.resolve({ accepted: true }));
      }
      expect(restarted.list(f.sessionId)).toMatchObject({
        paused: true,
        reason: "unsupported-effort",
      });
      expect((await restarted.scheduleList())[0]?.next).toBeNull();
      expect(f.requests).toEqual([]);
      expect(await f.control(restarted)("queue-resume")).toMatchObject({ accepted: true });
      expect(await restarted.schedule(await f.prepare(restarted))).toMatchObject({
        accepted: true,
      });
      expect(f.requests.map(({ text }) => text)).toEqual([
        change === "edit" ? "Changed" : "Unsupported settings",
      ]);
    },
  );

  it.each(["lost response after dispatch", "unknown earlier receipt"])(
    "retains %s across restart and only deletes the item explicitly",
    async (failure) => {
      const f = await fixture();
      const control = f.control();
      await control("queue-add", { text: "Potentially sent" });
      await control("queue-add", { text: "Next" });
      const prepared = await f.prepare();
      f.send.mockImplementationOnce(async (request, beforeNativeDispatch) => {
        if (failure === "unknown earlier receipt")
          return { accepted: false, controlOutcome: "unknown" };
        recordScheduledSendClaim(f, request, "devin-print");
        beforeNativeDispatch();
        dispatchManagedCommand(f.directory, request.requestId);
        throw new Error("synthetic lost response");
      });
      expect(await f.queue.schedule(prepared)).toMatchObject({
        accepted: false,
        controlOutcome: "unknown",
      });
      const restarted = f.open("new-boot");
      const resume = f.control(restarted);
      expect(restarted.list(f.sessionId)).toMatchObject({
        paused: true,
        data: [
          {
            status: "unknown",
            actions: { update: { available: false }, delete: { available: true } },
          },
          { status: "pending" },
        ],
      });
      await expect(resume("queue-resume")).rejects.toThrow("control-outcome-unconfirmed");
      const unknown = restarted.list(f.sessionId).data[0]!;
      expect(
        await resume("queue-update", { queuedSubmissionId: unknown.id, text: "Changed" }),
      ).toMatchObject({
        controlOutcome: "not-dispatched",
        reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail,
      });
      await resume("queue-delete", { queuedSubmissionId: unknown.id });
      await resume("queue-resume");
      expect(await restarted.schedule(await f.prepare(restarted))).toMatchObject({
        accepted: true,
      });
      expect(f.requests).toEqual([expect.objectContaining({ text: "Next" })]);
    },
  );

  it("persists a full-queue refusal without changing queue state or revealing it to other devices", async () => {
    const f = await fixture();
    const control = f.control();
    for (let i = 0; i < 100; i++) await control("queue-add", { text: `Existing ${i}` });
    const before = f.queue.list(f.sessionId);
    const requestId = randomUUID();
    const fields = { text: "Overflow", requestId, publicInputHash: "a".repeat(64) };
    const refused = await control("queue-add", fields);
    expect(refused).toMatchObject({
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: REMOTE_ERROR_CODES.queueLimit,
      requestId,
      sessionId: f.sessionId,
      runtimeBootId: "boot",
    });
    expect(f.queue.list(f.sessionId)).toEqual(before);
    expect(f.changed).toHaveBeenCalledTimes(100);
    expect(readControlReceipt(f.directory, { requestId, deviceId: "device-a" })).toMatchObject({
      found: true,
      status: "not-dispatched",
      operation: "queue-add",
      publicInputHash: fields.publicInputHash,
      ack: refused,
    });
    expect(readControlReceipt(f.directory, { requestId, deviceId: "device-b" })).toMatchObject({
      found: false,
    });
    await control("queue-delete", { queuedSubmissionId: before.data[0]!.id });
    expect(await control("queue-add", fields)).toEqual(refused);
    expect(f.queue.list(f.sessionId).data).toHaveLength(99);
    expect((await control("queue-add", { text: "Fresh request" })).accepted).toBe(true);
  });

  it.each(["delegation", "report"] as const)(
    "keeps the previous stale-revision refusal for a Codex %s",
    async (kind) => {
      const f = await fixture("codex", unknownCodexAttempt);
      const requestId = randomUUID();
      const lead = registerWorker(f, "codex");
      lead.register(requestId);
      const control = f.control();
      const origin = kind === "delegation" ? true : { beforeDispatch() {} };
      f.live({ revision: 5 });
      await expect(
        control("queue-add", { text: "Stale", requestId, expectedRevision: 4 }, origin),
      ).rejects.toThrow("stale-or-disabled-control");
      expect(f.queue.list(f.sessionId).data).toEqual([]);
      expect(f.send).not.toHaveBeenCalled();
    },
  );

  it("records a refused Codex append when live revision advances after admission", async () => {
    const f = await fixture("codex", unknownCodexAttempt);
    const control = f.control();
    expect(await control("queue-add", { text: "First" })).toMatchObject({ accepted: true });
    f.live({ revision: 5 });
    const fields = { text: "Stale", requestId: randomUUID(), expectedRevision: 4 };
    const refused = await control("queue-add", fields);
    expect(refused).toMatchObject({
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: REMOTE_ERROR_CODES.staleState,
      requestId: fields.requestId,
      sessionId: f.sessionId,
      runtimeBootId: f.queue.bootId,
    });
    expect(
      readControlReceipt(f.directory, { requestId: fields.requestId, deviceId: "device-a" }),
    ).toMatchObject({ found: true, status: "not-dispatched", ack: refused });
    expect(await control("queue-add", fields)).toEqual(refused);
    expect(f.queue.list(f.sessionId).data.map(({ text }) => text)).toEqual(["First"]);
    expect(f.send).not.toHaveBeenCalled();
  });
});

it.each(["accepted", "denied", "unknown", "queued", "result-denied", "plain"] as const)(
  "R6legacy %s",
  async (kind) => {
    const f = await fixture("antigravity");
    const pending = ["First pending", "Second pending", "Confirmed refusal"];
    const inputs = [
      "Already accepted",
      "Outcome unknown",
      ...pending,
      "Dispatched without receipt",
      "Unknown without receipt",
    ];
    for (const text of inputs) persistHistoricalQueue(f, text);
    const store = new ClaudeHostStateStore(f.directory, f.queue.bootId);
    const [key] = store.keysWithPrefix("serial-session-queue:");
    const work = store.peek(key!)!.work;
    seedSerialQueueFixture(store, key!, (state) => {
      state.work[0]!.status = "dispatched";
      state.work[1]!.status = "unknown";
      state.work[3]!.status = "pending";
      state.work[4]!.status = "dispatched";
      state.work[5]!.status = "dispatched";
      state.work[6]!.status = "unknown";
    });
    for (const [index, result] of [
      [0, { accepted: true }],
      [1, { accepted: false, controlOutcome: "unknown" }],
      [4, { accepted: false, controlOutcome: "not-dispatched" }],
    ] as const) {
      const { requestId, deviceId } = work[index]!;
      persistScheduledClaimFixture(
        f.directory,
        requestId,
        f.sessionId,
        "0.37.4-fixture",
        deviceId,
        {
          operation: "send",
          executionMode: "antigravity-acp-managed",
          workspaceId: "workspace",
          ...(index === 4 && kind === "denied" ? { controlOutcome: "not-dispatched" } : {}),
          ...(index === 4 && kind === "unknown" ? { controlOutcome: "unknown" } : {}),
          ...(index === 4 && kind === "queued"
            ? { queuedSubmission: { id: work[4].id, requestId: work[4].requestId } }
            : {}),
        },
      );
      dispatchManagedCommand(f.directory, requestId);
      finishManagedCommand(
        f.directory,
        requestId,
        index === 4 && kind !== "plain"
          ? kind === "result-denied"
            ? { accepted: true, controlOutcome: "not-dispatched" }
            : { accepted: true }
          : result,
      );
      if (index === 4 && ["denied", "unknown", "queued"].includes(kind)) {
        const db = openManagedLedger(f.directory, true)!;
        try {
          const sub =
            kind === "queued"
              ? { queuedSubmission: { id: work[4].id, requestId: work[4].requestId } }
              : { controlOutcome: kind === "denied" ? "not-dispatched" : "unknown" };
          const actual = db
            .prepare("SELECT result,evidence FROM managed_commands WHERE request_id=?")
            .get(requestId);
          expect(JSON.parse(String(actual.evidence))).toMatchObject(sub);
          expect(JSON.parse(String(actual.result))).toMatchObject({ accepted: true });
        } finally {
          db.close();
        }
      }
    }
    for (const { requestId, deviceId } of work.slice(5))
      expect(readControlReceipt(f.directory, { requestId, deviceId })).toMatchObject({
        found: false,
      });
    const resetsAt = Date.now() - 1;
    saveManagedUsageLimit(f.directory, f.sessionId, {
      agent: "antigravity",
      resetsAt,
      continueAt: resetsAt,
      autoContinues: 1,
      deviceId: "device-a",
    });
    const isolate = () =>
      initializeProviderWork(
        f.directory,
        {
          sessions: {
            get: (id) =>
              id === f.sessionId
                ? { agent: "antigravity", title: null, workspace_id: "workspace" }
                : null,
          },
          close: vi.fn(),
        },
        process.platform === "darwin" ? {} : { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" },
      );
    const raw = () => {
      const db = openManagedLedger(f.directory, true)!;
      try {
        return db
          .prepare(
            "SELECT phase,claim_version,result,evidence FROM managed_commands WHERE request_id=?",
          )
          .get(work[4].requestId);
      } finally {
        db.close();
      }
    };
    const originalRow = raw();
    const init = structuredClone(store.peek(key!)!);
    const initialReceipt = readControlReceipt(f.directory, {
      requestId: work[4].requestId,
      deviceId: "device-a",
    });
    isolate();
    const parked = store.peek(key!)!;
    isolate();
    expect(store.peek(key!)).toEqual(parked);
    expect(parked).toMatchObject({ paused: true, reason: "user-paused" });
    expect(parked.work.map(({ id }) => id)).toEqual(work.map(({ id }) => id));
    expect(parked.work.slice(0, 4).map(({ requestId }) => requestId)).toEqual(
      work.slice(0, 4).map(({ requestId }) => requestId),
    );
    const orig = work[4].requestId;
    const q = parked.work[4];
    const before = readControlReceipt(f.directory, { requestId: orig, deviceId: "device-a" });
    const opened = f.open("upgraded");
    const shown = opened.list(f.sessionId).data.some((t) => t.id === q.id);
    expect(shown).toBe(false);
    expect((await opened.scheduleList())[0]?.paused).toBe(true);
    expect(f.send).not.toHaveBeenCalled();
    await f.control(opened)("queue-resume");
    for (let t = 0; t < 3; t++) {
      const row = (await opened.scheduleList())[0];
      if (!row?.next) break;
      const request = await f.prepare(opened);
      await opened.schedule(request);
    }
    const end = store.peek(key!)!;
    const status = (s: typeof end) => {
      const i = s.work.find((v) => v.id === work[4].id);
      return {
        present: !!i,
        body: i?.input === inputs[4],
        blank: i?.input === "",
        settled: s.settledRequests?.includes(work[4].originRequestId),
        pending: i?.outcomeUnconfirmed === true,
      };
    };
    expect(raw()).toEqual(originalRow);
    expect(initialReceipt).toEqual(before);
    if (kind !== "accepted") {
      expect.soft(q.status).toEqual("cancelled");
      expect.soft(q.outcomeUnconfirmed).toBe(true);
      expect.soft(status(end)).toMatchObject({ body: true, settled: false, pending: true });
    }
    expect.soft(q.input).toEqual(kind === "accepted" ? "" : init.work[4].input);
    expect
      .soft(!!parked.settledRequests?.includes(work[4].originRequestId))
      .toEqual(kind === "accepted");
    expect.soft(q.requestId).toBe(orig);
    expect.soft(f.requests.map((x) => x.text)).toEqual(pending.slice(0, 2));
  },
);

it.each([
  "accepted",
  "plain",
  "same",
  "other",
  "wrong-evidence-id",
  "bad-completion",
  "wrong-session",
  "denied",
  "bad-revision",
  "different-receipt",
] as const)("Decision Legacy %s", async (kind) => {
  const f = await fixture("antigravity");
  const pending = ["First pending", "Second pending", "Confirmed refusal"];
  const inputs = [
    "Already accepted",
    "Outcome unknown",
    ...pending,
    "Dispatched without receipt",
    "Unknown without receipt",
  ];
  for (const text of inputs) persistHistoricalQueue(f, text);
  const store = new ClaudeHostStateStore(f.directory, f.queue.bootId);
  const [key] = store.keysWithPrefix("serial-session-queue:");
  const work = store.peek(key!)!.work;
  seedSerialQueueFixture(store, key!, (state) => {
    state.work[0]!.status = "dispatched";
    state.work[1]!.status = "unknown";
    state.work[3]!.status = "pending";
    state.work[4]!.status = "dispatched";
    state.work[5]!.status = "dispatched";
    state.work[6]!.status = "unknown";
  });
  for (const [index, result] of [
    [0, { accepted: true }],
    [1, { accepted: false, controlOutcome: "unknown" }],
    [4, { accepted: false, controlOutcome: "not-dispatched" }],
  ] as const) {
    const { requestId, deviceId } = work[index]!;
    const detailed = index === 4 && ["same", "other", "different-receipt"].includes(kind);
    const envelope = {
      requestId,
      deviceId,
      sessionId: f.sessionId,
      expectedRevision: 4,
      runtimeBootId: f.queue.bootId,
    };
    const input = kind === "other" ? "Other payload" : work[index].input;
    const fingerprint = detailed
      ? controlReceiptFingerprint(stableJson(queuedSendRequest(envelope, input)))
      : "0.37.4-fixture";
    if (detailed)
      expect(
        fingerprint ===
          controlReceiptFingerprint(stableJson(queuedSendRequest(envelope, work[index].input))),
      ).toBe(kind !== "other");
    persistScheduledClaimFixture(f.directory, requestId, f.sessionId, fingerprint, deviceId, {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      workspaceId: "workspace",
      ...(detailed ? { expectedRevision: 4, runtimeBootId: f.queue.bootId } : {}),
      ...(index === 4 && kind === "wrong-evidence-id" ? { requestId: work[0].requestId } : {}),
      ...(index === 4 && kind === "wrong-session" ? { sessionId: "other-session" } : {}),
      ...(index === 4 && kind === "bad-revision" ? { expectedRevision: -1 } : {}),
      ...(index === 4 && kind === "bad-completion" ? { completionObserved: "invalid" } : {}),
      ...(index === 4 && kind === "denied" ? { controlOutcome: "not-dispatched" } : {}),
      ...(index === 4 && kind === "unknown" ? { controlOutcome: "unknown" } : {}),
      ...(index === 4 && kind === "queued"
        ? { queuedSubmission: { id: work[4].id, requestId: work[4].requestId } }
        : {}),
    });
    dispatchManagedCommand(f.directory, requestId);
    finishManagedCommand(
      f.directory,
      requestId,
      detailed
        ? {
            ...envelope,
            requestId: kind === "different-receipt" ? work[0].requestId : requestId,
            accepted: true,
            completed: true,
            controlOutcome: "accepted",
          }
        : index === 4 && kind !== "plain"
          ? kind === "result-denied"
            ? { accepted: true, controlOutcome: "not-dispatched" }
            : { accepted: true }
          : result,
    );
    if (index === 4 && ["denied", "unknown", "queued"].includes(kind)) {
      const db = openManagedLedger(f.directory, true)!;
      try {
        const sub =
          kind === "queued"
            ? { queuedSubmission: { id: work[4].id, requestId: work[4].requestId } }
            : { controlOutcome: kind === "denied" ? "not-dispatched" : "unknown" };
        const actual = db
          .prepare("SELECT result,evidence FROM managed_commands WHERE request_id=?")
          .get(requestId);
        expect(JSON.parse(String(actual.evidence))).toMatchObject(sub);
        expect(JSON.parse(String(actual.result))).toMatchObject({ accepted: true });
      } finally {
        db.close();
      }
    }
  }
  for (const { requestId, deviceId } of work.slice(5))
    expect(readControlReceipt(f.directory, { requestId, deviceId })).toMatchObject({
      found: false,
    });
  const resetsAt = Date.now() - 1;
  saveManagedUsageLimit(f.directory, f.sessionId, {
    agent: "antigravity",
    resetsAt,
    continueAt: resetsAt,
    autoContinues: 1,
    deviceId: "device-a",
  });
  const isolate = () =>
    initializeProviderWork(
      f.directory,
      {
        sessions: {
          get: (id) =>
            id === f.sessionId
              ? { agent: "antigravity", title: null, workspace_id: "workspace" }
              : null,
        },
        close: vi.fn(),
      },
      process.platform === "darwin" ? {} : { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" },
    );
  const raw = () => {
    const db = openManagedLedger(f.directory, true)!;
    try {
      return db
        .prepare(
          "SELECT phase,claim_version,result,evidence FROM managed_commands WHERE request_id=?",
        )
        .get(work[4].requestId);
    } finally {
      db.close();
    }
  };
  const originalRow = raw();
  const init = structuredClone(store.peek(key!)!);
  const initialReceipt = readControlReceipt(f.directory, {
    requestId: work[4].requestId,
    deviceId: "device-a",
  });
  isolate();
  const parked = store.peek(key!)!;
  isolate();
  expect(store.peek(key!)).toEqual(parked);
  expect(parked).toMatchObject({ paused: true, reason: "user-paused" });
  expect(parked.work.map(({ id }) => id)).toEqual(work.map(({ id }) => id));
  expect(parked.work.slice(0, 4).map(({ requestId }) => requestId)).toEqual(
    work.slice(0, 4).map(({ requestId }) => requestId),
  );
  const orig = work[4].requestId;
  const q = parked.work[4];
  const before = readControlReceipt(f.directory, { requestId: orig, deviceId: "device-a" });
  const opened = f.open("upgraded");
  const shown = opened.list(f.sessionId).data.some((t) => t.id === q.id);
  expect(shown).toBe(false);
  expect((await opened.scheduleList())[0]?.paused).toBe(true);
  expect(f.send).not.toHaveBeenCalled();
  await f.control(opened)("queue-resume");
  for (let t = 0; t < 3; t++) {
    const row = (await opened.scheduleList())[0];
    if (!row?.next) break;
    const request = await f.prepare(opened);
    await opened.schedule(request);
  }
  const end = store.peek(key!)!;
  const status = (s: typeof end) => {
    const i = s.work.find((v) => v.id === work[4].id);
    return {
      present: !!i,
      body: i?.input === inputs[4],
      blank: i?.input === "",
      settled: s.settledRequests?.includes(work[4].originRequestId),
      pending: i?.outcomeUnconfirmed === true,
    };
  };
  expect(raw()).toEqual(originalRow);
  expect(initialReceipt).toEqual(before);
  if (!["accepted", "same"].includes(kind)) {
    expect.soft(q.status).toEqual("cancelled");
    expect.soft(q.outcomeUnconfirmed).toBe(true);
    expect.soft(status(end)).toMatchObject({ body: true, settled: false, pending: true });
  }
  expect.soft(q.input).toEqual(["same", "accepted"].includes(kind) ? "" : init.work[4].input);
  expect
    .soft(!!parked.settledRequests?.includes(work[4].originRequestId))
    .toEqual(["same", "accepted"].includes(kind));
  expect.soft(q.requestId).toBe(orig);
  expect.soft(f.requests.map((x) => x.text)).toEqual(pending.slice(0, 2));
});

it.each(["full", "missing", "unknown", "new"])("Decision Historical %s", async (mode) => {
  const f = await fixture("antigravity"),
    control = f.control();
  const origin = randomUUID();
  const r = await control("queue-add", { requestId: origin, text: "Retired" });
  const item = r.queuedSubmission;
  expect((await control("queue-delete", { queuedSubmissionId: item.id })).accepted).toBe(true);
  const db = openManagedLedger(f.directory, true)!;
  onTestFinished(() => db.close());
  const read = () =>
    db.prepare("SELECT evidence, result FROM managed_commands WHERE request_id=?").get(origin)!;
  const evidence = JSON.parse(read().evidence);
  expect(evidence.executionMode).toBe("antigravity-acp-managed");
  if (mode === "missing") delete evidence.executionMode;
  if (mode === "unknown") evidence.executionMode = "other";
  expect(
    db
      .prepare("UPDATE managed_commands SET evidence=? WHERE request_id=?")
      .run(JSON.stringify(evidence), origin).changes,
  ).toBe(1);
  expect(JSON.parse(read().result).queuedSubmission.requestId).toEqual(item.requestId);
  const id = mode === "new" ? randomUUID() : item.requestId;
  const exists = () =>
    !!db.prepare("SELECT phase FROM managed_commands WHERE request_id=?").get(id);
  expect(exists()).toBe(false);
  const ack = await control("queue-pause", { requestId: id });
  const out = { ok: ack.accepted, found: exists(), paused: f.queue.list(f.sessionId).paused };
  expect(out).toEqual({ ok: mode === "new", found: mode === "new", paused: mode === "new" });
});
it.each(
  (
    [
      ["deepseek-harness", "dsh-follower"],
      ["antigravity", "antigravity-acp-managed"],
    ] as const
  ).flatMap(([agent, mode]) => ["same", "old", "missing"].map((epoch) => ({ agent, mode, epoch }))),
)("Decision G $agent $epoch", async ({ agent, mode, epoch }) => {
  const f = await fixture(agent);
  await f.control()("queue-add", { text: "Keep" });
  const old = await f.prepare();
  let recorded = false,
    marked = false,
    cause = "";
  f.send.mockImplementationOnce(async (request, markDispatched) => {
    const fp = controlReceiptFingerprint(
      mode === "dsh-follower"
        ? stableDshWireValue({ ...request, runtimeBootId: undefined })
        : stableJson(request),
    );
    const evidence = {
      operation: "send",
      workspaceId: "workspace",
      executionMode: mode,
      expectedRevision: request.expectedRevision,
      ...(epoch === "missing"
        ? {}
        : { runtimeBootId: epoch === "old" ? "prior" : request.runtimeBootId }),
    };
    try {
      claimManagedCommand(f.directory, old.requestId, f.sessionId, fp, old.deviceId, evidence);
      recorded = true;
      markDispatched();
      marked = true;
    } catch (error) {
      cause = error.message;
      throw error;
    }
    const result = {
      accepted: true,
      completed: true,
      controlOutcome: "accepted",
      requestId: old.requestId,
      sessionId: f.sessionId,
      runtimeBootId: f.queue.bootId,
    };
    finishManagedCommand(f.directory, old.requestId, result);
    return result;
  });
  const ack = await f.queue.schedule(old);
  const db = openManagedLedger(f.directory, true)!;
  onTestFinished(() => db.close());
  const row = db
    .prepare("SELECT phase FROM managed_commands WHERE request_id=?")
    .get(old.requestId);
  expect.soft(recorded).toBe(epoch === "same");
  expect.soft(marked).toBe(epoch === "same");
  expect.soft(row?.phase).toBe(epoch === "same" ? "resolved" : undefined);
  expect.soft(ack.accepted).toBe(epoch === "same");
  if (epoch !== "same") {
    expect(cause).toBe("request-id-reused-with-different-input");
    const state = f.queue.stateStore.peek(f.queue.scope(f.sessionId)!.key)!;
    expect(state.work[0]).toMatchObject({
      id: old.itemId,
      requestId: old.requestId,
      input: "Keep",
    });
  }
});

// Check the persisted effects of the action, not a second call to the evidence reducer.
describe("queue action transitions at the stored item", () => {
  it.each(["unchanged", "peer-conflict", "lost-admission"] as const)(
    "checks candidate, take-table, resume, and receipt replay on a %s snapshot",
    async (snapshot) => {
      const f = await fixture("antigravity");
      const first = { requestId: randomUUID(), text: "First" };
      const second = await f.control()("queue-add", first);
      const item = second.queuedSubmission;
      const { key } = f.queue.scope(f.sessionId)!;
      const state = () => f.queue.stateStore.peek(key)!;
      const db = openManagedLedger(f.directory, true)!;
      onTestFinished(() => db.close());
      const command = (requestId: string) =>
        db
          .prepare(
            "SELECT session_id,phase,result,evidence FROM managed_commands WHERE request_id=?",
          )
          .get(requestId);
      const admission = command(first.requestId);
      const initial = structuredClone(state().work[0]);
      const pause = async () => f.control()("queue-pause");
      const resume = async () => f.control()("queue-resume");
      await pause();
      expect(await f.queue.scheduleList()).toMatchObject([{ paused: true, next: null }]);

      if (snapshot === "peer-conflict") {
        persistScheduledClaimFixture(
          f.directory,
          "peer-admission",
          "other-session",
          "peer",
          "other-device",
          {
            operation: "queue-add",
            executionMode: "antigravity-acp-managed",
            workspaceId: "other-workspace",
          },
        );
        finishManagedCommand(f.directory, "peer-admission", {
          accepted: true,
          queuedSubmission: { id: randomUUID(), requestId: item.requestId },
        });
      } else if (snapshot === "lost-admission") {
        db.prepare("UPDATE managed_commands SET claim_version=2 WHERE request_id=?").run(
          first.requestId,
        );
      }
      const storedAdmission = command(first.requestId);
      const stable = structuredClone(state());
      expect((await f.control()("queue-add", first)).queuedSubmission).toEqual(item);
      expect(state()).toEqual(stable);
      expect(command(first.requestId)).toEqual(storedAdmission);
      expect(command(item.requestId)).toBeUndefined();

      const healthy = snapshot === "unchanged";
      expect(await resume()).toMatchObject({ accepted: healthy });
      expect(await f.queue.scheduleList()).toMatchObject([
        { paused: !healthy, next: healthy ? { itemId: item.id, requestId: item.requestId } : null },
      ]);
      if (!healthy) {
        expect(state().work[0]).toEqual(initial);
        expect(state().settledRequests).toEqual(stable.settledRequests);
        expect(
          (await f.control()("queue-update", { queuedSubmissionId: item.id, text: "Different" }))
            .accepted,
        ).toBe(false);
        expect((await f.control()("queue-delete", { queuedSubmissionId: item.id })).accepted).toBe(
          false,
        );
        expect(state().work[0]).toEqual(initial);
        expect(command(item.requestId)).toBeUndefined();
        expect(f.send).not.toHaveBeenCalled();
        return;
      }

      const expired = await f.prepare();
      expect(state().work[0]).toMatchObject({
        id: item.id,
        requestId: item.requestId,
        status: "claimed",
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15_001);
      try {
        expect(await f.queue.scheduleList()).toMatchObject([
          { next: { itemId: item.id, requestId: item.requestId } },
        ]);
      } finally {
        clock.mockRestore();
      }
      expect(state().work[0]).toEqual(initial);
      expect(command(item.requestId)).toBeUndefined();
      const permit = await f.prepare();
      expect(permit.permitId).not.toBe(expired.permitId);
      await expect(f.queue.schedule(expired)).rejects.toThrow("schedule-permit-unavailable");
      expect(state().work[0]?.status).toBe("claimed");

      const receipt = await f.queue.schedule(permit);
      expect(receipt.accepted).toBe(true);
      expect(state().work[0]).toMatchObject({
        id: item.id,
        requestId: item.requestId,
        status: "succeeded",
        input: "",
      });
      expect(state().settledRequests).toEqual([first.requestId]);
      const delivered = structuredClone(state());
      await expect(f.queue.schedule(permit)).rejects.toThrow("schedule-permit-unavailable");
      expect(state()).toEqual(delivered);
      expectQueueAdmission(admission, command(first.requestId), permit.requestId);
      expect(f.requests).toMatchObject([{ requestId: item.requestId, text: first.text }]);
    },
  );

  it.each(["positive", "refused", "unknown", "conflict", "revoked", "interrupted"] as const)(
    "settles the %s preflight through a real permit and command transaction",
    async (event) => {
      const f = await fixture("antigravity");
      const origin = randomUUID();
      await f.control()("queue-add", { requestId: origin, text: "Retain until confirmed" });
      const permit = await f.prepare();
      const { key } = f.queue.scope(f.sessionId)!;
      const state = () => f.queue.stateStore.peek(key)!;
      const db = openManagedLedger(f.directory, true)!;
      onTestFinished(() => db.close());
      const withheldWrite = event === "refused" || event === "revoked" || event === "interrupted";
      const durable = {
        sessionId: f.sessionId,
        requestId: permit.requestId,
        runtimeBootId: f.queue.bootId,
      };
      const originRow = () =>
        db.prepare("SELECT result,evidence FROM managed_commands WHERE request_id=?").get(origin);
      const before = originRow();
      f.send.mockImplementationOnce(async (request, write) => {
        claimManagedCommand(
          f.directory,
          permit.requestId,
          f.sessionId,
          controlReceiptFingerprint(stableJson(request)),
          permit.deviceId,
          {
            operation: "send",
            workspaceId: "workspace",
            executionMode: "antigravity-acp-managed",
            runtimeBootId: request.runtimeBootId,
            expectedRevision: request.expectedRevision,
          },
        );
        expect(state().work[0]?.status).toBe("claimed");
        if (!withheldWrite) {
          write();
          dispatchManagedCommand(f.directory, permit.requestId);
          f.requests.push(request);
          expect(state().work[0]?.status).toBe("dispatched");
        }
        if (event === "revoked") {
          await f.control()("queue-pause");
          expect(() => write()).toThrow();
        }
        const accepted = !withheldWrite && event !== "unknown";
        const reply = {
          ...durable,
          accepted,
          controlOutcome: accepted ? "accepted" : withheldWrite ? "not-dispatched" : "unknown",
        };
        finishManagedCommand(f.directory, permit.requestId, reply);
        if (event === "interrupted")
          db.exec(`CREATE TRIGGER interrupt_scheduled_transition BEFORE UPDATE ON claude_host_states
            WHEN json_extract(new.record, '$.work[0].status')='pending'
            BEGIN SELECT RAISE(ABORT, 'fixture abort before commit'); END;`);
        return event === "conflict"
          ? { ...reply, accepted: false, controlOutcome: "not-dispatched" }
          : reply;
      });

      if (event === "interrupted") {
        await expect(f.queue.schedule(permit)).rejects.toThrow("fixture abort before commit");
        expect(state().work[0]).toMatchObject({
          requestId: permit.requestId,
          status: "claimed",
          input: "Retain until confirmed",
        });
        expect(state().settledRequests).toEqual([]);
        expectQueueAdmission(before, originRow(), permit.requestId);
        expect(f.requests).toHaveLength(0);
        db.exec("DROP TRIGGER interrupt_scheduled_transition");
        const reopened = f.open("after-interruption");
        expect(await reopened.scheduleList()).toMatchObject([{ paused: true, next: null }]);
        expect(reopened.list(f.sessionId).data[0]).toMatchObject({
          requestId: permit.requestId,
          status: "unknown",
        });
        return;
      }
      await f.queue.schedule(permit);
      const item = state().work[0]!;
      const success = event === "positive";
      const replaced = event === "refused" || event === "revoked";
      expect(item.id).toBe(permit.itemId);
      expect(item.requestId !== permit.requestId).toBe(replaced);
      expect(item.input).toBe(success ? "" : "Retain until confirmed");
      expect(item.status).toBe(success ? "succeeded" : replaced ? "pending" : "unknown");
      expect(state().settledRequests).toEqual(success ? [origin] : []);
      expectQueueAdmission(before, originRow(), permit.requestId);
      expect(f.requests).toHaveLength(withheldWrite ? 0 : 1);
      const settled = structuredClone(state());
      await f.queue.schedule(permit).catch(() => undefined);
      expect(state()).toEqual(settled);
      expect(f.requests).toHaveLength(withheldWrite ? 0 : 1);
      if (event === "revoked") {
        expect(await f.queue.scheduleList()).toMatchObject([{ paused: true, next: null }]);
        expect(await f.control()("queue-resume")).toMatchObject({ accepted: true });
        const next = await f.prepare();
        expect(next).toMatchObject({ itemId: permit.itemId, requestId: item.requestId });
        expect(await f.queue.schedule(next)).toMatchObject({ accepted: true });
        expect(f.requests).toMatchObject([
          { requestId: item.requestId, text: "Retain until confirmed" },
        ]);
      }
    },
  );
});

type QueueGraphStage = "absent" | "pending" | "claimed" | "succeeded" | "withdrawn";
type QueueGraphModel = {
  stage: QueueGraphStage;
  paused: boolean;
  owner: "origin" | "edit";
  ticket: "none" | "live" | "stale";
  editorReceipt: "none" | "refused" | "applied";
};
type QueueGraphAction =
  | "add"
  | "prepare"
  | "expire"
  | "pause"
  | "resume"
  | "dispatch"
  | "edit"
  | "withdraw"
  | "read";

const queueGraphActions: readonly QueueGraphAction[] = [
  "add",
  "prepare",
  "expire",
  "pause",
  "resume",
  "dispatch",
  "edit",
  "withdraw",
  "read",
];

function queueGraphStep(state: QueueGraphModel, action: QueueGraphAction): QueueGraphModel {
  switch (action) {
    case "add":
      return state.stage === "absent" ? { ...state, stage: "pending" } : state;
    case "prepare":
      return state.stage === "pending" && !state.paused
        ? { ...state, stage: "claimed", ticket: "live" }
        : state;
    case "expire":
      return state.ticket === "live" ? { ...state, stage: "pending", ticket: "stale" } : state;
    case "pause":
      return (state.stage === "pending" || state.stage === "claimed") && !state.paused
        ? {
            ...state,
            paused: true,
            stage: "pending",
            ticket: state.ticket === "live" ? "stale" : state.ticket,
          }
        : state;
    case "resume":
      return state.paused ? { ...state, paused: false } : state;
    case "dispatch":
      return state.ticket === "live" ? { ...state, stage: "succeeded", ticket: "stale" } : state;
    case "edit":
      return state.editorReceipt !== "none"
        ? state
        : state.stage === "pending"
          ? { ...state, owner: "edit", editorReceipt: "applied" }
          : { ...state, editorReceipt: "refused" };
    case "withdraw":
      return state.stage === "pending" ? { ...state, stage: "withdrawn" } : state;
    case "read":
      return state;
  }
}

function queueGraphModelStates() {
  const initial: QueueGraphModel = {
    stage: "absent",
    paused: false,
    owner: "origin",
    ticket: "none",
    editorReceipt: "none",
  };
  const modelKey = (state: QueueGraphModel) => JSON.stringify(state);
  const states = new Map<string, { state: QueueGraphModel; prefix: QueueGraphAction[] }>();
  const edges: { from: QueueGraphModel; action: QueueGraphAction; to: QueueGraphModel }[] = [];
  const pending = [{ state: initial, prefix: [] as QueueGraphAction[] }];
  states.set(modelKey(initial), pending[0]!);
  while (pending.length) {
    const current = pending.shift()!;
    for (const action of queueGraphActions) {
      const next = queueGraphStep(current.state, action);
      edges.push({ from: current.state, action, to: next });
      const key = modelKey(next);
      if (!states.has(key)) {
        const entry = { state: next, prefix: [...current.prefix, action] };
        states.set(key, entry);
        pending.push(entry);
      }
    }
  }
  return { states, edges, modelKey };
}

describe("stored queue transition graph", () => {
  it("keeps every reachable state and successor in the pure model", () => {
    const { states, edges, modelKey } = queueGraphModelStates();
    expect(states.size).toBe(32);
    expect(edges).toHaveLength(288);
    for (const { state } of states.values()) {
      for (const action of queueGraphActions)
        expect(states.has(modelKey(queueGraphStep(state, action)))).toBe(true);
    }
  });

  it.each(queueGraphActions)("executes every %s edge in its own bounded shard", async (action) => {
    const { states, edges, modelKey } = queueGraphModelStates();
    const executed = new Set<string>();
    const entries = { [action]: 0 } as Record<QueueGraphAction, number>;
    const ticketContinuations: {
      edge: number;
      kind: "first-ticket-survives" | "expired-ticket-replaced";
      owner: QueueGraphModel["owner"];
      editorReceipt: QueueGraphModel["editorReceipt"];
      adapterWrites: number;
    }[] = [];

    for (const { state, prefix } of states.values()) {
      const f = await fixture("antigravity");
      const control = f.control();
      const origin = randomUUID();
      const editor = randomUUID();
      const absentItem = randomUUID();
      const absentAttempt = randomUUID();
      let submission: { id: string; requestId: string } | undefined;
      let permit: string | undefined;
      let issuedPermit: string | undefined;
      let editorTarget: string | undefined;
      const key = f.queue.scope(f.sessionId)!.key;
      const receipt = (requestId: string) =>
        readControlReceipt(f.directory, { requestId, deviceId: "device-a" });
      const scheduleFields = () => ({
        sessionId: f.sessionId,
        deviceId: "device-a",
        runtimeBootId: f.queue.bootId,
        itemId: submission?.id ?? absentItem,
        requestId: submission?.requestId ?? absentAttempt,
        expectedRevision: 4,
      });
      const dispatch = (permitId: string) =>
        f.queue.schedule({ ...scheduleFields(), operation: "schedule-dispatch", permitId });
      const perform = async (event: QueueGraphAction, primary = false) => {
        const fields = scheduleFields();
        const run = <T>(operation: () => T) => {
          if (primary) entries[event]++;
          return operation();
        };
        const dispatchRefused =
          event === "dispatch" && f.queue.stateStore.peek(key)?.work[0]?.status !== "claimed";
        try {
          switch (event) {
            case "add": {
              const ack = await run(() =>
                control("queue-add", { requestId: origin, text: "Original" }),
              );
              expect(ack.accepted).toBe(true);
              submission ??= ack.queuedSubmission;
              expect(ack.queuedSubmission).toMatchObject(submission!);
              break;
            }
            case "prepare": {
              issuedPermit = undefined;
              const ack = await run(() =>
                f.queue.schedule({ ...fields, operation: "schedule-prepare" }),
              );
              if (typeof ack.permitId === "string") {
                issuedPermit = ack.permitId;
                permit = issuedPermit;
              }
              break;
            }
            case "expire": {
              const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15_001);
              try {
                await run(() => f.queue.scheduleList());
              } finally {
                clock.mockRestore();
              }
              break;
            }
            case "pause":
              await run(() =>
                f.queue.schedule({
                  sessionId: fields.sessionId,
                  deviceId: fields.deviceId,
                  runtimeBootId: fields.runtimeBootId,
                  operation: "schedule-pause",
                  requestId: randomUUID(),
                  itemId: fields.itemId,
                  scheduledRequestId: fields.requestId,
                }),
              );
              break;
            case "resume":
              await run(() => control("queue-resume"));
              break;
            case "dispatch": {
              const permitId = permit ?? randomUUID();
              if (dispatchRefused)
                await expect(run(() => dispatch(permitId))).rejects.toThrow(
                  "schedule-permit-unavailable",
                );
              else expect(await run(() => dispatch(permitId))).toMatchObject({ accepted: true });
              break;
            }
            case "edit":
              await run(() =>
                control("queue-update", {
                  requestId: editor,
                  queuedSubmissionId: (editorTarget ??= fields.itemId),
                  text: "Edited",
                }),
              );
              break;
            case "withdraw":
              await run(() => control("queue-delete", { queuedSubmissionId: fields.itemId }));
              break;
            case "read":
              await run(() => f.queue.scheduleList());
              break;
          }
        } catch (error) {
          if (event !== "prepare") throw error;
          expect([
            "stale-schedule-item",
            "stale-queue-order",
            "schedule-paused",
            "schedule-permit-unavailable",
          ]).toContain((error as Error).message);
        }
      };
      const assertView = async (expected: QueueGraphModel, label: string) => {
        const persisted = f.queue.stateStore.peek(key);
        const item = persisted?.work[0];
        const settled = persisted?.settledRequests ?? [];
        expect(item?.status, label).toBe(
          expected.stage === "absent" || expected.stage === "withdrawn"
            ? undefined
            : expected.stage,
        );
        expect(persisted?.paused ?? false, label).toBe(expected.paused);
        if (item) {
          expect(item.id, label).toBe(submission?.id);
          expect(item.originRequestId, label).toBe(expected.owner === "edit" ? editor : origin);
          expect(item.requestId, label).toBe(submission?.requestId);
          expect(item.input, label).toBe(
            expected.stage === "succeeded" ? "" : expected.owner === "edit" ? "Edited" : "Original",
          );
        }
        expect(settled.includes(origin), label).toBe(
          expected.owner === "edit" ||
            expected.stage === "withdrawn" ||
            expected.stage === "succeeded",
        );
        expect(settled.includes(editor), label).toBe(
          expected.owner === "edit" &&
            (expected.stage === "withdrawn" || expected.stage === "succeeded"),
        );
        expect(receipt(origin).status, label).toBe(
          expected.stage === "absent" ? undefined : "accepted",
        );
        expect(receipt(editor).status, label).toBe(
          expected.editorReceipt === "applied"
            ? "accepted"
            : expected.editorReceipt === "refused"
              ? "not-dispatched"
              : undefined,
        );
        const nativeText = expected.owner === "edit" ? "Edited" : "Original";
        expect(
          f.requests.map(({ text, requestId }) => ({ text, requestId })),
          label,
        ).toEqual(
          expected.stage === "succeeded"
            ? [{ text: nativeText, requestId: submission?.requestId }]
            : [],
        );
        const [row] = await f.queue.scheduleList();
        expect(row?.next?.requestId, label).toBe(
          expected.stage === "pending" && !expected.paused ? submission?.requestId : undefined,
        );
      };

      for (const event of prefix) await perform(event);
      await assertView(state, `before ${modelKey(state)}/${action}`);
      const originalReceipt = receipt(origin);
      const priorPermit = permit;
      const beforeCalls = entries[action];
      await perform(action, true);
      const next = queueGraphStep(state, action);
      const edge = `${modelKey(state)}/${action}`;
      await assertView(next, `after ${edge}`);
      if (state.stage !== "absent") expect(receipt(origin), edge).toEqual(originalReceipt);
      expect(entries[action], edge).toBe(beforeCalls + 1);
      expect(executed.has(edge), edge).toBe(false);
      executed.add(edge);

      if (action === "prepare" && next.ticket === "live" && state.ticket !== "none") {
        expect(priorPermit, edge).toBeTypeOf("string");
        const priorEditReceipt = receipt(editor);
        const repeated = state.ticket === "live";
        if (repeated) {
          expect(issuedPermit, edge).toBeUndefined();
        } else {
          expect(issuedPermit, edge).toBeTypeOf("string");
          expect(issuedPermit, edge).not.toBe(priorPermit);
          await expect(dispatch(priorPermit!), edge).rejects.toThrow("schedule-permit-unavailable");
          await assertView(next, `after expired ticket ${edge}`);
        }
        const livePermit = repeated ? priorPermit! : issuedPermit!;
        const delivered = queueGraphStep(next, "dispatch");
        await expect(dispatch(livePermit), edge).resolves.toMatchObject({ accepted: true });
        await assertView(delivered, `after first valid dispatch ${edge}`);
        await expect(dispatch(livePermit), edge).rejects.toThrow("schedule-permit-unavailable");
        await assertView(delivered, `after replayed dispatch ${edge}`);
        expect(receipt(origin), edge).toEqual(originalReceipt);
        expect(receipt(editor), edge).toEqual(priorEditReceipt);
        ticketContinuations.push({
          edge: ticketContinuations.length,
          kind: repeated ? "first-ticket-survives" : "expired-ticket-replaced",
          owner: state.owner,
          editorReceipt: state.editorReceipt,
          adapterWrites: f.requests.length,
        });
      }
    }

    expect(executed.size).toBe(states.size);
    expect(states.size).toBe(32);
    expect(edges.filter(({ action: edgeAction }) => edgeAction === action)).toHaveLength(
      states.size,
    );
    expect(entries[action]).toBe(states.size);

    if (action === "prepare") {
      for (const kind of ["first-ticket-survives", "expired-ticket-replaced"] as const) {
        expect(
          ticketContinuations
            .filter((entry) => entry.kind === kind)
            .map(({ owner, editorReceipt }) => `${owner}/${editorReceipt}`)
            .sort(),
        ).toEqual(["edit/applied", "origin/none", "origin/refused"]);
      }
      const recording = process.env.AGENTKIB_QUEUE_TRANSITION_RECORD;
      if (recording) {
        const { writeFile } = await import("node:fs/promises");
        await writeFile(
          recording,
          `${JSON.stringify({ entries, edges, ticketContinuations }, null, 2)}\n`,
          {
            flag: "wx",
          },
        );
      }
    }
  });
});

it.each(["erased reservation", "different fingerprint"])(
  "does not claim a scheduled number with invalid preflight evidence (%s)",
  async (fault) => {
    const f = await fixture("antigravity");
    const origin = randomUUID();
    await f.control()("queue-add", { requestId: origin, text: "Before remote admission" });
    const permit = await f.prepare();
    const { key } = f.queue.scope(f.sessionId)!;
    const db = openManagedLedger(f.directory, true)!;
    onTestFinished(() => db.close());
    f.send.mockImplementationOnce(async (request) => {
      if (fault === "erased reservation") {
        db.prepare("DELETE FROM managed_commands WHERE request_id=?").run(origin);
        db.prepare("DELETE FROM claude_host_states WHERE session_id=?").run(key);
      }
      expect(() =>
        claimManagedCommand(
          f.directory,
          permit.requestId,
          f.sessionId,
          controlReceiptFingerprint(
            stableJson(
              fault === "different fingerprint" ? { ...request, text: "Other input" } : request,
            ),
          ),
          permit.deviceId,
          {
            operation: "send",
            workspaceId: "workspace",
            expectedRevision: request.expectedRevision,
            runtimeBootId: request.runtimeBootId,
            executionMode: "antigravity-acp-managed",
          },
        ),
      ).toThrow("request-id-reused-with-different-input");
      expect(
        db.prepare("SELECT 1 FROM managed_commands WHERE request_id=?").get(permit.requestId),
      ).toBeUndefined();
      return { accepted: false, controlOutcome: "unknown" };
    });
    await expect(f.queue.schedule(permit)).resolves.toMatchObject({ accepted: false });
    expect(
      db.prepare("SELECT 1 FROM managed_commands WHERE request_id=?").get(permit.requestId),
    ).toBeUndefined();
    expect(f.requests).toEqual([]);
  },
);

const attemptResults = ["accepted", "unwritten", "unknown", "missing", "other-request"] as const;
const persistedAttempts = [...attemptResults, "erased", "never-registered"] as const;
const privateFacts = ["none", "unwritten", "unknown", "completion", "other-generation"] as const;
type AttemptResult = (typeof attemptResults)[number];
type PersistedAttempt = (typeof persistedAttempts)[number];
type PrivateFact = (typeof privateFacts)[number];
type SubmitPhase = "preflight" | "marked" | "revoked";
type AttemptFixture = {
  phase: SubmitPhase;
  immediate: AttemptResult;
  stored: PersistedAttempt;
  fact: PrivateFact;
};

function resultForAttempt(
  kind: AttemptResult,
  identity: { requestId: string; sessionId: string; runtimeBootId: string },
) {
  if (kind === "missing") return {};
  return {
    ...identity,
    requestId: kind === "other-request" ? randomUUID() : identity.requestId,
    accepted: kind === "accepted" || kind === "other-request",
    completed: false,
    controlOutcome:
      kind === "unwritten" ? "not-dispatched" : kind === "unknown" ? "unknown" : "accepted",
    ...(kind === "unwritten" && { reason: "session-busy" }),
  };
}

// Expectation uses the action and raw source labels, independently of production classification.
function expectedSettlement({ phase, immediate, stored, fact }: AttemptFixture) {
  if (
    immediate === "accepted" &&
    stored === "accepted" &&
    phase === "marked" &&
    (fact === "none" || fact === "completion")
  )
    return "delivered";
  if (
    immediate === "unwritten" &&
    ((stored === "unwritten" && (fact === "none" || fact === "unwritten")) ||
      (stored === "never-registered" && phase !== "preflight"))
  )
    return phase === "revoked" ? "rotated-paused" : "rotated";
  return "retained";
}

const settlementWorlds = (["preflight", "marked", "revoked"] as const).flatMap((phase) =>
  attemptResults.flatMap((immediate) =>
    persistedAttempts.flatMap((stored) =>
      privateFacts.flatMap((fact) =>
        // An absent or erased row has no surviving private facts.
        (stored === "never-registered" || stored === "erased") && fact !== "none"
          ? []
          : [{ phase, immediate, stored, fact }],
      ),
    ),
  ),
);

async function runSettlementWorld(world: AttemptFixture) {
  const { phase, immediate, stored, fact } = world;
  const f = await fixture("antigravity");
  const origin = randomUUID();
  const text = "One original version";
  await f.control()("queue-add", { text, requestId: origin });
  const permit = await f.prepare();
  const key = f.queue.scope(f.sessionId)!.key;
  const state = () => f.queue.stateStore.peek(key)!;
  const db = openManagedLedger(f.directory, true)!;
  onTestFinished(() => db.close());
  const row = (requestId: string) =>
    db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(requestId);
  const admission = row(origin);
  const scope = {
    requestId: permit.requestId,
    sessionId: permit.sessionId,
    runtimeBootId: permit.runtimeBootId,
  };
  const accepted = immediate === "accepted" || immediate === "other-request";
  let observed: ReturnType<typeof row>;
  let marked = false;
  f.send.mockImplementationOnce(async (request, mark) => {
    if (stored !== "never-registered")
      claimManagedCommand(
        f.directory,
        permit.requestId,
        permit.sessionId,
        controlReceiptFingerprint(stableJson(request)),
        permit.deviceId,
        {
          operation: "send",
          workspaceId: "workspace",
          executionMode: "antigravity-acp-managed",
          expectedRevision: permit.expectedRevision,
          runtimeBootId: permit.runtimeBootId,
        },
      );
    if (phase === "marked" && stored === "never-registered") {
      expect(mark).toThrow("control-outcome-unconfirmed");
    } else if (phase === "marked") {
      mark();
      marked = true;
      if (stored !== "never-registered") dispatchManagedCommand(f.directory, permit.requestId);
      if (accepted) f.requests.push(request);
    } else if (phase === "revoked") {
      await f.control()("queue-pause");
      expect(mark).toThrow();
    }
    if (stored === "erased")
      db.prepare("DELETE FROM managed_commands WHERE request_id=?").run(permit.requestId);
    if (stored !== "erased" && stored !== "never-registered") {
      const extra: Record<PrivateFact, object> = {
        none: {},
        unwritten: { controlOutcome: "not-dispatched" },
        unknown: { controlOutcome: "unknown" },
        completion: { completionObserved: true },
        "other-generation": { runtimeBootId: "prior-boot" },
      };
      db.prepare(
        "UPDATE managed_commands SET evidence=json_patch(evidence,?) WHERE request_id=?",
      ).run(JSON.stringify(extra[fact]), permit.requestId);
      if (stored !== "missing")
        finishManagedCommand(f.directory, permit.requestId, resultForAttempt(stored, scope));
    }
    observed = row(permit.requestId);
    return resultForAttempt(immediate, scope);
  });

  const reply = await f.queue.schedule(permit);
  expect(f.send).toHaveBeenCalledOnce();
  const reportedWrite = phase === "marked" && stored !== "never-registered";
  expect(marked).toBe(reportedWrite);
  const outcome = expectedSettlement(world);
  expect(reply.accepted, JSON.stringify(world)).toBe(outcome === "delivered");
  const item = state().work[0]!;
  expect(item.id).toBe(permit.itemId);
  expect(item.input).toBe(outcome === "delivered" ? "" : text);
  expect(item.status).toBe(
    outcome === "retained" ? "unknown" : outcome === "delivered" ? "succeeded" : "pending",
  );
  expect(state().settledRequests).toEqual(outcome === "delivered" ? [origin] : []);
  expect(f.requests).toHaveLength(reportedWrite && accepted ? 1 : 0);
  expectQueueAdmission(
    admission,
    row(origin),
    stored !== "never-registered" || outcome.startsWith("rotated") ? permit.requestId : undefined,
  );

  if (outcome === "retained" || outcome === "delivered") {
    expect(item.requestId).toBe(permit.requestId);
    expect(row(permit.requestId)).toEqual(observed);
  } else {
    expect(item.requestId).not.toBe(permit.requestId);
    expect(row(item.requestId)).toBeUndefined();
    expect(
      readControlReceipt(f.directory, { requestId: permit.requestId, deviceId: permit.deviceId }),
    ).toMatchObject({ status: "not-dispatched" });
  }
  if (outcome === "retained" || outcome === "rotated-paused") {
    expect(await f.queue.scheduleList()).toMatchObject([{ paused: true, next: null }]);
  }
  const committed = structuredClone(state());
  await expect(f.queue.schedule(permit)).rejects.toThrow("schedule-permit-unavailable");
  expect(state()).toEqual(committed);
  expect(f.requests).toHaveLength(reportedWrite && accepted ? 1 : 0);
}

describe("cross-source scheduled settlement", () => {
  // Independent fixtures per cell give real SQLite commits without a long single timeout.
  it.each(settlementWorlds)("$phase / $immediate / $stored / $fact", runSettlementWorld);
});

const queueTopologySources = [
  "coherent",
  "independent peer",
  "missing origin",
  "denied origin",
  "unknown origin",
  "mismatched edit scope",
  "peer uses tail attempt",
  "peer links tail to head",
] as const;
const queueTopologyActions = ["read", "prepare", "edit", "reorder", "withdraw", "send"] as const;

it.each(
  queueTopologySources.flatMap((source) =>
    ([false, true] as const).flatMap((claimed) =>
      queueTopologyActions.map((action) => ({ source, claimed, action })),
    ),
  ),
)("checks three-item transitions $source / claimed=$claimed / $action", async (test) => {
  const { source, claimed, action } = test;
  const f = await fixture("antigravity");
  const control = f.control();
  const add = async (text: string) => {
    const origin = randomUUID();
    const ack = await control("queue-add", { requestId: origin, text });
    expect(ack.accepted).toBe(true);
    return { ...ack.queuedSubmission, origin } as { id: string; requestId: string; origin: string };
  };
  const [head, tail, last] = [await add("Head"), await add("Tail"), await add("Last")];
  const ticket = claimed ? await f.prepare() : undefined;
  const key = f.queue.scope(f.sessionId)!.key;
  const read = () => f.queue.stateStore.peek(key)!;
  const db = openManagedLedger(f.directory, true)!;
  onTestFinished(() => db.close());
  const receipt = (id: string) =>
    db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(id);
  if (source === "missing origin") {
    expect(
      db.prepare("DELETE FROM managed_commands WHERE request_id=?").run(tail.origin).changes,
    ).toBe(1);
  } else if (source === "denied origin") {
    db.prepare(`UPDATE managed_commands SET result=json_set(result, '$.accepted', json('false'),
      '$.controlOutcome', 'not-dispatched') WHERE request_id=?`).run(tail.origin);
  } else if (source === "unknown origin") {
    db.prepare(
      "UPDATE managed_commands SET evidence=json_set(evidence,'$.controlOutcome','unknown') WHERE request_id=?",
    ).run(tail.origin);
  } else if (source === "mismatched edit scope") {
    const edit = randomUUID();
    expect(
      (
        await control("queue-update", {
          requestId: edit,
          queuedSubmissionId: tail.id,
          text: "Tail",
        })
      ).accepted,
    ).toBe(true);
    expect(
      db
        .prepare(
          "UPDATE managed_commands SET result=json_set(result,'$.sessionId','different-session') WHERE request_id=?",
        )
        .run(edit).changes,
    ).toBe(1);
  } else if (source !== "coherent") {
    const other = randomUUID();
    persistScheduledClaimFixture(
      f.directory,
      other,
      "different-session",
      "fixture",
      "other-device",
      {
        operation: "queue-add",
        workspaceId: "different-workspace",
        executionMode: "antigravity-acp-managed",
      },
    );
    finishManagedCommand(f.directory, other, {
      accepted: true,
      queuedSubmission: {
        id: source === "peer links tail to head" ? head.id : randomUUID(),
        requestId: source === "independent peer" ? randomUUID() : tail.requestId,
      },
    });
  }
  const original = read();
  const originalReceipts = [head, tail, last].map(({ origin }) => receipt(origin));
  const headBlocked = source === "peer links tail to head";
  const tailBlocked = source !== "coherent" && source !== "independent peer";
  const appendedEvents = new Map<string, string>();
  const assertOriginal = () => {
    expect(read().work).toEqual(original.work);
    expect(read().settledRequests).toEqual(original.settledRequests);
  };
  if (action === "read") {
    expect((await f.queue.scheduleList())[0]?.next?.requestId).toBe(
      claimed || headBlocked ? undefined : head.requestId,
    );
    assertOriginal();
  } else if (action === "prepare") {
    const prepareTail = f.queue.schedule({
      operation: "schedule-prepare",
      requestId: tail.requestId,
      itemId: tail.id,
      sessionId: f.sessionId,
      deviceId: "device-a",
      expectedRevision: 4,
      runtimeBootId: f.queue.bootId,
    });
    await expect(prepareTail).rejects.toThrow();
    assertOriginal();
  } else if (action === "send") {
    const current = ticket ?? (!headBlocked ? await f.prepare() : undefined);
    if (current) {
      const result = await f.queue.schedule(current);
      expect(result.accepted).toBe(!headBlocked);
      await expect(f.queue.schedule(current)).rejects.toThrow("schedule-permit-unavailable");
    }
    expect(f.requests.map(({ text }) => text)).toEqual(headBlocked ? [] : ["Head"]);
    expect(read().work.filter(({ id }) => id !== head.id)).toEqual(original.work.slice(1));
    expect(!!receipt(head.requestId)).toBe(!headBlocked);
    expect(read().settledRequests.includes(head.origin)).toBe(!headBlocked);
    if (!headBlocked) appendedEvents.set(head.id, head.requestId);
  } else {
    const mutation = {
      edit: ["queue-update", { queuedSubmissionId: tail.id, text: "Edited tail" }],
      reorder: [
        "queue-reorder",
        { queuedSubmissionIds: claimed ? [last.id, tail.id] : [head.id, last.id, tail.id] },
      ],
      withdraw: ["queue-delete", { queuedSubmissionId: tail.id }],
    } as const;
    const [operation, fields] = mutation[action];
    const proposal = { ...fields, requestId: randomUUID() };
    const result = await control(operation, proposal);
    expect(result.accepted).toBe(!tailBlocked);
    if (!tailBlocked && action !== "reorder") appendedEvents.set(tail.id, proposal.requestId);
    const after = read();
    expect(await control(operation, proposal)).toEqual(result);
    expect(read()).toEqual(after);
    if (tailBlocked) assertOriginal();
    else {
      const expected =
        action === "withdraw"
          ? [head, last]
          : action === "reorder"
            ? [head, last, tail]
            : [head, tail, last];
      expect(after.work.map(({ id, requestId }) => ({ id, requestId }))).toEqual(
        expected.map(({ id, requestId }) => ({ id, requestId })),
      );
      expect(after.work.find(({ id }) => id === tail.id)?.input).toBe(
        action === "withdraw" ? undefined : action === "edit" ? "Edited tail" : "Tail",
      );
      expect(after.work[0]).toEqual(original.work[0]);
    }
    expect(f.requests).toEqual([]);
  }
  for (const [index, item] of [head, tail, last].entries()) {
    expectQueueAdmission(
      originalReceipts[index],
      receipt(item.origin),
      appendedEvents.get(item.id),
    );
    if (item !== head || action !== "send") expect(receipt(item.requestId)).toBeUndefined();
  }
});

it.each(
  (["before registration", "after registration"] as const).flatMap((stage) =>
    (["none", "pause", "expiry", "device invalidation", "binding change"] as const).map(
      (event) => ({ stage, event }),
    ),
  ),
)("rechecks the permit at $stage after $event", async ({ stage, event }) => {
  const f = await fixture("antigravity");
  const origin = randomUUID();
  await f.control()("queue-add", { requestId: origin, text: "Original permit payload" });
  const permit = await f.prepare();
  const key = f.queue.scope(f.sessionId)!.key;
  const db = openManagedLedger(f.directory, true)!;
  onTestFinished(() => db.close());
  const read = (id: string) =>
    db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(id);
  const original = read(origin);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  onTestFinished(() => clock.mockRestore());
  f.send.mockImplementationOnce(async (request, mark) => {
    const claim = () =>
      claimManagedCommand(
        f.directory,
        permit.requestId,
        permit.sessionId,
        controlReceiptFingerprint(stableJson(request)),
        permit.deviceId,
        {
          operation: "send",
          executionMode: "antigravity-acp-managed",
          workspaceId: "workspace",
          expectedRevision: permit.expectedRevision,
          runtimeBootId: permit.runtimeBootId,
        },
      );
    if (stage === "after registration") claim();
    if (event === "pause") await f.control()("queue-pause");
    if (event === "expiry") {
      clock.mockReturnValue(now + 15_001);
      await f.queue.scheduleList();
    }
    if (event === "device invalidation") f.queue.invalidate(permit.deviceId);
    if (event === "binding change")
      f.scope({ agent: "antigravity", workspaceId: "workspace", nativeId: "other-library" });
    if (stage === "before registration") {
      if (event !== "none") expect(claim).toThrow();
      else claim();
    }
    if (event !== "none") expect(mark).toThrow();
    else mark();
    if (event !== "none") return { accepted: false, controlOutcome: "unknown" };
    f.requests.push(request);
    const answer = {
      accepted: true,
      requestId: permit.requestId,
      sessionId: permit.sessionId,
      runtimeBootId: permit.runtimeBootId,
    };
    dispatchManagedCommand(f.directory, permit.requestId);
    finishManagedCommand(f.directory, permit.requestId, answer);
    return answer;
  });
  const result = await f.queue.schedule(permit);
  expect(result.accepted).toBe(event === "none");
  const state = f.queue.stateStore.peek(key)!;
  const item = state.work.find(({ id }) => id === permit.itemId)!;
  expect(item.requestId).toBe(permit.requestId);
  expect(item.input).toBe(event === "none" ? "" : "Original permit payload");
  expect(state.settledRequests.includes(origin)).toBe(event === "none");
  expect(f.requests).toHaveLength(event === "none" ? 1 : 0);
  expectQueueAdmission(
    original,
    read(origin),
    event === "none" || stage === "after registration" ? permit.requestId : undefined,
  );
  expect(read(permit.requestId)?.phase).toBe(
    event === "none" ? "resolved" : stage === "after registration" ? "prepared" : undefined,
  );
});

it.each([
  "no attempt",
  "proven unwritten",
  "private completion",
  "private acceptance",
  "unknown mode",
  "unknown phase",
  "claim with another boot",
  "claim without boot",
  "claim with mismatched input",
  "claim with mismatched revision",
  "claim without mode",
  "claim without workspace",
  "exact prepared claim",
] as const)(
  "withdraws a delegated queue row only after resolving both sources (%s)",
  async (shape) => {
    const f = await fixture("antigravity");
    const lead = registerWorker(f, "antigravity");
    const origin = randomUUID();
    lead.register(origin);
    const admitted = await f.control()(
      "queue-add",
      { requestId: origin, text: "Delegated content" },
      true,
    );
    expect(admitted.accepted).toBe(true);
    const { id, requestId: attempt } = admitted.queuedSubmission;
    const key = f.queue.scope(f.sessionId)!.key;
    const db = openManagedLedger(f.directory, true)!;
    onTestFinished(() => db.close());
    const row = (requestId: string) =>
      db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(requestId);
    const realClaim = shape === "proven unwritten" || shape === "exact prepared claim";
    const finishAdapter = Promise.withResolvers<Record<string, unknown>>();
    let pending: Promise<unknown> | undefined;
    if (realClaim) {
      const registered = Promise.withResolvers<void>();
      f.send.mockImplementationOnce(async (request) => {
        try {
          recordScheduledSendClaim(f, request, "antigravity-acp-managed");
        } catch (error) {
          registered.reject(error);
          throw error;
        }
        if (shape === "proven unwritten") {
          finishManagedCommand(f.directory, attempt, {
            requestId: attempt,
            sessionId: f.sessionId,
            runtimeBootId: f.queue.bootId,
            accepted: false,
            completed: false,
            controlOutcome: "not-dispatched",
          });
        }
        registered.resolve();
        return finishAdapter.promise;
      });
      pending = f.queue.schedule(await f.prepare());
      await Promise.race([
        registered.promise,
        pending.then(() => {
          throw new Error("Expected a committed dispatch claim");
        }),
      ]);
    } else if (shape !== "no attempt") {
      const envelope = {
        requestId: attempt,
        sessionId: f.sessionId,
        deviceId: "device-a",
        runtimeBootId: f.queue.bootId,
        expectedRevision: 4,
      };
      persistScheduledClaimFixture(
        f.directory,
        attempt,
        f.sessionId,
        controlReceiptFingerprint(
          stableJson(
            queuedSendRequest(
              envelope,
              shape === "claim with mismatched input" ? "Other input" : "Delegated content",
            ),
          ),
        ),
        "device-a",
        {
          ...envelope,
          operation: "send",
          workspaceId: "workspace",
          executionMode: shape === "unknown mode" ? "unrecognized" : "antigravity-acp-managed",
          ...(shape === "private completion" && { completionObserved: true }),
          ...(shape === "private acceptance" && { accepted: true }),
          ...(shape === "claim with another boot" && { runtimeBootId: "older-runtime" }),
          ...(shape === "claim without boot" && { runtimeBootId: undefined }),
          ...(shape === "claim without mode" && { executionMode: undefined }),
          ...(shape === "claim without workspace" && { workspaceId: undefined }),
          ...(shape === "claim with mismatched revision" && { expectedRevision: 27 }),
        },
      );
      if (shape.startsWith("claim ") || shape === "exact prepared claim") {
        seedSerialQueueFixture(f.queue.stateStore, key, (state) => {
          state.work[0]!.status = "claimed";
        });
      } else if (shape !== "unknown phase") {
        finishManagedCommand(f.directory, attempt, {
          ...envelope,
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
        });
      } else {
        db.prepare("UPDATE managed_commands SET phase='dispatched' WHERE request_id=?").run(
          attempt,
        );
      }
    }
    const before = f.queue.stateStore.peek(key)!;
    const originRow = row(origin);
    const attemptRow = row(attempt);
    try {
      lead.registry.update(lead.leadId, (entry) => {
        entry.lanes = [];
      });
    } finally {
      finishAdapter.resolve({ accepted: false, controlOutcome: "unknown" });
      await pending;
    }
    expect(lead.registry.get(lead.leadId)?.lanes).toEqual([]);
    const after = f.queue.stateStore.peek(key)!;
    const withdraw =
      shape === "no attempt" || shape === "proven unwritten" || shape === "exact prepared claim";
    if (withdraw) {
      expect(after.work[0]).toMatchObject({
        id,
        requestId: attempt,
        status: "cancelled",
        withdrawnBy: "worker-removed",
        input: "",
      });
      expect(after.settledRequests).toContain(origin);
      expect(row(origin)?.phase).toBe("resolved");
    } else {
      expect(after.work).toEqual(before.work);
      expect(after.settledRequests).toEqual(before.settledRequests);
      expect(row(origin)).toEqual(originRow);
      expect(await f.queue.scheduleList()).toMatchObject([{ next: null }]);
    }
    if (shape === "exact prepared claim")
      expect(row(attempt)).toMatchObject({ phase: "resolved", evidence: attemptRow?.evidence });
    else expect(row(attempt)).toEqual(attemptRow);
    expect(f.send).toHaveBeenCalledTimes(realClaim ? 1 : 0);
    expect(f.requests).toEqual([]);
  },
);

it.each(["item", "attempt"] as const)(
  "validates the proposed %s identifier and original receipt together",
  async (collision) => {
    const f = await fixture("antigravity");
    const requestId = randomUUID();
    const itemId = collision === "item" ? requestId : randomUUID();
    const control = f.control();
    if (collision === "attempt")
      persistScheduledClaimFixture(
        f.directory,
        replacementDispatchId(itemId, requestId),
        "other-session",
        "occupied-reservation",
        "other-device",
        { operation: "send" },
      );
    nextFixtureIds.push(randomUUID(), itemId);
    try {
      expect(
        await control("queue-add", { requestId, text: "Do not occupy the original twice" }),
      ).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(nextFixtureIds).toEqual([]);
    } finally {
      nextFixtureIds.length = 0;
    }
    expect(f.queue.list(f.sessionId).data).toEqual([]);
    expect(f.send).not.toHaveBeenCalled();
    const db = openManagedLedger(f.directory, true)!;
    onTestFinished(() => db.close());
    const receipt = db
      .prepare("SELECT phase,result FROM managed_commands WHERE request_id=?")
      .get(requestId);
    const result = JSON.parse(String(receipt?.result));
    expect(result).toMatchObject({ requestId, accepted: false });
    expect(result).not.toHaveProperty("queuedSubmission");
    expect(await f.control()("queue-add", { text: "New independent number" })).toMatchObject({
      accepted: true,
    });
  },
);

it.each(
  (["settings", "explicit resume", "take table"] as const).flatMap((action) =>
    (["healthy", "person stopped", "missing origin", "in flight"] as const).map((source) => ({
      action,
      source,
    })),
  ),
)("does not let $action erase the $source pause evidence", async ({ action, source }) => {
  const f = await fixture("antigravity");
  const origin = randomUUID();
  const queued = await f.control()("queue-add", { requestId: origin, text: "Pause boundary" });
  const key = f.queue.scope(f.sessionId)!.key;
  if (source === "person stopped") f.queue.stopUserQueue(f.sessionId);
  else
    await f.queue.schedule({
      operation: "schedule-pause",
      sessionId: f.sessionId,
      deviceId: "device-a",
      runtimeBootId: f.queue.bootId,
      requestId: randomUUID(),
      reason: "unsupported-model",
    });
  const db = openManagedLedger(f.directory, true)!;
  onTestFinished(() => db.close());
  const oldRow = () => db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(origin);
  if (source === "missing origin") {
    db.prepare("DELETE FROM managed_commands WHERE request_id=?").run(origin);
  } else if (source === "in flight") {
    seedSerialQueueFixture(f.queue.stateStore, key, (state) => {
      state.queueResumeRequired = true;
      state.work[0]!.status = "unknown";
      state.work[0]!.dispatchedAt = 1;
    });
  }
  const receipt = oldRow();
  const before = f.queue.stateStore.peek(key)!;
  if (action === "settings")
    await f.queue.observeSettings(f.sessionId, Promise.resolve({ accepted: true }));
  if (action === "take table") await f.queue.scheduleList();
  if (action === "explicit resume") {
    if (source === "in flight")
      await expect(f.control()("queue-resume")).rejects.toThrow("control-outcome-unconfirmed");
    else {
      const resumed = await f.control()("queue-resume");
      if (source === "missing origin") {
        expect(resumed).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "control-outcome-unconfirmed",
          resumeOutcome: "blocked",
          recovery: "reconcile",
        });
        expect(f.diagnostics).toContainEqual({
          sessionId: f.sessionId,
          scope: "provider",
          reason: "unsupported-model",
          source: "recovery",
          queueRevision: before.revision,
          pendingReports: null,
          resumeOutcome: "blocked",
        });
      } else expect(resumed).toMatchObject({ accepted: true, resumeOutcome: "applied" });
    }
  }
  const after = f.queue.stateStore.peek(key)!;
  const allowed =
    action === "explicit resume" && (source === "healthy" || source === "person stopped");
  expect(after.paused).toBe(!allowed);
  expect(after.work).toEqual(before.work);
  expect(after.settledRequests).toEqual(before.settledRequests);
  expect(oldRow()).toEqual(receipt);
  expect((await f.queue.scheduleList())[0]?.next?.requestId).toBe(
    allowed ? queued.queuedSubmission.requestId : undefined,
  );
  expect(f.requests).toEqual([]);
});

it.each([
  "dispatch",
  "replace again",
  "changed before ticket",
  "changed after ticket",
  "changed by callback",
] as const)(
  "reopens a historical random replacement for %s without inventing its successor",
  async (decision) => {
    const f = await fixture("antigravity");
    const origin = randomUUID();
    const original = persistHistoricalQueue(f, "Original", origin);
    const admitted = original.queuedSubmission;
    const key = f.queue.scope(f.sessionId)!.key;
    // Both the refusal and the random v4 successor came from the released
    // writer, before either hop could carry a private proof.
    const predecessor = queuedSendRequest(
      {
        sessionId: f.sessionId,
        deviceId: "device-a",
        requestId: admitted.requestId,
        runtimeBootId: f.queue.bootId,
        expectedRevision: 4,
      },
      "Original",
    );
    recordScheduledSendClaim(f, predecessor, "antigravity-acp-managed", true);
    finishManagedCommand(f.directory, admitted.requestId, {
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: "session-busy",
      requestId: admitted.requestId,
      sessionId: f.sessionId,
      runtimeBootId: f.queue.bootId,
    });
    const oldReplacement = randomUUID();
    seedSerialQueueFixture(f.queue.stateStore, key, (state) => {
      state.work[0]!.requestId = oldReplacement;
    });
    const db = openManagedLedger(f.directory, true)!;
    onTestFinished(() => db.close());
    const corrupt = () =>
      expect(
        db
          .prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.expectedRevision',5)
        WHERE request_id=?`)
          .run(predecessor.requestId).changes,
      ).toBe(1);
    if (decision === "changed before ticket") corrupt();
    const reopened = f.open("after-downgrade");
    const read = () => reopened.stateStore.peek(key)!;
    expect(read().work[0]).toMatchObject({
      id: admitted.id,
      requestId: oldReplacement,
      originRequestId: origin,
      input: "Original",
    });
    const resume = await f.control(reopened)("queue-resume");
    expect(resume.accepted).toBe(decision !== "changed before ticket");
    if (decision === "changed before ticket") {
      expect((await reopened.scheduleList())[0]?.next ?? null).toBeNull();
      expect(f.requests).toEqual([]);
      return;
    }
    const credential = { requestId: origin, deviceId: "device-a" };
    if (decision === "replace again")
      f.send.mockResolvedValueOnce({
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        reason: "session-busy",
      });
    const permit = await f.prepare(reopened);
    expect(permit).toMatchObject({ itemId: admitted.id, requestId: oldReplacement });
    if (decision === "changed after ticket") corrupt();
    if (decision === "changed by callback")
      f.send.mockImplementationOnce(async (request, beforeWrite) =>
        acceptScheduledFixture(f.directory, request, "workspace", f.mode, beforeWrite, () => {
          f.requests.push(request);
          corrupt();
        }),
      );
    const outcome = await reopened.schedule(permit).catch(() => ({ accepted: false }));
    if (decision === "dispatch") {
      expect(outcome.accepted).toBe(true);
      expect(f.requests.map(({ text }) => text)).toEqual(["Original"]);
      expect(read().work[0]).toMatchObject({
        requestId: oldReplacement,
        input: "",
        status: "succeeded",
      });
      expect(read().settledRequests).toContain(origin);
    } else {
      expect(outcome.accepted).toBe(false);
      if (decision === "replace again")
        expect(outcome).toMatchObject({ controlOutcome: "unknown", schedulePaused: true });
      expect(f.requests.map(({ text }) => text)).toEqual(
        decision === "changed by callback" ? ["Original"] : [],
      );
      expect(read().work[0]).toMatchObject({
        id: admitted.id,
        requestId: oldReplacement,
        input: "Original",
        ...(decision !== "changed after ticket" && { status: "unknown" }),
      });
      expect(read().settledRequests).not.toContain(origin);
      expect((await reopened.scheduleList())[0]?.next ?? null).toBeNull();
    }
    expect(readControlReceipt(f.directory, credential)).toMatchObject({ ack: original });
  },
);

it("replans a pre-write admission race into one queued intent", async () => {
  const f = await fixture("devin");
  f.live({ status: "idle", sendEnabled: true });
  f.send.mockRejectedValueOnce(new Error(REMOTE_ERROR_CODES.sessionBusy));
  const request = {
    operation: "send" as const,
    sessionId: f.sessionId,
    requestId: randomUUID(),
    deviceId: "device-a",
    runtimeBootId: f.queue.bootId,
    expectedRevision: 4,
    experimentalEnabled: true,
    text: "one immutable intent",
    allowQueue: true,
  };
  const result = await admitAcpSend(
    request,
    f.sessionId,
    f.queue,
    true,
    undefined,
    undefined,
    (direct, execute) =>
      admitManagedControl(
        {
          dataDir: f.directory,
          controlSessions: new Map(),
          isSessionObserved: () => false,
          runnerForSession: () => undefined,
        },
        direct,
        antigravityManagedControlSchema,
        execute,
      ),
    (direct, guard) => f.send(direct, guard),
  );
  expect(result).toMatchObject({ accepted: true, completed: false, controlOutcome: "accepted" });
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.queue.list(f.sessionId).data).toMatchObject([{ text: "one immutable intent" }]);
});

it.each([REMOTE_ERROR_CODES.sessionBusy, "stale-or-disabled-control"] as const)(
  "replans a provider-returned %s refusal into one queued intent",
  async (reason) => {
    const f = await fixture("devin");
    f.live({ status: "idle", sendEnabled: true });
    f.send.mockResolvedValueOnce({
      accepted: false,
      completed: false,
      sessionId: f.sessionId,
      requestId: randomUUID(),
      runtimeBootId: f.queue.bootId,
      controlOutcome: "not-dispatched",
      reason,
    });
    const request = {
      operation: "send" as const,
      sessionId: f.sessionId,
      requestId: randomUUID(),
      deviceId: "device-a",
      runtimeBootId: f.queue.bootId,
      expectedRevision: 4,
      experimentalEnabled: true,
      text: `returned ${reason}`,
      allowQueue: true,
    };
    const result = await admitAcpSend(
      request,
      f.sessionId,
      f.queue,
      true,
      undefined,
      undefined,
      (direct, execute) =>
        admitManagedControl(
          {
            dataDir: f.directory,
            controlSessions: new Map(),
            isSessionObserved: () => false,
            runnerForSession: () => undefined,
          },
          direct,
          antigravityManagedControlSchema,
          execute,
        ),
      (direct, guard) => f.send(direct, guard),
    );
    expect(result).toMatchObject({ accepted: true, completed: false, controlOutcome: "accepted" });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.queue.list(f.sessionId).data).toMatchObject([{ text: `returned ${reason}` }]);
  },
);

it("re-reads one revision-only race before queueing the same intent", async () => {
  const f = await fixture("devin");
  f.live({ status: "idle", sendEnabled: true });
  f.send.mockImplementationOnce(async () => {
    f.live({ revision: 5 });
    throw new Error("stale-or-disabled-control");
  });
  const request = {
    operation: "send" as const,
    sessionId: f.sessionId,
    requestId: randomUUID(),
    deviceId: "device-a",
    runtimeBootId: f.queue.bootId,
    expectedRevision: 4,
    experimentalEnabled: true,
    text: "revision race",
    allowQueue: true,
  };
  const result = await admitAcpSend(
    request,
    f.sessionId,
    f.queue,
    true,
    undefined,
    undefined,
    (direct, execute) =>
      admitManagedControl(
        {
          dataDir: f.directory,
          controlSessions: new Map(),
          isSessionObserved: () => false,
          runnerForSession: () => undefined,
        },
        direct,
        antigravityManagedControlSchema,
        execute,
      ),
    (direct, guard) => f.send(direct, guard),
  );
  expect(result).toMatchObject({ accepted: true, completed: false, controlOutcome: "accepted" });
  expect(f.queue.list(f.sessionId).data).toMatchObject([{ text: "revision race" }]);
});

describe("released serial queue evidence", () => {
  it.each(["deepseek-harness", "antigravity"] as const)(
    "honors released %s admission without restoring a withdrawn intention",
    async (agent) => {
      for (const state of ["unchanged", "withdrawn", "independent"] as const) {
        const f = await fixture(agent);
        const origin = randomUUID();
        const ack = persistHistoricalQueue(f, "Released user input", origin, "send");
        const key = f.queue.scope(f.sessionId)!.key;
        const db = openManagedLedger(f.directory, true)!;
        onTestFinished(() => db.close());
        const command = (id: string) =>
          db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(id);
        if (f.mode === "antigravity-acp-managed") {
          // Exercise the live ACP admission encoder too. Old releases persisted its
          // fingerprint but allocated a random v4 and carried no private proof.
          f.live({ status: "running" });
          const request = {
            operation: "send",
            sessionId: f.sessionId,
            deviceId: "device-a",
            requestId: randomUUID(),
            runtimeBootId: f.queue.bootId,
            expectedRevision: 4,
            experimentalEnabled: true,
            text: "Encoding witness",
            allowQueue: true,
          };
          const accepted = await admitAcpSend(
            request,
            f.sessionId,
            f.queue,
            true,
            undefined,
            undefined,
            (direct, apply) =>
              admitManagedControl(
                {
                  dataDir: f.directory,
                  controlSessions: new Map(),
                  isSessionObserved: () => false,
                  runnerForSession: () => undefined,
                },
                direct,
                antigravityManagedControlSchema,
                apply,
              ),
            async () => {
              throw new Error("Unexpected direct write");
            },
          );
          expect(accepted).toMatchObject({ accepted: true });
          const { allowQueue: _allowQueue, ...direct } = request;
          expect(command(request.requestId)?.fingerprint).toBe(
            controlReceiptFingerprint(stableJson(direct)),
          );
          seedSerialQueueFixture(f.queue.stateStore, key, (queue) => {
            queue.work = queue.work.filter(({ id }) => id === ack.queuedSubmission.id);
          });
          f.live({ status: "idle" });
        }
        const withdrawal = randomUUID();
        if (state !== "unchanged") {
          // This is the old stored W envelope: the independently settled ID is
          // durable even though the old receipt does not carry a target field.
          persistScheduledClaimFixture(
            f.directory,
            withdrawal,
            f.sessionId,
            controlReceiptFingerprint(
              claudeCommandFingerprintInput({
                operation: "queue-delete",
                sessionId: f.sessionId,
                requestId: withdrawal,
                deviceId: "device-a",
                expectedRevision: 4,
                experimentalEnabled: true,
                queuedSubmissionId: ack.queuedSubmission.id,
                serialQueueTarget: key,
              }),
            ),
            "device-a",
            {
              operation: "queue-delete",
              workspaceId: "workspace",
              executionMode: f.mode,
              runtimeBootId: f.queue.bootId,
            },
          );
          // Complete the old-format fixture as the released host stored it.
          db.prepare(
            "UPDATE managed_commands SET phase='resolved',result=? WHERE request_id=?",
          ).run(
            JSON.stringify({
              accepted: true,
              completed: true,
              controlOutcome: "accepted",
              requestId: withdrawal,
              sessionId: f.sessionId,
              runtimeBootId: f.queue.bootId,
            }),
            withdrawal,
          );
          seedSerialQueueFixture(f.queue.stateStore, key, (queue) => {
            if (state === "independent") queue.work = [];
            queue.settledRequests.push(origin);
          });
          if (state === "independent")
            expect(await f.control()("queue-add", { text: "Independent new input" })).toMatchObject(
              { accepted: true },
            );
        }
        const prior = command(withdrawal);
        const reopened = f.open("after-old-withdrawal");
        const resume = await f.control(reopened)("queue-resume");
        expect.soft(resume.accepted, state).toBe(state !== "withdrawn");
        const [session] = await reopened.scheduleList();
        if (session?.next) await reopened.schedule(await f.prepare(reopened));
        expect
          .soft(
            f.requests.map(({ requestId, text }) => [requestId, text]),
            state,
          )
          .toEqual(
            state === "withdrawn"
              ? []
              : state === "unchanged"
                ? [[ack.queuedSubmission.requestId, "Released user input"]]
                : [[expect.any(String), "Independent new input"]],
          );
        expect(command(withdrawal)).toEqual(prior);
        if (state === "withdrawn")
          expect(reopened.stateStore.peek(key)!.work[0]).toMatchObject({
            requestId: ack.queuedSubmission.requestId,
            input: "Released user input",
          });
      }
    },
  );

  it.each(
    (["deepseek-harness", "antigravity"] as const).flatMap((agent) =>
      (
        [
          "healthy",
          "revision before listing",
          "fingerprint after ticket",
          "revision after write",
          "fingerprint after write",
        ] as const
      ).map((change) => ({ agent, change })),
    ),
  )("seals $agent's first upgraded attempt: $change", async ({ agent, change }) => {
    const f = await fixture(agent);
    const admission = persistHistoricalQueue(f, "Released user input", randomUUID(), "send");
    const { id, requestId } = admission.queuedSubmission;
    const key = f.queue.scope(f.sessionId)!.key;
    const db = openManagedLedger(f.directory, true)!;
    onTestFinished(() => db.close());
    const row = (id: string) =>
      db
        .prepare("SELECT fingerprint,evidence,result FROM managed_commands WHERE request_id=?")
        .get(id);
    let refusalRequest!: Parameters<typeof scheduledSendFingerprint>[0];
    f.send.mockImplementationOnce(async (request) => {
      refusalRequest = request;
      observeScheduledPreflightRefusal(requestId);
      return {
        requestId,
        sessionId: f.sessionId,
        runtimeBootId: request.runtimeBootId,
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        reason: "unsupported-model",
      };
    });
    const first = await f.queue.schedule(await f.prepare());
    expect(first).toMatchObject({ controlOutcome: "not-dispatched", schedulePaused: true });
    const archived = row(requestId);
    expect(archived?.fingerprint).toBe(scheduledSendFingerprint(refusalRequest, f.mode));
    expect(f.requests).toEqual([]);
    const changeRow = () => {
      if (change.startsWith("revision")) {
        db.prepare(
          "UPDATE managed_commands SET evidence=json_set(evidence,'$.expectedRevision',5) WHERE request_id=?",
        ).run(requestId);
      } else {
        const fingerprint = scheduledSendFingerprint(
          { ...refusalRequest, text: "A different edition" },
          f.mode,
        );
        db.prepare("UPDATE managed_commands SET fingerprint=? WHERE request_id=?").run(
          fingerprint,
          requestId,
        );
      }
    };
    if (change === "revision before listing") changeRow();
    const reopened = f.open("upgraded-reopen");
    const resume = await f.control(reopened)("queue-resume");
    expect(resume.accepted).toBe(change !== "revision before listing");
    if (resume.accepted) {
      const ticket = await f.prepare(reopened);
      if (change === "fingerprint after ticket") changeRow();
      if (change.endsWith("after write")) {
        f.send.mockImplementationOnce(async (request, beforeWrite) =>
          acceptScheduledFixture(f.directory, request, "workspace", f.mode, beforeWrite, () => {
            f.requests.push(request);
            changeRow();
          }),
        );
      }
      const result = await reopened.schedule(ticket);
      expect(result.accepted).toBe(change === "healthy");
    }
    const shouldWrite = change === "healthy" || change.endsWith("after write");
    expect(f.requests.map(({ requestId, text }) => [requestId, text])).toEqual(
      shouldWrite ? [[replacementDispatchId(id, requestId), "Released user input"]] : [],
    );
    expect(reopened.stateStore.peek(key)!.work[0]).toMatchObject({
      requestId: replacementDispatchId(id, requestId),
      input: change === "healthy" ? "" : "Released user input",
    });
    if (change !== "healthy") {
      const after = f.open("after-evidence-loss");
      expect((await after.scheduleList())[0]?.next ?? null).toBeNull();
    }
    expect(JSON.parse(String(archived?.evidence)).queueProofV1).toMatchObject({
      kind: "dispatch",
      itemId: id,
      previousRequestId: admission.requestId,
      editionRequestId: admission.requestId,
    });
  });
});

type PrivateQueueOrigin = "send" | "queue-add";

async function admitPrivateQueue(
  f: Awaited<ReturnType<typeof fixture>>,
  operation: PrivateQueueOrigin,
  input: { requestId?: string; text?: string; input?: unknown[] } = { text: "Original" },
) {
  const request = {
    ...input,
    operation,
    sessionId: f.sessionId,
    requestId: input.requestId ?? randomUUID(),
    deviceId: "device-a",
    runtimeBootId: f.queue.bootId,
    expectedRevision: 4,
    experimentalEnabled: true as const,
  };
  const key = f.queue.scope(f.sessionId)!.key;
  const ack =
    operation === "queue-add"
      ? await f.queue.control(request)
      : await (async () => {
          f.live({ status: "running" });
          try {
            const send = { ...request, operation: "send" as const, allowQueue: true };
            return await f.queue.tryQueueAcpSend(send, controlReceiptFingerprint(stableJson(send)));
          } finally {
            f.live({ status: "idle" });
          }
        })();
  expect(ack?.accepted).toBe(true);
  return {
    key,
    request,
    queued: ack!.queuedSubmission as { id: string; requestId: string },
  };
}

describe("queue private evidence", () => {
  const origins: PrivateQueueOrigin[] = ["send", "queue-add"];
  const mode = "antigravity-acp-managed";

  it.each(
    origins.flatMap((origin) =>
      (
        [
          "current",
          "original rollback",
          "first edit rollback",
          "same text rollback",
          "replacement input",
          "original fingerprint",
          "edit fingerprint",
          "edit revision",
          "missing last edit",
          "missing tail witness",
          "conflicting tail digest",
          "missing predecessor",
          "forked predecessor",
          "orphaned event",
        ] as const
      ).map((change) => ({ origin, change })),
    ),
  )("reconstructs the current $origin edition: $change", async ({ origin, change }) => {
    const f = await fixture("antigravity");
    const { key, request, queued } = await admitPrivateQueue(f, origin);
    const read = () => f.queue.stateStore.peek(key)!;
    const db = openManagedLedger(f.directory, true)!;
    onTestFinished(() => db.close());
    const command = (id: string) =>
      db
        .prepare("SELECT fingerprint,evidence,result FROM managed_commands WHERE request_id=?")
        .get(id);
    const original = structuredClone(read().work[0]!);
    let firstEdition = structuredClone(original);
    const firstText = change === "same text rollback" ? "Second" : "First";
    const edits = [firstText, "Second"].map((text, index) => ({
      operation: "queue-update",
      sessionId: f.sessionId,
      requestId: randomUUID(),
      deviceId: index ? "device-c" : "device-b",
      expectedRevision: index + 5,
      runtimeBootId: f.queue.bootId,
      experimentalEnabled: true,
      queuedSubmissionId: queued.id,
      text,
    }));
    for (const edit of edits) {
      f.live({ revision: edit.expectedRevision });
      expect(await f.queue.control(edit)).toMatchObject({
        accepted: true,
        queuedSubmission: {
          id: queued.id,
          requestId: queued.requestId,
          clientUserMessageId: edit.requestId,
        },
      });
      if (edit === edits[0]) firstEdition = structuredClone(read().work[0]!);
      expect(command(edit.requestId)?.fingerprint).toBe(
        controlReceiptFingerprint(
          claudeCommandFingerprintInput({ ...edit, serialQueueTarget: key }),
        ),
      );
    }
    const latest = edits[1]!;
    if (
      change === "original rollback" ||
      change === "first edit rollback" ||
      change === "same text rollback"
    ) {
      seedSerialQueueFixture(f.queue.stateStore, key, (state) => {
        state.work[0] = change === "original rollback" ? original : firstEdition;
      });
    } else if (change === "replacement input") {
      seedSerialQueueFixture(f.queue.stateStore, key, (state) => {
        state.work[0]!.input = "Replacement only in mutable queue";
      });
    } else if (change === "original fingerprint" || change === "edit fingerprint") {
      const originalWire = {
        ...request,
        ...(origin === "send" && { allowQueue: true }),
        text: "Genuinely encoded different source",
      };
      const fingerprint =
        change === "edit fingerprint"
          ? claudeCommandFingerprintInput({
              ...latest,
              text: "Genuinely encoded different edit",
              serialQueueTarget: key,
            })
          : origin === "send"
            ? stableJson(originalWire)
            : claudeCommandFingerprintInput({ ...originalWire, serialQueueTarget: key });
      db.prepare("UPDATE managed_commands SET fingerprint=? WHERE request_id=?").run(
        controlReceiptFingerprint(fingerprint),
        change === "edit fingerprint" ? latest.requestId : request.requestId,
      );
    } else if (change === "edit revision") {
      db.prepare(
        "UPDATE managed_commands SET evidence=json_set(evidence,'$.expectedRevision',?) WHERE request_id=?",
      ).run(latest.expectedRevision + 1, latest.requestId);
    } else if (change === "missing last edit") {
      db.prepare("DELETE FROM managed_commands WHERE request_id=?").run(latest.requestId);
      seedSerialQueueFixture(f.queue.stateStore, key, (state) => {
        state.work[0] = firstEdition;
      });
    } else if (change === "missing tail witness") {
      db.prepare(
        "UPDATE managed_commands SET evidence=json_remove(evidence,'$.queueTailV1') WHERE request_id=?",
      ).run(request.requestId);
    } else if (change === "conflicting tail digest") {
      expect(
        db
          .prepare(`UPDATE managed_commands SET evidence=json_set(evidence,'$.queueTailV1.digest',?)
        WHERE request_id=?`)
          .run("0".repeat(64), request.requestId).changes,
      ).toBe(1);
    } else if (change === "missing predecessor" || change === "forked predecessor") {
      db.prepare(
        "UPDATE managed_commands SET evidence=json_set(evidence,'$.queueProofV1.previousRequestId',?) WHERE request_id=?",
      ).run(change === "missing predecessor" ? randomUUID() : request.requestId, latest.requestId);
    }

    if (change === "orphaned event")
      expect(
        db
          .prepare(`INSERT INTO managed_commands
       (request_id,session_id,fingerprint,device_id,phase,claim_version,evidence,result)
       SELECT ?,session_id,fingerprint,device_id,'prepared',claim_version,
         json_set(evidence,'$.queueProofV1.previousRequestId',?),NULL
       FROM managed_commands WHERE request_id=?`)
          .run(randomUUID(), randomUUID(), latest.requestId).changes,
      ).toBe(1);

    const reopened = f.open("edition-reopened");
    const control = f.control(reopened);
    const readOriginal = () =>
      readControlReceipt(f.directory, { requestId: request.requestId, deviceId: request.deviceId });
    const originalAck = readOriginal();
    const list = () => reopened.scheduleList();
    const paused = await list();
    expect(paused[0]?.next ?? null).toBe(null);
    const before = structuredClone(read().work);
    const resume = await control("queue-resume");
    await expect.soft(resume).toMatchObject({ accepted: change === "current" });
    if (change === "current") {
      const ticket = await f.prepare(reopened);
      await expect(reopened.schedule(ticket)).resolves.toMatchObject({ accepted: true });
      expect(f.requests).toMatchObject([
        { text: "Second", requestId: queued.requestId, deviceId: "device-a" },
      ]);
      expect(read().work[0]).toMatchObject({ status: "succeeded", input: "" });
      expect(readOriginal()).toEqual(originalAck);
      return;
    }

    const candidate = (await list())[0]?.next;
    expect.soft(candidate ?? null).toBe(null);
    const ticket = await reopened
      .schedule({
        operation: "schedule-prepare",
        sessionId: f.sessionId,
        itemId: queued.id,
        requestId: queued.requestId,
        deviceId: "device-a",
        expectedRevision: latest.expectedRevision,
        runtimeBootId: reopened.bootId,
      })
      .catch(() => undefined);
    expect.soft(ticket?.permitId).toBeUndefined();
    if (ticket?.permitId) {
      await reopened
        .schedule({
          operation: "schedule-dispatch",
          sessionId: f.sessionId,
          itemId: queued.id,
          requestId: queued.requestId,
          deviceId: "device-a",
          expectedRevision: latest.expectedRevision,
          runtimeBootId: reopened.bootId,
          permitId: ticket.permitId,
        })
        .catch(() => undefined);
    }
    expect.soft(f.requests).toEqual([]);
    expect.soft(read().work).toEqual(before);
    expect(readOriginal()).toEqual(originalAck);
  });

  it.each(origins)(
    "keeps personal editing, reordering, withdrawal and resume fenced after a %s source changes",
    async (origin) => {
      const f = await fixture("antigravity");
      const { key, queued } = await admitPrivateQueue(f, origin);
      const control = f.control();
      const added = await control("queue-add", { text: "Independent" });
      const state = () => f.queue.stateStore.peek(key)!;
      await control("queue-pause");
      seedSerialQueueFixture(f.queue.stateStore, key, (pending) => {
        pending.work[0]!.input = "Altered without an edit";
      });
      const original = structuredClone(state());
      const act = [
        ["queue-update", { queuedSubmissionId: queued.id, text: "Proposed edit" }],
        ["queue-reorder", { queuedSubmissionIds: [added.queuedSubmission.id, queued.id] }],
        ["queue-resume", {}],
        ["queue-delete", { queuedSubmissionId: queued.id }],
      ] as const;
      for (const [operation, fields] of act) {
        const result = await control(operation, fields);
        expect
          .soft(result, operation)
          .toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
        expect.soft(state(), operation).toEqual(original);
      }
      expect(f.requests).toEqual([]);
    },
  );

  const attemptCases = [
    { at: "reopen", fault: "none", index: 0 },
    { at: "reopen", fault: "fingerprint", index: 0 },
    { at: "reopen", fault: "revision", index: 0 },
    { at: "reopen", fault: "edition", index: 0 },
    { at: "reopen", fault: "fingerprint", index: 2 },
    { at: "reopen", fault: "revision", index: 2 },
    { at: "reopen", fault: "edition", index: 2 },
    { at: "after ticket", fault: "revision", index: 2 },
    { at: "after write", fault: "fingerprint", index: 2 },
  ] as const;

  it.each(origins.flatMap((origin) => attemptCases.map((probe) => ({ origin, ...probe }))))(
    "checks $origin dispatch hop $index: $fault $at",
    async ({ origin, at, index, fault }) => {
      const f = await fixture("antigravity");
      const { key, queued } = await admitPrivateQueue(f, origin);
      const db = openManagedLedger(f.directory, true)!;
      onTestFinished(() => db.close());
      const command = (id: string) =>
        db
          .prepare(
            "SELECT fingerprint,phase,evidence,result FROM managed_commands WHERE request_id=?",
          )
          .get(id);
      const state = () => f.queue.stateStore.peek(key)!;
      const first = randomUUID();
      const edit = async (
        queue: SerialSessionQueue,
        text: string,
        revision: number,
        requestId = randomUUID(),
      ) => {
        f.live({ revision });
        expect(
          await f.control(queue)("queue-update", {
            requestId,
            deviceId: "device-b",
            text,
            queuedSubmissionId: queued.id,
          }),
        ).toMatchObject({ accepted: true });
      };

      let owner = f.queue;
      await edit(owner, "Edition 1", 5, first);
      const past: unknown[] = [];
      const attempts: ReturnType<typeof queuedSendRequest>[] = [];
      const refuse = async (request: ReturnType<typeof queuedSendRequest>) => {
        attempts.push(request);
        const { requestId, sessionId, runtimeBootId, deviceId, expectedRevision } = request;
        claimManagedCommand(
          f.directory,
          requestId,
          sessionId,
          scheduledSendFingerprint(request, mode),
          deviceId,
          {
            operation: "send",
            workspaceId: "workspace",
            executionMode: mode,
            runtimeBootId,
            expectedRevision,
          },
        );
        const refusal = {
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          reason: "session-busy",
          sessionId,
          requestId,
          runtimeBootId,
        };
        finishManagedCommand(f.directory, requestId, refusal);
        past.push(command(requestId));
        return refusal;
      };
      for (let n = 0; n < 4; n++) {
        if (n === 1) {
          owner = f.open("separate-boot");
          expect(await f.control(owner)("queue-resume")).toMatchObject({ accepted: true });
          await edit(owner, "Edition 2", 6);
        }
        f.send.mockImplementationOnce(refuse);
        const ticket = await f.prepare(owner);
        const result = await owner.schedule(ticket);
        expect(result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
        expect(state().work[0]!.requestId).not.toBe(ticket.requestId);
        // A refusal holds the original draft, though the scheduler may require a resume.
        if (state().paused)
          expect(await f.control(owner)("queue-resume")).toMatchObject({ accepted: true });
      }
      await edit(owner, "Final", 7);
      expect(attempts.map(({ text }) => text)).toEqual([
        "Edition 1",
        "Edition 2",
        "Edition 2",
        "Edition 2",
      ]);
      expect(new Set(attempts.map(({ requestId }) => requestId)).size).toBe(4);
      expect(attempts[0]?.runtimeBootId).not.toBe(attempts[1]?.runtimeBootId);
      expect(f.requests).toEqual([]);
      const disputed = attempts[index]!;
      const corrupt = () => {
        expect(command(disputed.requestId)).toEqual(past[index]);
        if (fault === "fingerprint")
          expect(
            db
              .prepare("UPDATE managed_commands SET fingerprint=? WHERE request_id=?")
              .run(
                scheduledSendFingerprint(
                  { ...disputed, text: "Wrong edition under same wire ID" },
                  mode,
                ),
                disputed.requestId,
              ).changes,
          ).toBe(1);
        else if (fault === "revision")
          expect(
            db
              .prepare(
                "UPDATE managed_commands SET evidence=json_set(evidence,'$.expectedRevision',?) WHERE request_id=?",
              )
              .run(disputed.expectedRevision + 1, disputed.requestId).changes,
          ).toBe(1);
        else if (fault === "edition")
          expect(
            db
              .prepare(
                "UPDATE managed_commands SET evidence=json_set(evidence,'$.queueProofV1.editionRequestId',?) WHERE request_id=?",
              )
              .run(index === 0 ? randomUUID() : first, disputed.requestId).changes,
          ).toBe(1);
      };

      if (at === "reopen" && fault !== "none") corrupt();
      owner = f.open("attempts-reopened");
      const resumed = await f.control(owner)("queue-resume");
      const allow = at !== "reopen" || fault === "none";
      expect.soft(resumed.accepted).toBe(allow);
      const next = (await owner.scheduleList())[0]?.next;
      expect.soft(!!next).toBe(allow);
      if (next) {
        const ticket = await f.prepare(owner);
        if (at === "after ticket") corrupt();
        if (at === "after write")
          f.send.mockImplementationOnce(async (request, mark) => {
            return acceptScheduledFixture(f.directory, request, "workspace", mode, mark, () => {
              f.requests.push(request);
              corrupt();
            });
          });
        await owner.schedule(ticket).catch(() => undefined);
      }

      const sent = fault === "none" || at === "after write";
      expect.soft(f.requests.map(({ text }) => text)).toEqual(sent ? ["Final"] : []);
      expect.soft(state().work[0]?.input).toBe(fault === "none" ? "" : "Final");
      if (fault !== "none") {
        const reopenedAgain = f.open("attempts-reopened-again");
        expect((await reopenedAgain.scheduleList())[0]?.next ?? null).toBe(null);
        expect(state().work[0]?.status).not.toBe("succeeded");
      }
    },
  );

  it.each(
    origins.flatMap((origin) =>
      (["unchanged", "attachment order", "attachment version", "required flag"] as const).map(
        (change) => ({ origin, change }),
      ),
    ),
  )("guards $origin attachment edition: $change", async ({ origin, change }) => {
    const f = await fixture("antigravity");
    const owner = { deviceId: "device-a", sessionId: f.sessionId };
    const store = new AttachmentStore(path.join(f.directory, "attachments"));
    const file = async (name: string) =>
      store.upload(
        (async function* () {
          yield Buffer.from(name);
        })(),
        owner,
        name,
        "text/plain",
        () => {},
      );
    const [first, second] = await Promise.all([file("first.txt"), file("second.txt")]);
    const requestId = randomUUID();
    const input = await store.inputForAgent(
      owner.deviceId,
      f.sessionId,
      [first.id, second.id],
      "Keep both files",
      "acp",
      requestId,
    );
    const { key, queued } = await admitPrivateQueue(f, origin, { requestId, input });
    const read = () => f.queue.stateStore.peek(key)!;
    const healthy = change === "unchanged";
    expect(read().work[0]?.requiresAttachments).toBe(true);
    if (!healthy)
      seedSerialQueueFixture(f.queue.stateStore, key, (state) => {
        const item = state.work[0]!;
        const parts = item.input as Record<string, unknown>[];
        if (change === "attachment order") [parts[1], parts[2]] = [parts[2]!, parts[1]!];
        else if (change === "attachment version") parts[1]!.version = second.version;
        else item.requiresAttachments = false;
      });
    const before = structuredClone(read().work[0]);
    const reopened = f.open("attachment-reopened");
    const resume = await f.control(reopened)("queue-resume");
    expect.soft(resume.accepted).toBe(healthy);
    const next = (await reopened.scheduleList())[0]?.next;
    expect.soft(next?.requestId).toBe(healthy ? queued.requestId : undefined);
    if (!healthy) {
      expect.soft(reopened.stateStore.peek(key)!.work[0]).toEqual(before);
      expect(f.requests).toEqual([]);
      return;
    }
    f.send.mockImplementationOnce(async (request, mark, _policy, _item, _check, attachment) => {
      return acceptScheduledFixture(f.directory, request, "workspace", mode, mark, () => {
        f.requests.push(request);
        attachment!.started("paired-native-turn");
        attachment!.ended("paired-native-turn");
      });
    });
    await expect(reopened.schedule(await f.prepare(reopened))).resolves.toMatchObject({
      accepted: true,
    });
    expect(f.requests).toMatchObject([
      {
        input: [
          { text: "Keep both files" },
          { id: first.id, version: first.version },
          { id: second.id, version: second.version },
        ],
      },
    ]);
    expect(read().work[0]).toMatchObject({
      status: "succeeded",
      input: [
        { id: first.id, version: first.version },
        { id: second.id, version: second.version },
      ],
    });
  });

  it.each(
    origins.flatMap((origin) =>
      (["root", "edit", "tail", "queue row", "withdrawal"] as const).map((write) => ({
        origin,
        write,
      })),
    ),
  )(
    "rolls back the $origin $write write and reopens on the prior edition",
    async ({ origin, write }) => {
      const f = await fixture("antigravity");
      const originId = randomUUID();
      const key = f.queue.scope(f.sessionId)!.key;
      if (write === "queue row") f.queue.stateStore.update(key, () => {});
      const admitted =
        write === "root" || write === "queue row"
          ? undefined
          : await admitPrivateQueue(f, origin, { requestId: originId, text: "Before rejection" });
      const db = openManagedLedger(f.directory, true)!;
      onTestFinished(() => db.close());
      const before = f.queue.stateStore.peek(key);
      const prior = db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(originId);
      const operationId = randomUUID();
      if (write === "tail")
        db.exec(`CREATE TRIGGER fail_queue_proof BEFORE UPDATE OF evidence ON managed_commands
        WHEN old.request_id='${originId}' AND new.evidence<>old.evidence
        BEGIN SELECT RAISE(ABORT,'fixture atomic evidence'); END;`);
      else if (write === "queue row")
        db.exec(`CREATE TRIGGER fail_queue_proof BEFORE UPDATE ON claude_host_states
        WHEN new.session_id='${key}'
        BEGIN SELECT RAISE(ABORT,'fixture atomic evidence'); END;`);
      else
        db.exec(`CREATE TRIGGER fail_queue_proof BEFORE INSERT ON managed_commands
        WHEN new.request_id='${write === "root" ? originId : operationId}'
        BEGIN SELECT RAISE(ABORT,'fixture atomic evidence'); END;`);
      if (admitted) {
        const edit = write !== "withdrawal";
        await expect(
          f.control()(edit ? "queue-update" : "queue-delete", {
            requestId: operationId,
            queuedSubmissionId: admitted.queued.id,
            ...(edit && { text: "Do not publish partial edition" }),
          }),
        ).rejects.toThrow("fixture atomic evidence");
      } else
        await expect(
          admitPrivateQueue(f, origin, { requestId: originId, text: "Atomic root" }),
        ).rejects.toThrow("fixture atomic evidence");
      db.exec("DROP TRIGGER fail_queue_proof");
      expect(f.queue.stateStore.peek(key)).toEqual(before);
      expect(db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(originId)).toEqual(
        prior,
      );
      expect(
        db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(operationId),
      ).toBeUndefined();
      for (const boot of ["first", "second"]) {
        const reopened = f.open(boot);
        expect(reopened.list(f.sessionId).data.map(({ text }) => text)).toEqual(
          admitted ? ["Before rejection"] : [],
        );
      }
      expect(f.requests).toEqual([]);
    },
  );

  it.each(
    origins.flatMap((origin) =>
      (["dispatch row", "dispatch tail"] as const).map((write) => ({ origin, write })),
    ),
  )("withholds native handoff when the $origin $write cannot commit", async ({ origin, write }) => {
    const f = await fixture("antigravity");
    const { key, request, queued } = await admitPrivateQueue(f, origin);
    const ticket = await f.prepare();
    const db = openManagedLedger(f.directory, true)!;
    onTestFinished(() => db.close());
    const row = (id: string) =>
      db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(id);
    const admission = row(request.requestId);
    const change =
      write === "dispatch row"
        ? `INSERT ON managed_commands WHEN new.request_id='${queued.requestId}'`
        : `UPDATE OF evidence ON managed_commands WHEN old.request_id='${request.requestId}'
          AND new.evidence<>old.evidence`;
    db.exec(`CREATE TRIGGER fail_queue_dispatch BEFORE ${change}
      BEGIN SELECT RAISE(ABORT,'fixture atomic dispatch evidence'); END;`);
    try {
      expect(await f.queue.schedule(ticket)).toMatchObject({ accepted: false });
      expect.soft(f.requests).toEqual([]);
    } finally {
      db.exec("DROP TRIGGER fail_queue_dispatch");
    }
    expectQueueAdmission(admission, row(request.requestId));
    expect(row(queued.requestId)).toBeUndefined();
    for (const boot of ["first reboot", "second reboot"]) {
      const reopened = f.open(boot);
      expect(reopened.stateStore.peek(key)?.work[0]).toMatchObject({
        id: queued.id,
        requestId: queued.requestId,
        input: "Original",
      });
      expect((await reopened.scheduleList())[0]?.next ?? null).toBeNull();
    }
  });

  it("does not replace a queue attempt on an unwritten-shaped adapter reply alone", async () => {
    const f = await fixture("antigravity");
    const { key, request, queued } = await admitPrivateQueue(f, "queue-add", {
      text: "Keep without proof",
    });
    const ticket = await f.prepare();
    const db = openManagedLedger(f.directory, true)!;
    onTestFinished(() => db.close());
    const row = (id: string) =>
      db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(id);
    const admission = row(request.requestId);
    f.send.mockResolvedValueOnce({
      requestId: ticket.requestId,
      sessionId: f.sessionId,
      runtimeBootId: f.queue.bootId,
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: "session-busy",
    });

    expect(await f.queue.schedule(ticket)).toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
    });
    expectQueueAdmission(admission, row(request.requestId));
    expect(row(ticket.requestId)).toBeUndefined();
    const reopened = f.open("unattested-refusal-reopened");
    expect(reopened.stateStore.peek(key)?.work[0]).toMatchObject({
      id: queued.id,
      requestId: queued.requestId,
      status: "unknown",
      input: "Keep without proof",
    });
    expect((await reopened.scheduleList())[0]?.next ?? null).toBeNull();
    expect(f.requests).toEqual([]);
  });

  it("replaces a pre-claim refusal only when the provider attests the actual attempt", async () => {
    const f = await fixture("antigravity");
    const { key, request, queued } = await admitPrivateQueue(f, "queue-add", {
      text: "Retry the same intention",
    });
    const ticket = await f.prepare();
    const db = openManagedLedger(f.directory, true)!;
    onTestFinished(() => db.close());
    const row = (id: string) =>
      db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(id);
    const admission = row(request.requestId);
    f.send.mockImplementationOnce(async ({ requestId, sessionId, runtimeBootId }) => {
      expect(requestId).toBe(ticket.requestId);
      expect(row(requestId)).toBeUndefined();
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
    });
    expect(await f.queue.schedule(ticket)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      schedulePaused: true,
    });
    expectQueueAdmission(admission, row(request.requestId), ticket.requestId);
    const replacement = replacementDispatchId(queued.id, ticket.requestId);
    expect(row(replacement)).toBeUndefined();
    expect(JSON.parse(String(row(ticket.requestId)?.evidence))).toMatchObject({
      queueProofV1: { kind: "dispatch", itemId: queued.id, editionRequestId: request.requestId },
    });
    const reopened = f.open("confirmed-preflight-refusal-reopened");
    expect(reopened.stateStore.peek(key)?.work[0]).toMatchObject({
      id: queued.id,
      requestId: replacement,
      input: "Retry the same intention",
    });
    expect((await reopened.scheduleList())[0]?.next ?? null).toBeNull();
    expect(f.requests).toEqual([]);
    expect(await f.control(reopened)("queue-resume")).toMatchObject({ accepted: true });
    const next = await f.prepare(reopened);
    expect(next.requestId).toBe(replacement);
    await expect(reopened.schedule(next)).resolves.toMatchObject({ accepted: true });
    expect(f.requests).toMatchObject([
      { requestId: replacement, text: "Retry the same intention" },
    ]);
  });

  it("keeps version and withdrawal evidence after pruning large receipt fields", async () => {
    const f = await fixture("antigravity");
    const largeText = "synthetic receipt payload ".repeat(250);
    const { key, request, queued } = await admitPrivateQueue(f, "queue-add", {
      text: largeText,
    });
    const editId = randomUUID();
    expect(
      await f.control()("queue-update", {
        requestId: editId,
        deviceId: "device-b",
        queuedSubmissionId: queued.id,
        text: largeText + "edition two",
      }),
    ).toMatchObject({ accepted: true });
    const db = openManagedLedger(f.directory, true)!;
    onTestFinished(() => db.close());
    const retire = (id: string) => {
      const row = () =>
        db.prepare("SELECT evidence,result FROM managed_commands WHERE request_id=?").get(id)!;
      const original = row();
      expect(
        db
          .prepare(`UPDATE managed_commands SET prune_after=1,
          evidence=json_set(evidence,'$.text',?),result=json_set(result,'$.text',?)
          WHERE request_id=?`)
          .run(largeText, largeText, id).changes,
      ).toBe(1);
      expect(pruneManagedCommandReceipts(f.directory)).toBeGreaterThan(0);
      expect(row()).toEqual(original);
    };
    retire(request.requestId);
    retire(editId);
    const reopened = f.open("after-proof-retention");
    expect(await f.control(reopened)("queue-resume")).toMatchObject({ accepted: true });
    const ticket = await f.prepare(reopened);
    await expect(reopened.schedule(ticket)).resolves.toMatchObject({ accepted: true });
    expect(f.requests).toMatchObject([
      { requestId: queued.requestId, text: largeText + "edition two" },
    ]);
    retire(ticket.requestId);

    const discarded = await admitPrivateQueue(f, "queue-add", { text: "Keep withdrawal proof" });
    const snapshot = structuredClone(
      f.queue.stateStore.peek(key)!.work.find(({ id }) => id === discarded.queued.id)!,
    );
    const removal = randomUUID();
    expect(
      await f.control()("queue-delete", {
        requestId: removal,
        queuedSubmissionId: discarded.queued.id,
      }),
    ).toMatchObject({ accepted: true });
    retire(removal);
    seedSerialQueueFixture(f.queue.stateStore, key, (state) => {
      state.work.push(snapshot);
      state.settledRequests = [];
    });
    const afterPrune = f.open("after-withdrawal-retention");
    expect(await f.control(afterPrune)("queue-resume")).toMatchObject({ accepted: false });
    expect((await afterPrune.scheduleList())[0]?.next ?? null).toBeNull();
    expect(f.requests).toHaveLength(1);
  });

  it.each(["unknown text", "attachment"] as const)(
    "does not resurrect a withdrawn %s across reboot or settle a different intention",
    async (category) => {
      const f = await fixture("antigravity");
      const upload = category === "attachment" ? await pinnedUpload(f, "Withdraw file") : undefined;
      const { key, request, queued } = await admitPrivateQueue(
        f,
        "queue-add",
        upload ? { requestId: upload.requestId, input: upload.input } : { text: "Maybe written" },
      );
      const state = () => f.queue.stateStore.peek(key)!;
      let dispatched: ReturnType<typeof queuedSendRequest> | undefined;
      if (!upload) {
        f.send.mockImplementationOnce(async (command, mark) => {
          recordScheduledSendClaim(f, command, "antigravity-acp-managed");
          mark();
          dispatchManagedCommand(f.directory, command.requestId);
          dispatched = command;
          f.requests.push(command);
          throw new Error("fixture missing provider reply");
        });
        expect(await f.queue.schedule(await f.prepare())).toMatchObject({
          controlOutcome: "unknown",
        });
      }
      const old = structuredClone(state().work[0]!);
      const removal = randomUUID();
      expect(
        await f.control()("queue-delete", { requestId: removal, queuedSubmissionId: queued.id }),
      ).toMatchObject({ accepted: true });
      expect(state().work).toEqual([]);
      if (dispatched) {
        const { requestId, sessionId, runtimeBootId } = dispatched;
        finishManagedCommand(f.directory, requestId, {
          requestId,
          sessionId,
          runtimeBootId,
          accepted: true,
          controlOutcome: "accepted",
        });
      }
      const controlReceipt = (id: string) =>
        readControlReceipt(f.directory, { requestId: id, deviceId: request.deviceId });
      const original = f.queue.receipt(controlReceipt(request.requestId));
      const receipt = controlReceipt(removal);
      expect(receipt.status).toBe("accepted");
      expect(original.completionObserved === true).toBe(!!upload);
      if (dispatched)
        expect(controlReceipt(dispatched.requestId)).toMatchObject({ status: "accepted" });
      seedSerialQueueFixture(f.queue.stateStore, key, (current) => {
        current.work.push({ ...old, status: "pending", dispatchedAt: undefined });
        current.settledRequests = [];
      });
      const reopened = f.open("reopened-after-withdrawal");
      expect(await f.control(reopened)("queue-resume")).toMatchObject({ accepted: false });
      expect(
        await f.control(reopened)("queue-delete", { queuedSubmissionId: queued.id }),
      ).toMatchObject({ accepted: false });
      expect((await reopened.scheduleList())[0]?.next ?? null).toBeNull();
      expect(f.requests).toHaveLength(dispatched ? 1 : 0);
      expect(controlReceipt(removal)).toEqual(receipt);
    },
  );

  it.each(origins)(
    "keeps a withdrawn %s one-way when its pre-withdrawal row reappears",
    async (origin) => {
      const f = await fixture("antigravity");
      const { key, request, queued } = await admitPrivateQueue(f, origin);
      const state = () => f.queue.stateStore.peek(key)!;
      const beforeRemoval = structuredClone(state().work[0]!);
      const control = f.control();
      const withdrawal = randomUUID();
      expect(
        await control("queue-delete", { requestId: withdrawal, queuedSubmissionId: queued.id }),
      ).toMatchObject({ accepted: true });
      expect(state().work).toEqual([]);
      const read = (id: string) =>
        readControlReceipt(f.directory, { requestId: id, deviceId: request.deviceId });
      const w = read(withdrawal);
      const initial = read(request.requestId);
      expect(w.status).toBe("accepted");
      expect(initial.ack).not.toHaveProperty("queueProofV1");
      expect(w.ack).not.toHaveProperty("queueProofV1");
      expect(initial.completionObserved).not.toBe(true);
      seedSerialQueueFixture(f.queue.stateStore, key, (queue) => {
        queue.work.push(beforeRemoval);
        queue.settledRequests = [];
      });
      const reopened = f.open("withdrawal-reopened");
      const resume = await f.control(reopened)("queue-resume");
      expect.soft(resume.accepted).toBe(false);
      const next = (await reopened.scheduleList())[0]?.next;
      expect.soft(next ?? null).toBe(null);
      if (next) await reopened.schedule(await f.prepare(reopened));
      expect.soft(f.requests).toEqual([]);
      expect.soft(state().work[0]).toEqual(beforeRemoval);
      expect(read(withdrawal)).toEqual(w);
      expect(read(request.requestId)).toEqual(initial);

      // A separately authorized message may reuse the text after custody has gone.
      seedSerialQueueFixture(f.queue.stateStore, key, (queue) => {
        queue.work = [];
      });
      const independent = await f.control(reopened)("queue-add", { text: "Original" });
      expect(independent.queuedSubmission.id).not.toBe(queued.id);
      await f.control(reopened)("queue-resume");
      await expect(reopened.schedule(await f.prepare(reopened))).resolves.toMatchObject({
        accepted: true,
      });
      expect(f.requests.at(-1)).toMatchObject({
        text: "Original",
        requestId: independent.queuedSubmission.requestId,
      });
    },
  );
});
