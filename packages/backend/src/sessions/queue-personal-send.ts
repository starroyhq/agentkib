import { queueAttemptOwned, queueIdsAvailable } from "./queue-evidence-snapshot";
import { stageEffectPermission } from "../managed/managed-write-epoch";
import type { EffectSourceCheck } from "../managed/effect-permission";
import { abortQueueWriteAction, beginQueueWriteAction } from "./queue-write-action";
import {
  privateQueueFirstAttempt,
  queueRootEvidence,
  usesQueuePrivateEvidence,
} from "./queue-private-evidence";
import { consumeTransitionPermit, transitionAuthority } from "./transition-authority";
import { stableJson } from "./control-fingerprint";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  bindWorkerReportMessageInTransaction,
  workerReportAllowsMergeInTransaction,
} from "../worker-report-ledger";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
import { heldAgyDraftIds, type HeldAgyQueueScope } from "./agy-legacy-queue-hold";
import { active, claudeScheduleBlocksWork } from "../agents/claude/claude-schedule-recovery";
import {
  firstClaudeQueueWork,
  pausedClaudeWorkerItems,
} from "../agents/claude/claude-worker-delegation";
import {
  finishControlReceiptInTransaction,
  replayControlReceiptInTransaction,
} from "./control-receipts";

type PersonalSendReceiptEvidence = {
  executionMode: "claude-managed" | "dsh-follower" | "devin-print" | "antigravity-acp-managed";
  historyInputHash?: string;
  publicInputHash?: string;
};

export type PersonalSendAdmission = {
  sessionId: string;
  deviceId: string;
  requestId: string;
  fingerprint: string;
  runtimeBootId: string;
  workspaceId: string;
  expectedRevision: number;
  receiptEvidence: PersonalSendReceiptEvidence;
};

export type PersonalSendQueuePolicy = {
  preservePause?: true;
  allowsWhilePaused?: (state: ClaudeHostState) => boolean;
  blocks?: (state: ClaudeHostState) => boolean;
  requiresQueue?: (unpaused: ClaudeHostState, sessionId: string, wasPaused: boolean) => boolean;
  storageLimitReason?: string;
  archived?(database: DatabaseSync, state: ClaudeHostState): ReadonlySet<string>;
  afterQueue?: (state: ClaudeHostState, wasPaused: boolean, database: DatabaseSync) => void;
};

/** Binding already validated by the sending provider, before admitting its native operation. */
export function personalSendAdmission(
  value: Record<string, unknown>,
  fingerprint: string,
  workspaceId: string,
  executionMode: PersonalSendReceiptEvidence["executionMode"],
): PersonalSendAdmission {
  return {
    sessionId: String(value.sessionId),
    deviceId: String(value.deviceId),
    requestId: String(value.requestId),
    runtimeBootId: String(value.runtimeBootId),
    expectedRevision: Number(value.expectedRevision),
    workspaceId,
    fingerprint,
    receiptEvidence: {
      executionMode,
      ...(typeof value.historyInputHash === "string" && {
        historyInputHash: value.historyInputHash,
      }),
      ...(typeof value.publicInputHash === "string" && { publicInputHash: value.publicInputHash }),
    },
  };
}

type QueueInsertionScope = {
  sessionId: string;
  runtimeBootId: string;
  currentRuntimeBootId: string;
  expectedRevision: number;
};

export function appendSessionQueueInput(
  state: ClaudeHostState,
  database: DatabaseSync,
  scope: QueueInsertionScope,
  item: Pick<
    ClaudeHostWork,
    "id" | "input" | "requiresAttachments" | "deviceId" | "workerReview"
  > & {
    originRequestId: string;
  },
  {
    storageLimitReason,
    attemptId = randomUUID(),
    source,
  }: {
    storageLimitReason?: string;
    attemptId?: string;
    source?: EffectSourceCheck;
  } = {},
) {
  const work: ClaudeHostWork = {
    ...item,
    requestId: attemptId,
    originDeviceId: item.deviceId,
    kind: "queue",
    status: "pending",
    createdAt: new Date().toISOString(),
    report: null,
    usage: null,
  };
  if (
    storageLimitReason &&
    Buffer.byteLength(JSON.stringify(state.work)) + Buffer.byteLength(JSON.stringify(work)) >
      64 * 1024 * 1024
  )
    throw new Error(storageLimitReason);
  if (
    !authorizeQueueInsertion(database, state, scope, work, work.id === work.originRequestId, source)
  )
    throw new Error(REMOTE_ERROR_CODES.invalidInput);
  state.work.push(work);
  return {
    id: work.id,
    requestId: work.requestId,
    clientUserMessageId: work.originRequestId,
    status: "pending" as const,
  };
}

