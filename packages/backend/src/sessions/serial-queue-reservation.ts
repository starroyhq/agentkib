import type { DatabaseSync } from "node:sqlite";
import {
  REMOTE_ERROR_CODES as codes,
  sessionProviderDeclaration,
} from "@agentkib/runtime-protocol";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
import {
  queuedWorkerTaskRequestId,
  registeredQueuedWorkerTask,
} from "../orchestration-turn-sources";
import {
  queuedLeadReportOrigin,
  retainedLeadGeneration,
  type QueuedLeadReport,
  type QueuedLeadReportAuthority,
} from "../orchestration/queued-lead-report";
import { copyWorkerReportRequestProofInTransaction } from "../worker-report-ledger";
import { stableJson } from "./control-fingerprint";
import { assertQueuedDispatchAttempt, scheduledAcpWriteFacts } from "./serial-queue-dispatch";
import {
  serialQueueExecutionModes,
  serialQueueKey,
  type SerialQueuePreparation,
  type SerialQueueScope,
} from "./serial-queue-requests";
import { queuedClaimRequest, type ScheduledSend } from "./scheduled-send-proof";
import type { PersonalQueueScope } from "./personal-queue-attempt-facts";
import { queueScheduleSubject, registerQueueScheduleAuthority } from "./queue-schedule-commit";
import { transitionAuthority } from "./transition-authority";

const bindQueueSchedulePermit = registerQueueScheduleAuthority();
const reservationBrand = Symbol("serial-queue-reservation");
export type SerialQueueReservation = { readonly [reservationBrand]: true };
type Reserved = {
  scope: SerialQueueScope;
  request: SerialQueuePreparation;
  item: ClaudeHostWork;
  expiresAt: number;
  workerTaskRequestId?: string;
};

export function usesNativeSerialSchedule(scope: SerialQueueScope): boolean {
  return sessionProviderDeclaration(scope.agent)?.connection?.kind === "native-app";
}

export function serialQueueBinding(scope: SerialQueueScope) {
  return { ...scope, executionMode: serialQueueExecutionModes[scope.agent] };
}

export function assertSerialQueueScope(scope: SerialQueueScope): void {
  if (
    !scope.sessionId ||
    !scope.workspaceId ||
    !scope.nativeId ||
    !Object.hasOwn(serialQueueExecutionModes, scope.agent) ||
    scope.key !== serialQueueKey(scope.sessionId, scope)
  )
    throw new Error("invalid-schedule-request");
}

export function serialQueueWorkerTask(
  database: DatabaseSync,
  scope: SerialQueueScope,
  item: ClaudeHostWork,
): string | undefined {
  return item.originRequestId
    ? queuedWorkerTaskRequestId(database, scope.sessionId, item.id, item.originRequestId)
    : undefined;
}

type CustodyRefusal = { kind: "worker" | "report"; returnedReport?: QueuedLeadReport };
const custodyRefusals = new WeakMap<Error, CustodyRefusal>();

function custodyRefused(kind: CustodyRefusal["kind"], returnedReport?: QueuedLeadReport): Error {
  const error = new Error(codes.accessChanged);
  custodyRefusals.set(error, { kind, returnedReport });
  return error;
}

export function serialQueueCustodyRefusal(error: unknown): CustodyRefusal | undefined {
  return error instanceof Error ? custodyRefusals.get(error) : undefined;
}

export function assertSerialQueueWorkerTask(
  database: DatabaseSync,
  scope: SerialQueueScope,
  workerTaskRequestId: string | undefined,
): void {
  if (
    workerTaskRequestId &&
    !registeredQueuedWorkerTask(database, scope.sessionId, workerTaskRequestId)
  )
    throw custodyRefused("worker");
}

export function assertSerialQueueCustody(
  database: DatabaseSync,
  scope: SerialQueueScope,
  item: ClaudeHostWork,
  workerTaskRequestId: string | undefined,
  reports: QueuedLeadReportAuthority | undefined,
  take: boolean,
): string | undefined {
  assertSerialQueueWorkerTask(database, scope, workerTaskRequestId);

  if (
    sessionProviderDeclaration(scope.agent)?.connection?.kind === "plugin-bridge" ||
    !item.originRequestId
  )
    return;
  const origin = queuedLeadReportOrigin(database, scope.sessionId, item.id, item.originRequestId);
  if (origin === undefined) return;
  if (
    origin &&
    retainedLeadGeneration(database, scope.sessionId) === origin.generation &&
    typeof item.input === "string"
  ) {
    const candidate = {
      sessionId: scope.sessionId,
      deviceId: item.deviceId,
      itemId: item.id,
      attemptRequestId: item.requestId,
      originRequestId: item.originRequestId,
      text: item.input,
      ...origin,
    };
    const decision = reports?.check(database, candidate, scope, take) ?? "return";
    if (decision === "send") return item.originRequestId;
    if (decision === "hold") throw new Error(codes.controlOutcomeUnconfirmed);
    if (decision === "return") throw custodyRefused("report", candidate);
  }
  throw custodyRefused("report");
}

