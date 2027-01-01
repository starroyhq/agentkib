import { isDeepStrictEqual } from "node:util";
import { withManagedLedgerReader } from "../managed-ledger";
import {
  combineEffectSources,
  mapEffectRejection,
  withEffectPreparation,
} from "../managed/effect-permission";
import { captureQueuedWorkerEffect } from "../orchestration/worker-effect";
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
import { hasAgyQueuedReport } from "../orchestration/agy-report-custody";
import {
  copyWorkerReportRequestProofInTransaction,
  hasWorkerReportRequest,
} from "../worker-report-ledger";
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
import { queueWorkLifecycle } from "./agy-legacy-queue-hold";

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

type CustodyRefusal = {
  kind: "worker" | "report" | "report-hold" | "lead-paused";
  returnedReport?: QueuedLeadReport;
};
const custodyRefusals = new WeakMap<Error, CustodyRefusal>();

function custodyRefused(kind: CustodyRefusal["kind"], returnedReport?: QueuedLeadReport): Error {
  const error = new Error(
    kind === "report-hold"
      ? codes.controlOutcomeUnconfirmed
      : kind === "lead-paused"
        ? codes.delegationPaused
        : codes.accessChanged,
  );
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
  const verdict = serialQueueReportCustody(database, scope, item, reports, take);
  if (verdict.effect === "ordinary") return;
  if (verdict.effect === "send") return item.originRequestId;
  if (verdict.effect === "hold") throw custodyRefused("report-hold");
  if (verdict.effect === "lead-paused") throw custodyRefused("lead-paused");
  throw custodyRefused("report", verdict.report);
}

export function serialQueueReportBlocked(
  database: DatabaseSync,
  scope: SerialQueueScope,
  item: ClaudeHostWork,
  reports: QueuedLeadReportAuthority | undefined,
): boolean {
  if (scopeUsesDshReportEffect(scope)) {
    const outcome = dshQueuedReportVerdict(database, scope, item, reports);
    return outcome === "hold" || outcome === "lead-paused";
  }
  if (!scopeRequiresReportCustody(scope)) return false;
  const { effect } = serialQueueReportCustody(database, scope, item, reports, false);
  return effect === "hold" || effect === "lead-paused";
}

export function scopeRequiresReportCustody(scope: SerialQueueScope): boolean {
  return serialQueueExecutionModes[scope.agent] === serialQueueExecutionModes.antigravity;
}

export function scopeUsesDshReportEffect(scope: SerialQueueScope): boolean {
  return sessionProviderDeclaration(scope.agent)?.connection?.kind === "plugin-bridge";
}

export function scopeChecksQueuedReports(scope: SerialQueueScope): boolean {
  return scopeRequiresReportCustody(scope) || scopeUsesDshReportEffect(scope);
}

export function assertSerialQueueReportReady(
  database: DatabaseSync,
  scope: SerialQueueScope,
  item: ClaudeHostWork,
  reports: QueuedLeadReportAuthority | undefined,
): void {
  if (!scopeRequiresReportCustody(scope)) return;
  const { effect } = serialQueueReportCustody(database, scope, item, reports, false);
  if (effect === "hold") throw custodyRefused("report-hold");
  if (effect === "lead-paused") throw custodyRefused("lead-paused");
}

export type SerialQueueReportHandoff = {
  authority: QueuedLeadReportAuthority | undefined;
  refused(error: Error): void;
};

