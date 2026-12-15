import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { bindWorkerReportMessageInTransaction } from "../worker-report-ledger";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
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

export function appendSessionQueueInput(
  state: ClaudeHostState,
  item: Pick<
    ClaudeHostWork,
    "id" | "input" | "requiresAttachments" | "deviceId" | "originRequestId" | "workerReview"
  >,
  storageLimitReason?: string,
) {
  const work: ClaudeHostWork = {
    ...item,
    requestId: randomUUID(),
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
  state.work.push(work);
  return {
    id: work.id,
    requestId: work.requestId,
    clientUserMessageId: work.originRequestId,
    status: "pending" as const,
  };
}

const queueSettingByRefusal = {
  "unsupported-model": "model",
  "unsupported-effort": "effort",
  "unsupported-service-tier": "serviceTier",
  "unsupported-permission-mode": "permissionMode",
} as const;

type QueueSetting = (typeof queueSettingByRefusal)[keyof typeof queueSettingByRefusal];

export type QueuedSettingsSave = {
  previousRevision: number;
  revision: number;
  fields: readonly QueueSetting[];
  quotaGeneration?: object;
};

export function fixesQueuedSetting(reason: unknown, { fields }: QueuedSettingsSave): boolean {
  if (typeof reason !== "string") return false;
  const code = reason.replaceAll("_", "-");
  return (
    Object.hasOwn(queueSettingByRefusal, code) &&
    fields.includes(queueSettingByRefusal[code as keyof typeof queueSettingByRefusal])
  );
}

/** All eligible personal submissions before a FIFO attempt share one retry on the same revision. */
export class PersonalQueueRetry {
  readonly #items = new Set<string>();
  #refused: { reason: unknown } | undefined;

  constructor(
    readonly revision: number,
    private readonly quotaGeneration?: object,
  ) {}

  sameQuota(quotaGeneration: object | undefined): boolean {
    return quotaGeneration === this.quotaGeneration;
  }

  matches(revision: unknown, quotaGeneration: object | undefined): boolean {
    return revision === this.revision && this.sameQuota(quotaGeneration);
  }

  afterSettings(state: ClaudeHostState, saved: QueuedSettingsSave): PersonalQueueRetry | undefined {
    if (
      !saved.quotaGeneration ||
      !this.matches(saved.previousRevision, saved.quotaGeneration) ||
      !this.retained(state)
    )
      return;
    const current = new PersonalQueueRetry(saved.revision, saved.quotaGeneration);
    for (const item of state.work)
      if (this.#items.has(item.id) && active(item)) current.#items.add(item.id);
    if (this.#refused && !fixesQueuedSetting(this.#refused.reason, saved))
      current.#refused = this.#refused;
    return current;
  }

  add(state: ClaudeHostState, itemId: string): void {
    // Editing can replace the origin request receipt while the queue item remains.
    const current = new Set(state.work.filter(active).map((item) => item.id));
    for (const id of this.#items) if (!current.has(id)) this.#items.delete(id);
    if (current.has(itemId)) {
      this.#items.add(itemId);
      this.#refused = undefined;
    }
  }

  suspend(reason: unknown): void {
    this.#refused = { reason };
  }

  active(state: ClaudeHostState | null): boolean {
    return !this.#refused && state?.paused === false && this.retained(state);
  }

  retained(state: ClaudeHostState | null): boolean {
    return state?.work.some((item) => this.#items.has(item.id) && active(item)) === true;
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

export function enqueuePersonalSend(
  database: DatabaseSync,
  state: ClaudeHostState,
  admission: PersonalSendAdmission,
  readInput: () => { input: unknown; requiresAttachments: boolean },
  policy: PersonalSendQueuePolicy,
):
  | { ack: Record<string, unknown>; appended: false }
  | { ack: Record<string, unknown>; appended: true; itemId: string }
  | undefined {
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

  const wasPaused = state.paused && policy.allowsWhilePaused?.(state) === true;
  const unpaused = { ...state, paused: false };
  if (
    (state.paused && !wasPaused) ||
    policy.blocks?.(state) ||
    (!policy.preservePause && claudeScheduleBlocksWork(unpaused, "queue"))
  )
    return;

  const waiting = state.work.filter(
    (item) =>
      item.kind === "queue" &&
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
  if (state.work.filter(active).length >= 100) throw new Error(REMOTE_ERROR_CODES.queueLimit);

  // Queue edits can replace originRequestId. The item ID keeps its admission binding.
  const queuedSubmission = appendSessionQueueInput(
    state,
    { ...readInput(), id: requestId, originRequestId: requestId, deviceId },
    policy.storageLimitReason,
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
  finishControlReceiptInTransaction(database, {
    sessionId,
    requestId,
    deviceId,
    fingerprint,
    evidence: {
      ...receiptEvidence,
      workspaceId,
      expectedRevision,
      runtimeBootId,
      operation: "send",
    },
    result: ack,
  });
  return { ack, appended: true, itemId: queuedSubmission.id };
}

export const pendingQueueReport = (state: ClaudeHostState) =>
  state.work.find(
    (work) => work.kind === "report" && work.status === "pending" && !work.requiresUpgradeResume,
  );

/** A queued send is a FIFO boundary for reports already in this session's schedule. */
export function firstQueueBeforeAutomaticWork(
  database: DatabaseSync,
  sessionId: string,
  state: ClaudeHostState,
  reportsPaused?: (sessionId: string) => boolean,
  workerSessionId = sessionId,
): ClaudeHostWork | undefined {
  const queued = firstClaudeQueueWork(database, workerSessionId, state.work);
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
) {
  // Appending to an earlier batch would let this report overtake the tail.
  const waiting = state.work.filter((work) => work.kind === "report" && active(work)).at(-1);
  if (
    waiting?.status === "pending" &&
    !waiting.independentReport &&
    !independent &&
    waiting.deviceId === deviceId &&
    Boolean(waiting.workerReportIds?.length) === Boolean(reportIds.length) &&
    typeof waiting.input === "string" &&
    waiting.input.length + 2 + text.length < 32_000 &&
    !hasPersonalQueuedSend(database, sessionId, state.work.slice(state.work.indexOf(waiting) + 1))
  ) {
    const input = `${waiting.input}\n\n${text}`;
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
  state.work.push({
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
  });
  bindWorkerReportMessageInTransaction(
    database,
    sessionId,
    { type: "native-message", id: requestId },
    reportIds,
    text,
  );
  return false;
}