/** Persistent claiming precedes this in-memory reservation. Each handoff rechecks the row. */
export class SerialQueueReservations {
  #held = new WeakMap<SerialQueueReservation, Reserved>();

  authorizePreparation(
    database: DatabaseSync,
    request: SerialQueuePreparation,
    scope: SerialQueueScope,
    hostBootId: string,
    item: ClaudeHostWork,
    state: ClaudeHostState,
  ) {
    return authorizeSerialQueuePreparation(database, request, scope, hostBootId, item, state);
  }

  add(
    scope: SerialQueueScope,
    request: SerialQueuePreparation,
    item: ClaudeHostWork,
    workerTaskRequestId: string | undefined,
  ) {
    const reservation: SerialQueueReservation = Object.freeze({ [reservationBrand]: true });
    const expiresAt = Date.now() + 15_000;
    this.#held.set(
      reservation,
      structuredClone({ scope, request, item, expiresAt, workerTaskRequestId }),
    );
    return { reservation, expiresAt };
  }

  release(reservation: SerialQueueReservation): void {
    this.#held.delete(reservation);
  }

  authorizeHandoff(
    database: DatabaseSync,
    state: ClaudeHostState,
    item: ClaudeHostWork,
    reservation: SerialQueueReservation,
    currentScope: SerialQueueScope,
    request: ScheduledSend,
    registrationObserved: boolean,
    reports?: QueuedLeadReportAuthority,
  ) {
    const held = this.#held.get(reservation);
    if (
      !held ||
      held.expiresAt < Date.now() ||
      stableJson(held.scope) !== stableJson(currentScope) ||
      held.request.runtimeBootId !== request.runtimeBootId ||
      held.request.expectedRevision !== request.expectedRevision
    )
      throw new Error("schedule-permit-unavailable");
    assertQueuedDispatchAttempt(item, held.item);
    const target = serialQueueBinding(held.scope);
    const expected = queuedClaimRequest(
      item,
      target.sessionId,
      held.request.runtimeBootId,
      held.request.expectedRevision,
      target.executionMode,
    );
    if (!expected || stableJson(expected) !== stableJson(request))
      throw new Error("stale-schedule-item");
    const origin = assertSerialQueueCustody(
      database,
      currentScope,
      item,
      held.workerTaskRequestId,
      reports,
      true,
    );
    const nativeSchedule = usesNativeSerialSchedule(target);
    const permit = authorizeSerialQueueHandoff(
      database,
      request,
      target,
      registrationObserved,
      state,
      item,
      nativeSchedule,
    );
    // ACP anchors the native echo to this attempt's request ID.
    if (!nativeSchedule && origin && typeof item.input === "string")
      copyWorkerReportRequestProofInTransaction(
        database,
        target.sessionId,
        origin,
        item.requestId,
        item.input,
      );
    return permit;
  }
}

function authorizeSerialQueuePreparation(
  database: DatabaseSync,
  request: SerialQueuePreparation,
  scope: { key: string; sessionId: string; runtimeBootId?: string },
  hostBootId: string,
  item: Readonly<ClaudeHostWork>,
  state: Readonly<ClaudeHostState>,
) {
  const subject = queueScheduleSubject(scope.key, state, item, request);
  const decision = transitionAuthority({
    kind: "queue-prepare",
    inTransaction: database.isTransaction,
    subject,
    requested: stableJson([request.sessionId, request.itemId, request.requestId, request.deviceId]),
    current: stableJson([scope.sessionId, item.id, item.requestId, item.deviceId]),
    bootId: request.runtimeBootId,
    expectedBootId: scope.runtimeBootId ?? hostBootId,
  });
  if (decision.effect !== "allow-prepare") throw new Error("stale-schedule-item");
  return bindQueueSchedulePermit(database, decision.permit);
}

function authorizeSerialQueueHandoff(
  database: DatabaseSync,
  request: ScheduledSend,
  { workspaceId, executionMode, key, nativeId }: PersonalQueueScope & { key: string },
  registrationObserved: boolean,
  state: ClaudeHostState,
  item: ClaudeHostWork,
  nativeSchedule: boolean,
) {
  const { H, G } = nativeSchedule
    ? { H: "P" as const, G: "P" as const }
    : scheduledAcpWriteFacts(
        database,
        request,
        { workspaceId, executionMode, key, nativeId },
        registrationObserved,
        state,
        item,
      );
  const subject = queueScheduleSubject(key, state, item, request);
  const decision = transitionAuthority({
    kind: "queue-handoff",
    subject,
    inTransaction: database.isTransaction,
    H,
    G,
  });
  if (decision.effect !== "allow-handoff") throw new Error(codes.controlOutcomeUnconfirmed);
  return bindQueueSchedulePermit(database, decision.permit);
}