/** The mark reserves the attempt. This source still owns the final report handoff. */
export function captureSerialQueueReportEffect(
  dataDir: string,
  scope: SerialQueueScope,
  item: ClaudeHostWork,
  reports: SerialQueueReportHandoff,
  dispatchedAt: () => number | undefined,
) {
  if (!scopeRequiresReportCustody(scope)) return;
  const readOrigin = (database: DatabaseSync) =>
    queuedLeadReportOrigin(database, scope.sessionId, item.id, item.originRequestId);
  const captured = withManagedLedgerReader(
    dataDir,
    (database) => ({ origin: readOrigin(database) }),
    "no-wait",
  );
  if (!captured) throw new Error(codes.receiptUnavailable);
  const { origin } = captured;
  if (origin === undefined) return;
  const authority = reports.authority;
  if (!origin || !authority) throw custodyRefused("report-hold");

  const lanes = new Set(origin.routing.sourceLaneIds);
  if (origin.routing.quitLaneId) lanes.add(origin.routing.quitLaneId);
  const continuity = combineEffectSources(
    captureQueuedWorkerEffect(dataDir, scope.sessionId, ""),
    ...[...lanes].map((lane) => captureQueuedWorkerEffect(dataDir, scope.sessionId, lane)),
  );
  return withEffectPreparation(
    () => {
      if (dispatchedAt() === undefined) return;
      const verdict = withManagedLedgerReader(
        dataDir,
        (database) =>
          serialQueueReportCustody(database, scope, item, authority, false, origin).effect,
        "no-wait",
      );
      if (verdict === "send") return;
      const error = custodyRefused(
        verdict === "lead-paused"
          ? verdict
          : verdict === "return" || verdict === "drop"
            ? "report"
            : "report-hold",
      );
      reports.refused(error);
      throw error;
    },
    mapEffectRejection(continuity, () => new Error("schedule-permit-unavailable")),
  );
}

type DshReportOrigin = NonNullable<ReturnType<typeof queuedLeadReportOrigin>>;

function dshQueuedReportVerdict(
  database: DatabaseSync,
  scope: SerialQueueScope,
  item: ClaudeHostWork,
  reports: QueuedLeadReportAuthority | undefined,
  expected?: DshReportOrigin,
) {
  const { originRequestId } = item;
  const origin = queuedLeadReportOrigin(database, scope.sessionId, item.id, originRequestId);
  if (expected && !isDeepStrictEqual(expected, origin)) return "hold";
  if (origin === undefined)
    return item.workerReportIds?.length ||
      hasWorkerReportRequest(database, scope.sessionId, originRequestId ?? "", item.id)
      ? "hold"
      : "ordinary";
  if (!origin || !originRequestId || typeof item.input !== "string" || !reports) return "hold";
  const verdict = reports.check(
    database,
    {
      ...origin,
      sessionId: scope.sessionId,
      deviceId: item.deviceId,
      itemId: item.id,
      attemptRequestId: item.requestId,
      originRequestId,
      text: item.input,
    },
    scope,
    false,
  );
  if (verdict === "lead-paused") return verdict;
  if (verdict !== "send") return "hold";
  return origin.routing.kind === "lead-briefing" || origin.routing.quitLaneId
    ? "independent"
    : "send";
}

/** Fix the report and the original pause and source-lane generations while reserving the attempt. */
export function captureDshQueuedReportEffect(
  dataDir: string,
  database: DatabaseSync,
  scope: SerialQueueScope,
  item: ClaudeHostWork,
  reports: QueuedLeadReportAuthority | undefined,
) {
  if (!scopeUsesDshReportEffect(scope)) return;
  const selected = structuredClone(item);
  const origin = queuedLeadReportOrigin(database, scope.sessionId, item.id, item.originRequestId);
  const assertCustody = (current: DatabaseSync) => {
    const verdict = dshQueuedReportVerdict(current, scope, selected, reports, origin ?? undefined);
    if (verdict === "lead-paused") throw custodyRefused("lead-paused");
    if (verdict === "hold") throw custodyRefused("report-hold");
    return verdict;
  };
  const kind = assertCustody(database);
  if (kind === "ordinary") return () => {};
  if (!origin) throw custodyRefused("report-hold");

  const continuity =
    kind === "send" &&
    combineEffectSources(
      captureQueuedWorkerEffect(dataDir, scope.sessionId, ""),
      ...Array.from(new Set(origin.routing.sourceLaneIds), (lane) =>
        captureQueuedWorkerEffect(dataDir, scope.sessionId, lane),
      ),
    );
  return withEffectPreparation(
    () => {
      if (!withManagedLedgerReader(dataDir, assertCustody, "no-wait"))
        throw custodyRefused("report-hold");
    },
    continuity
      ? mapEffectRejection(continuity, () => new Error("schedule-permit-unavailable"))
      : undefined,
  );
}