export function authorizeQueueInsertion(
  database: DatabaseSync,
  state: ClaudeHostState,
  scope: QueueInsertionScope,
  proposed: ClaudeHostWork,
  itemIsOrigin = false,
  source?: EffectSourceCheck,
): boolean {
  const ids = [
    proposed.id,
    proposed.requestId,
    ...(itemIsOrigin ? [] : [proposed.originRequestId!]),
  ];
  const subject = stableJson([scope, state.bootId, state.revision, proposed]);
  const decision = transitionAuthority({
    kind: "queue-admission",
    subject,
    runtimeBootId: scope.runtimeBootId,
    currentRuntimeBootId: scope.currentRuntimeBootId,
    identifiersAvailable:
      proposed.originRequestId !== undefined &&
      (!itemIsOrigin || proposed.id === proposed.originRequestId) &&
      !state.work.some(({ id, requestId }) => ids.includes(id) || ids.includes(requestId)) &&
      queueIdsAvailable(database, ids),
  });
  if (decision.effect !== "allow-admit") return false;
  consumeTransitionPermit(decision.permit, "admit", subject, ["queue:item:insert"]);
  if (source) stageEffectPermission(database, source);
  return true;
}

/** All eligible personal submissions before a FIFO attempt share one retry on the same revision. */
export class PersonalQueueRetry {
  readonly #items = new Set<string>();

  constructor(readonly revision: number) {}