function serialQueueReportCustody(
  database: DatabaseSync,
  scope: SerialQueueScope,
  item: ClaudeHostWork,
  reports: QueuedLeadReportAuthority | undefined,
  take: boolean,
  expectedOrigin?: NonNullable<ReturnType<typeof queuedLeadReportOrigin>>,
): {
  effect: "ordinary" | "send" | "hold" | "drop" | "return" | "lead-paused";
  report?: QueuedLeadReport;
} {
  if (sessionProviderDeclaration(scope.agent)?.connection?.kind === "plugin-bridge")
    return { effect: "ordinary" };
  const { originRequestId } = item;
  const agy = scopeRequiresReportCustody(scope);
  const origin = queuedLeadReportOrigin(database, scope.sessionId, item.id, originRequestId);
  if (expectedOrigin && !isDeepStrictEqual(origin, expectedOrigin)) return { effect: "hold" };
  if (
    origin === undefined &&
    !(
      agy &&
      (item.workerReportIds?.length ||
        hasAgyQueuedReport(database, scope.sessionId, item.id, originRequestId))
    )
  )
    return { effect: "ordinary" };
  if (!origin || !originRequestId || typeof item.input !== "string")
    return { effect: agy ? "hold" : "drop" };
  if (agy && !reports) return { effect: "hold" };
  const candidate = {
    sessionId: scope.sessionId,
    deviceId: item.deviceId,
    itemId: item.id,
    attemptRequestId: item.requestId,
    originRequestId,
    text: item.input,
    ...origin,
  };
  if (retainedLeadGeneration(database, scope.sessionId) !== origin.generation) {
    return {
      effect: agy && reports?.check(database, candidate, scope, false) === "hold" ? "hold" : "drop",
    };
  }
  const effect = reports?.check(database, candidate, scope, take) ?? "return";
  return { effect, report: effect === "return" ? candidate : undefined };
}

/** Persistent claiming precedes this in-memory reservation. Each handoff rechecks the row. */
export class SerialQueueReservations {
  #held = new WeakMap<SerialQueueReservation, Reserved>();

  constructor(
    private readonly hostBootId: string,
    private readonly reports?: () => QueuedLeadReportAuthority | undefined,
  ) {}

  authorizePreparation(
    database: DatabaseSync,
    request: SerialQueuePreparation,
    scope: SerialQueueScope,
    item: ClaudeHostWork,
    state: ClaudeHostState,
  ) {
    assertSerialQueueReportReady(database, scope, item, this.reports?.());
    return authorizeSerialQueuePreparation(database, request, scope, this.hostBootId, item, state);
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
      this.reports?.(),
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
  scope: SerialQueueScope,
  hostBootId: string,
  item: Readonly<ClaudeHostWork>,
  state: Readonly<ClaudeHostState>,
) {
  const subject = queueScheduleSubject(scope.key, state, item, request);
  const decision = transitionAuthority({
    kind: "queue-prepare",
    lifecycle: queueWorkLifecycle(database, state.work, item, serialQueueBinding(scope)),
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
    lifecycle: queueWorkLifecycle(database, state.work, item, {
      workspaceId,
      executionMode,
      key,
      sessionId: request.sessionId,
    }),
    subject,
    inTransaction: database.isTransaction,
    H,
    G,
  });
  if (decision.effect !== "allow-handoff") throw new Error(codes.controlOutcomeUnconfirmed);
  if (nativeSchedule) return bindQueueSchedulePermit(database, decision.permit);
  const frozenRequest = structuredClone(request);
  const itemId = item.id;
  return bindQueueSchedulePermit(database, decision.permit, (before) => {
    const prior = before.work.find(({ id }) => id === itemId);
    if (!prior) return false;
    const facts = scheduledAcpWriteFacts(
      database,
      frozenRequest,
      { workspaceId, executionMode, key, nativeId },
      registrationObserved,
      before,
      prior,
    );
    return facts.H === "P" && facts.G === "P";
  });
}