  add(state: ClaudeHostState, itemId: string): void {
    // Editing can replace the origin request receipt while the queue item remains.
    const current = new Set(state.work.filter(active).map((item) => item.id));
    for (const id of this.#items) if (!current.has(id)) this.#items.delete(id);
    if (current.has(itemId)) this.#items.add(itemId);
  }

  active(state: ClaudeHostState | null): boolean {
    return (
      !!state &&
      !state.paused &&
      state.work.some((item) => this.#items.has(item.id) && active(item))
    );
  }
}

export function hasEligibleQueueWork(
  database: DatabaseSync,
  sessionId: string,
  work: readonly ClaudeHostWork[],
) {
  const held = pausedClaudeWorkerItems(database, sessionId, work);
  return work.some((item) => !held.has(item.id));
}

type PersonalSendQueueResult =
  | { ack: Record<string, unknown>; appended: false }
  | { ack: Record<string, unknown>; appended: true; itemId: string };

/* write-port: personal-send-queue-append */
export function enqueuePersonalSend(
  database: DatabaseSync,
  state: ClaudeHostState,
  admission: PersonalSendAdmission,
  readInput: (database: DatabaseSync) => { input: unknown; requiresAttachments: boolean },
  policy: PersonalSendQueuePolicy,
  currentRuntimeBootId: string,
  queueKey?: string,
): PersonalSendQueueResult | undefined {
  const {
    sessionId,
    requestId,
    deviceId,
    runtimeBootId,
    fingerprint,
    receiptEvidence,
    workspaceId,
    expectedRevision,
  } = admission;
  const previous = replayControlReceiptInTransaction(database, requestId, fingerprint, false);
  if (previous) return { ack: previous, appended: false };
  if (queueAttemptOwned(database, requestId)) throw new Error(REMOTE_ERROR_CODES.invalidInput);

  const wasPaused = state.paused && policy.allowsWhilePaused?.(state) === true;
  const unpaused = { ...state, paused: false };
  if (
    (state.paused && !wasPaused) ||
    policy.blocks?.(state) ||
    (!policy.preservePause && claudeScheduleBlocksWork(unpaused, "queue"))
  )
    return;

  const archived = policy.archived?.(database, state);
  const waiting = state.work.filter(
    (item) =>
      item.kind === "queue" &&
      !archived?.has(item.id) &&
      (item.status === "pending" || item.status === "claimed") &&
      !item.requiresUpgradeResume,
  );
  if (
    !policy.requiresQueue?.(unpaused, sessionId, wasPaused) &&
    !hasEligibleQueueWork(database, sessionId, waiting)
  )
    return;
  if (state.work.some(({ id }) => id === requestId))
    throw new Error(REMOTE_ERROR_CODES.invalidInput);
  if (state.work.filter((item) => active(item) && !archived?.has(item.id)).length >= 100)
    throw new Error(REMOTE_ERROR_CODES.queueLimit);

  if (queueKey) beginQueueWriteAction(database, queueKey, requestId);
  try {
    const prove = usesQueuePrivateEvidence(receiptEvidence.executionMode);
    const attemptId = prove ? privateQueueFirstAttempt(requestId, requestId) : randomUUID();
    // Queue edits can replace originRequestId. The item ID keeps its admission binding.
    const item = { ...readInput(database), id: requestId, originRequestId: requestId, deviceId };
    const queuedSubmission = appendSessionQueueInput(
      state,
      database,
      { sessionId, runtimeBootId, currentRuntimeBootId, expectedRevision },
      // Keep the admitted input independent of the mutable queue draft.
      { ...item, input: structuredClone(item.input) },
      { storageLimitReason: policy.storageLimitReason, attemptId },
    );
    policy.afterQueue?.(state, wasPaused, database);
    state.revision++;

    const ack = {
      accepted: true,
      completed: false,
      controlOutcome: "accepted",
      status: "queued",
      sessionId,
      requestId,
      runtimeBootId,
      queuedSubmission,
    };
    const evidence = {
      ...receiptEvidence,
      workspaceId,
      expectedRevision,
      runtimeBootId,
      operation: "send",
    };
    const envelope = {
      sessionId,
      requestId,
      deviceId,
      fingerprint,
      workspaceId,
      executionMode: receiptEvidence.executionMode,
      evidence,
    };
    finishControlReceiptInTransaction(
      database,
      {
        ...envelope,
        evidence: prove
          ? { ...evidence, ...queueRootEvidence(envelope, item, attemptId) }
          : evidence,
        result: ack,
      },
      "command",
      { queueKey },
    );
    return { ack, appended: true, itemId: queuedSubmission.id };
  } catch (error) {
    if (queueKey) abortQueueWriteAction(database, queueKey);
    throw error;
  }
}

export const pendingQueueReport = (state: ClaudeHostState) =>
  state.work.find(
    (work) => work.kind === "report" && work.status === "pending" && !work.requiresUpgradeResume,
  );

/** A queued send is a FIFO boundary for reports already in this session's schedule. */
export type QueueSelection = { key: string; scope?: HeldAgyQueueScope };

export function firstQueueBeforeAutomaticWork(
  database: DatabaseSync,
  sessionId: string,
  state: ClaudeHostState,
  reportsPaused?: (sessionId: string) => boolean,
  workerSessionId = sessionId,
  scope?: HeldAgyQueueScope,
): ClaudeHostWork | undefined {
  const held = scope && heldAgyDraftIds(database, state.work, state.work, scope);
  const eligible = held && ((item: ClaudeHostWork) => !held.has(item.id));
  const queued = firstClaudeQueueWork(database, workerSessionId, state.work, eligible);
  if (!queued?.originRequestId || claudeScheduleBlocksWork(state, "report")) return queued;
  const report = pendingQueueReport(state);
  if (!report || state.work.indexOf(report) > state.work.indexOf(queued)) return queued;
  return hasPersonalQueuedSend(database, sessionId, [queued]) && !reportsPaused?.(sessionId)
    ? report
    : queued;
}

export function hasPersonalQueuedSend(
  database: DatabaseSync,
  sessionId: string,
  work: readonly ClaudeHostWork[],
): boolean {
  const candidates = work.filter((item) => item.kind === "queue" && active(item));
  if (candidates.length === 0) return false;
  return !!database
    .prepare(`
      SELECT 1 FROM managed_commands
      WHERE request_id IN (SELECT value FROM json_each(?)) AND session_id=? AND phase='resolved'
        AND json_extract(evidence, '$.operation')='send'
        AND json_extract(result, '$.queuedSubmission.id')=request_id
      LIMIT 1
    `)
    .get(JSON.stringify(candidates.map(({ id }) => id)), sessionId);
}

export function enqueueLeadReport(
  state: ClaudeHostState,
  database: DatabaseSync,
  sessionId: string,
  deviceId: string,
  text: string,
  reportIds: readonly string[],
  sourceId?: string,
  independent?: true,
  standalone?: true,
  source?: EffectSourceCheck,
) {
  // Appending to an earlier batch would let this report overtake the tail.
  const waiting = state.work.filter((work) => work.kind === "report" && active(work)).at(-1);
  if (
    waiting?.status === "pending" &&
    !waiting.independentReport &&
    !independent &&
    !standalone &&
    waiting.deviceId === deviceId &&
    Boolean(waiting.workerReportIds?.length) === Boolean(reportIds.length) &&
    typeof waiting.input === "string" &&
    waiting.input.length + 2 + text.length < 32_000 &&
    workerReportAllowsMergeInTransaction(database, sessionId, reportIds, text) &&
    workerReportAllowsMergeInTransaction(
      database,
      sessionId,
      waiting.workerReportIds ?? [],
      waiting.input,
    ) &&
    !hasPersonalQueuedSend(database, sessionId, state.work.slice(state.work.indexOf(waiting) + 1))
  ) {
    const input = `${waiting.input}\n\n${text}`;
    if (source) stageEffectPermission(database, source);
    waiting.input = input;
    if (waiting.workerReportIds?.length && reportIds.length) {
      waiting.workerReportIds = [...waiting.workerReportIds, ...reportIds];
      bindWorkerReportMessageInTransaction(
        database,
        sessionId,
        { type: "native-message", id: waiting.requestId },
        waiting.workerReportIds,
        input,
      );
    }
    return true;
  }
  const requestId = randomUUID();
  const work: ClaudeHostWork = {
    id: sourceId ?? randomUUID(),
    requestId,
    deviceId,
    originDeviceId: deviceId,
    kind: "report",
    status: "pending",
    input: text,
    requiresAttachments: false,
    createdAt: new Date().toISOString(),
    report: null,
    usage: null,
    ...(reportIds.length ? { workerReportIds: [...reportIds] } : {}),
    ...(independent && { independentReport: independent }),
  };
  if (source) stageEffectPermission(database, source);
  state.work.push(work);
  bindWorkerReportMessageInTransaction(
    database,
    sessionId,
    { type: "native-message", id: requestId },
    reportIds,
    text,
  );
  return false;
}
