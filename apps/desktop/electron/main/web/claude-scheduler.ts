import { randomUUID } from "node:crypto";
import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  parseRemoteErrorCode,
} from "@agentkib/runtime-protocol";
import { scheduleRejection } from "@agentkib/backend/schedule-rejection";
import {
  projectSessionLockEvidence,
  scheduleItemFingerprint,
  type ScheduleResultTrace,
} from "@agentkib/backend/schedule-decision-trace";
import { controlRequestFingerprint } from "@agentkib/backend/control-delivery-trace";
import type { DelegationAuthorizationSource } from "@agentkib/backend/local-runtime-trace";
import { RuntimeRequestError } from "../runtime-host";
import { snapshotField } from "./catalog-stream";
import { CLAUDE_LOCAL_OWNER } from "./local-claude";

export type ScheduleInvalidationSource =
  | "application-quit"
  | Exclude<DelegationAuthorizationSource, "legacy-device-invalidation">;

function scheduleInvalidationRequest(deviceId: string, source: ScheduleInvalidationSource) {
  return {
    operation: "schedule-invalidate",
    deviceId,
    ...(source === "application-quit" ? { quitting: true } : { authorizationSource: source }),
  };
}

function rejectionReason(error: unknown): unknown {
  if (error instanceof RuntimeRequestError) return snapshotField(error.data, "detail");
  return error instanceof Error ? error.message : undefined;
}

const localScheduleDevice = (deviceId: string) =>
  deviceId === CLAUDE_LOCAL_OWNER || deviceId === "desktop-local";

export async function invalidateHostSchedule(
  scheduler: ClaudeHostScheduler | undefined,
  invoke: ((input: unknown) => Promise<unknown>) | undefined,
  deviceId: string,
  source: ScheduleInvalidationSource,
): Promise<void> {
  if (scheduler) return scheduler.invalidate(deviceId, source);
  if (localScheduleDevice(deviceId)) return;
  await invoke?.(scheduleInvalidationRequest(deviceId, source)).catch(() => undefined);
}

export interface ClaudeScheduledSession {
  sessionId: string;
  /** Absent on the existing Claude host path. */
  agent?: "devin" | "antigravity" | "codex" | "deepseek-harness";
  workspaceId: string;
  runtimeBootId: string;
  revision: number;
  paused: boolean;
  /** Durable work can be waiting behind a running turn and have no dispatchable next item. */
  pending?: boolean;
  ownershipBlocked?: boolean;
  hostQueue?: true;
  /**
   * When a continue armed after a usage limit is due (ms since the epoch). The backend resumes
   * the session then, and its continue goes out as scheduled work like any other.
   */
  continueAt?: number | null;
  next: null | {
    itemId: string;
    requestId: string;
    deviceId: string;
    originDeviceId?: string;
    originRequestId?: string;
    retryVersion?: string;
    editedByDeviceId?: string;
    kind: "queue" | "goal" | "report" | "continue";
    requiresAttachments?: boolean;
  };
}

type ScheduleRecovery = {
  operation: "schedule-recover";
  sessionId: string;
  itemId: string;
  deviceId: string;
  requestId: string;
  runtimeBootId: string;
  permitId: string;
  workspaceRefusal?: { isCurrent(): boolean; settled(paused: boolean): void };
};

type ScheduleRetry = {
  attempts: number;
  key: string;
  deviceId: string;
  delay: number;
  retryAt: number;
};
const CLAUDE_SCHEDULE_REQUEST_MS = 20_000;
const SCHEDULE_RETRY_INITIAL_MS = 5_000;
const SCHEDULE_RETRY_MAX_MS = 120_000;
const ACTIVE_SCAN_MS = 1_000;
const IDLE_SCAN_MS = 30_000;
const MIN_SCAN_INTERVAL_MS = 250;

function scheduleRetryKey(session: ClaudeScheduledSession): string {
  // Recovery can rotate requestId and claim/release changes the live revision.
  return JSON.stringify([
    session.runtimeBootId,
    session.workspaceId,
    session.next?.itemId,
    session.next?.deviceId,
    session.next?.originRequestId,
    session.next?.retryVersion,
  ]);
}

export interface ClaudeScheduleAuthority {
  owns(deviceId: string, agent?: ClaudeScheduledSession["agent"]): boolean;
  authorize(session: ClaudeScheduledSession): Promise<void | { restrictNativePolicy: boolean }>;
  hasWaitingUsers?(): boolean;
  trace?(event: ScheduleResultTrace): void;
  reserve(sessionId: string): boolean;
  release(sessionId: string): void;
  /** True once no attachment receipts still need verification. */
  settled(sessionId: string): Promise<boolean | void>;
}

/** A single desktop coordinator serves every transport. The backend never starts an
 * automatic turn without a fresh, device-scoped host authorization. */
export class ClaudeHostScheduler {
  private authorities = new Set<ClaudeScheduleAuthority>();
  private invalidations = new Map<string, { source: ScheduleInvalidationSource }>();
  private pendingPairingEnds = new Map<string, Promise<void> | undefined>();
  private sessions = new Map<string, ClaudeScheduledSession>();
  private pendingRecoveries = new Map<string, ScheduleRecovery>();
  private recoveryChecks = new Set<string>();
  private retries = new Map<string, ScheduleRetry>();
  private changedDevices = new Set<string>();
  private authorizationVersion = 0;
  private changedSessions = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private flight?: Promise<void>;
  private sharedRuntimePrimary?: boolean;
  private wakeRequested = false;
  private lastScanStarted = -Infinity;
  private hasPendingWork = false;
  private nextQuotaAt = Infinity;

  constructor(
    private readonly invoke: (input: unknown) => Promise<unknown>,
    private readonly serialOnly = false,
  ) {}

  setSharedRuntimePrimary(primary: boolean): void {
    const promoted = primary && this.sharedRuntimePrimary === false;
    this.sharedRuntimePrimary = primary;
    if (promoted) this.wake();
  }

  register(authority: ClaudeScheduleAuthority) {
    this.authorities.add(authority);
    if (!this.timer && !this.flight) this.arm(ACTIVE_SCAN_MS);
    return () => {
      this.authorities.delete(authority);
      if (!this.authorities.size) {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.wakeRequested = false;
      }
    };
  }

  authorizationChanged(deviceId?: string): void {
    this.authorizationVersion += 1;
    if (!this.authorities.size) return;
    if (deviceId !== undefined) this.changedDevices.add(deviceId);
    this.wake();
  }

  sessionReleased(sessionId: string): void {
    this.sessionWorkChanged(sessionId);
  }

  sessionWorkChanged(sessionId: string): void {
    if (!this.authorities.size) return;
    this.changedSessions.add(sessionId);
    this.wake();
  }

  wake(): void {
    if (!this.authorities.size || this.wakeRequested) return;
    if (this.flight) {
      this.wakeRequested = true;
      return;
    }
    if (performance.now() < this.lastScanStarted + MIN_SCAN_INTERVAL_MS) {
      this.wakeRequested = true;
      this.arm(0);
    } else void this.tick();
  }

  private arm(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        void this.tick();
      },
      Math.max(delay, Math.ceil(this.lastScanStarted + MIN_SCAN_INTERVAL_MS - performance.now())),
    );
    this.timer.unref();
  }

  private applyRetryChanges(): void {
    for (const id of this.changedSessions) this.retries.delete(id);
    for (const [id, retry] of this.retries)
      if (this.changedDevices.has(retry.deviceId)) this.retries.delete(id);
    this.changedSessions.clear();
    this.changedDevices.clear();
  }

  private deferRetry(session: ClaudeScheduledSession): void {
    if (!session.next) return;
    const key = scheduleRetryKey(session);
    const previous = this.retries.get(session.sessionId);
    const delay =
      previous?.key === key
        ? Math.min(previous.delay * 2, SCHEDULE_RETRY_MAX_MS)
        : SCHEDULE_RETRY_INITIAL_MS;
    this.retries.set(session.sessionId, {
      key,
      delay,
      attempts: previous?.key === key ? previous.attempts + 1 : 1,
      deviceId: session.next.deviceId,
      retryAt: Date.now() + delay,
    });
  }

  /** A pairing change or app quit, never a listener restart or an unsuccessful attempt. */
  async invalidate(deviceId: string, source: ScheduleInvalidationSource): Promise<void> {
    if (localScheduleDevice(deviceId)) return;
    const quitting = source === "application-quit";
    const reason = quitting
      ? "host-stopped"
      : source === "access-downgraded"
        ? "authorization-changed"
        : "authorization-revoked";
    // Advance before the first await: an in-flight prepare can no longer dispatch.
    this.invalidations.set(deviceId, { source });
    if (source === "pairing-ended") await this.notifyPairingEnd(deviceId);
    else await this.invoke(scheduleInvalidationRequest(deviceId, source)).catch(() => undefined);
    for (const session of this.sessions.values()) {
      if (session.next?.deviceId !== deviceId || (quitting && session.agent === "codex")) continue;
      await this.pause(session, reason).catch(() => undefined);
    }
  }

  private notifyPairingEnd(deviceId: string): Promise<void> {
    const inFlight = this.pendingPairingEnds.get(deviceId);
    if (inFlight) return inFlight;
    const notification = this.invoke(scheduleInvalidationRequest(deviceId, "pairing-ended")).then(
      () => {
        this.pendingPairingEnds.delete(deviceId);
      },
      () => {
        // Pairing IDs are never reused. Keep the fence and retry after a reconnect.
        this.pendingPairingEnds.set(deviceId, undefined);
      },
    );
    this.pendingPairingEnds.set(deviceId, notification);
    return notification;
  }

  tick(): Promise<void> {
    // The delegation ledger can be reachable even when the managed session list is not.
    for (const [deviceId, inFlight] of this.pendingPairingEnds)
      if (!inFlight) void this.notifyPairingEnd(deviceId);
    if (this.flight) return this.flight;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.wakeRequested = false;
    this.lastScanStarted = performance.now();
    const started = Date.now();
    this.flight = this.run()
      .catch(() => {
        // A failed scan cannot establish that the queue is empty.
        this.hasPendingWork = true;
      })
      .finally(() => {
        this.flight = undefined;
        if (!this.authorities.size) return;
        if (this.wakeRequested) {
          this.wakeRequested = false;
          this.wake();
          return;
        }
        const interval =
          this.hasPendingWork || this.pendingRecoveries.size || this.pendingPairingEnds.size
            ? ACTIVE_SCAN_MS
            : IDLE_SCAN_MS;
        const now = Date.now();
        this.arm(
          Math.min(
            Math.max(0, started + interval - now),
            Math.max(ACTIVE_SCAN_MS, this.nextQuotaAt - now),
          ),
        );
      });
    return this.flight;
  }

  private async pause(session: ClaudeScheduledSession, reason: string, onlyCurrentItem = false) {
    if (!session.next) return;
    return this.invoke({
      operation: "schedule-pause",
      ...(session.agent === "codex" ? { agent: "codex", itemId: session.next.itemId } : {}),
      ...(session.hostQueue && { hostQueue: true }),
      ...(onlyCurrentItem && {
        itemId: session.next.itemId,
        scheduledRequestId: session.next.requestId,
      }),
      sessionId: session.sessionId,
      deviceId: session.next.deviceId,
      requestId: randomUUID(),
      runtimeBootId: session.runtimeBootId,
      reason,
    });
  }

  private async waitForClaudeSchedule<T>(pending: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(REMOTE_ERROR_CODES.outcomeUnknown)),
            CLAUDE_SCHEDULE_REQUEST_MS,
          );
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async pauseWorkspaceRefusal({
    sessionId,
    itemId,
    requestId,
    deviceId,
    runtimeBootId,
  }: Omit<ScheduleRecovery, "operation" | "permitId" | "workspaceRefusal">): Promise<boolean> {
    try {
      const reply = await this.waitForClaudeSchedule(
        this.invoke({
          operation: "schedule-pause-refusal",
          sessionId,
          itemId,
          requestId,
          deviceId,
          runtimeBootId,
          reason: REMOTE_ERROR_CODES.workspaceNotAuthorized,
        }),
      );
      return snapshotField(reply, "accepted") === true;
    } catch {
      return false;
    }
  }

  private async recover(request: ScheduleRecovery): Promise<void> {
    const id = request.sessionId;
    // A deadline only releases the host's wait. The same raw lookup may still be queued in
    // the provider's session lane, so keep at most one check and accept a late reply from it.
    if (this.recoveryChecks.has(id)) return;
    this.recoveryChecks.add(id);
    const lookup = (async () => {
      const { workspaceRefusal, ...lookupRequest } = request;
      const reply = (await this.invoke(lookupRequest)) as { status?: unknown } | undefined;
      if (
        this.pendingRecoveries.get(id) === request &&
        (reply?.status === "not-dispatched" ||
          reply?.status === "dispatched" ||
          reply?.status === "unknown")
      ) {
        const session = this.sessions.get(id);
        let paused = false;
        if (
          reply.status === "not-dispatched" &&
          session?.runtimeBootId === request.runtimeBootId &&
          session.next?.itemId === request.itemId &&
          session.next.deviceId === request.deviceId
        ) {
          // Recovery has fenced this permit before the host rechecks the original item's identity.
          const refusalCurrent = workspaceRefusal?.isCurrent();
          if (refusalCurrent) paused = await this.pauseWorkspaceRefusal(request);
          if (paused) this.retries.delete(id);
          else {
            // Apply changes already observed before adding the new retry.
            if (refusalCurrent === false) this.applyRetryChanges();
            this.deferRetry(session);
          }
        } else this.retries.delete(id);
        this.pendingRecoveries.delete(id);
        workspaceRefusal?.settled(paused);
      }
    })().finally(() => this.recoveryChecks.delete(id));
    await this.waitForClaudeSchedule(lookup).catch(() => undefined);
  }

  private async run() {
    this.applyRetryChanges();
    // A lost lookup blocks only the original session. A definite non-dispatch backs off
    // before preparing the item again with fresh authorization.
    const blocked = new Set(this.pendingRecoveries.keys());
    const recoveries = [...this.pendingRecoveries.values()].map((request) => this.recover(request));
    try {
      await this.dispatchReady(blocked, recoveries);
    } finally {
      await Promise.all(recoveries);
    }
  }

  private async dispatchReady(blocked: ReadonlySet<string>, recoveries: Promise<void>[]) {
    const result = (await this.invoke({
      operation: "schedule-list",
      ...(this.serialOnly ? { serialOnly: true } : {}),
    })) as {
      sessions?: ClaudeScheduledSession[];
      skipped?: boolean;
      serialQueueUnavailable?: boolean;
    };
    if (!Array.isArray(result?.sessions)) throw new Error("schedule-list-unavailable");
    this.hasPendingWork = result.skipped === true || result.serialQueueUnavailable === true;
    this.nextQuotaAt = Infinity;
    const reported = new Set(result.sessions.map(({ sessionId }) => sessionId));
    for (const [id, session] of this.sessions)
      if (session.agent === "codex" && !reported.has(id)) this.sessions.delete(id);
    for (const session of result.sessions) {
      if (this.serialOnly && session.agent === undefined) continue;
      this.hasPendingWork ||= session.pending === true || session.next !== null;
      if (
        this.sharedRuntimePrimary !== false &&
        session.paused &&
        typeof session.continueAt === "number"
      )
        this.nextQuotaAt = Math.min(this.nextQuotaAt, session.continueAt);
      const previous = this.sessions.get(session.sessionId);
      this.sessions.set(
        session.sessionId,
        session.next ? session : previous ? { ...session, next: previous.next } : session,
      );
      if (blocked.has(session.sessionId)) continue;
      if (session.paused && typeof session.continueAt === "number") {
        if (this.sharedRuntimePrimary === false || Date.now() < session.continueAt) continue;
        // The backend checks again that it is due; the next tick dispatches what it queued.
        await this.invoke({ operation: "schedule-continue", sessionId: session.sessionId }).catch(
          () => undefined,
        );
        continue;
      }
      if (!session.next || session.paused || session.ownershipBlocked) {
        const owner = previous?.next?.deviceId;
        const authority = [...this.authorities].find(
          (entry) => owner && entry.owns(owner, session.agent),
        );
        await authority?.settled(session.sessionId);
        continue;
      }
      const work = session.next;
      const claude = session.agent === undefined;
      const codex = session.agent === "codex" && !session.hostQueue;
      const serial = !claude && !codex;
      const invalidation = this.invalidations.get(work.deviceId);
      // While the pairing-end RPC is outstanding, skip that device and service other queues.
      if (this.pendingPairingEnds.has(work.deviceId)) continue;
      if (codex && invalidation?.source === "application-quit") continue;
      const authority = [...this.authorities].find((entry) =>
        entry.owns(work.deviceId, session.agent),
      );
      if (!authority) {
        // An explicitly ended pairing can have queued work the scheduler has not seen yet.
        // A missing transport alone is not a revocation.
        if (
          invalidation &&
          invalidation.source !== "application-quit" &&
          invalidation.source !== "access-downgraded"
        )
          await this.pause(session, "authorization-revoked");
        continue;
      }
      const retry = this.retries.get(session.sessionId);
      if (retry && retry.key === scheduleRetryKey(session) && Date.now() < retry.retryAt) continue;
      const authorityIsCurrent = () =>
        this.authorities.has(authority) &&
        authority.owns(work.deviceId, session.agent) &&
        invalidation === this.invalidations.get(work.deviceId);
      if (authority.hasWaitingUsers?.() || !authority.reserve(session.sessionId)) continue;
      const started = performance.now();
      const attempt = retry?.key === scheduleRetryKey(session) ? retry.attempts + 1 : 1;
      let phase: ScheduleResultTrace["stage"] = "eligibility";
      let traced = false;
      const trace = (
        result: ScheduleResultTrace["result"],
        reason?: unknown,
        paused?: boolean,
        response?: Record<string, unknown>,
      ) => {
        traced = true;
        if (!authority.trace) return;
        try {
          const lock = projectSessionLockEvidence(response?.scheduleLock);
          const requestFingerprint = controlRequestFingerprint(work.requestId);
          const safeReason = parseRemoteErrorCode(reason);
          authority.trace({
            kind: "schedule-result",
            agent: session.agent ?? "claude-code",
            itemKind: work.kind,
            itemFingerprint: scheduleItemFingerprint(work.itemId),
            ...(requestFingerprint && { requestFingerprint }),
            attempt,
            stage: lock?.stage ?? (response?.scheduleNative === true ? "native" : phase),
            result,
            ...(safeReason && { reason: safeReason }),
            ...(paused !== undefined && { paused }),
            ...(lock && "facts" in lock && { lock: lock.facts }),
            durationMs: performance.now() - started,
          });
        } catch {
          // Diagnostics do not affect permits, retries or the request outcome.
        }
      };
      let dispatched = false;
      let preparedCodex = false;
      let recovery: ScheduleRecovery | undefined;
      let checkingAuthorization = false;
      let checkedAuthorizationVersion = this.authorizationVersion;
      const authorize = async () => {
        checkingAuthorization = true;
        checkedAuthorizationVersion = this.authorizationVersion;
        const verified = await authority.authorize(session);
        checkingAuthorization = false;
        return verified;
      };
      const deferPreparation = async (reason: unknown): Promise<boolean | undefined> => {
        if (!authorityIsCurrent()) return;
        const rejection = scheduleRejection(reason, REMOTE_CONTROL_OUTCOMES.notDispatched);
        let paused = !preparedCodex && rejection === "transient" ? false : undefined;
        if (preparedCodex)
          await this.pause(session, "authorization-or-prepare-failed").catch(() => undefined);
        else if (serial && rejection === "user-action") {
          const result = await this.pause(session, String(reason), true).catch(() => undefined);
          if (snapshotField(result, "schedulePaused") === true) paused = true;
        }
        this.deferRetry(session);
        return paused;
      };
      const recoverDispatch = (request: ScheduleRecovery) => {
        this.pendingRecoveries.set(request.sessionId, request);
        recoveries.push(this.recover(request));
      };
      try {
        await authorize();
        if (!authorityIsCurrent()) continue;
        const prepared = (await this.invoke({
          operation: "schedule-prepare",
          ...(session.agent === "codex" ? { agent: "codex" } : {}),
          ...(session.hostQueue && { hostQueue: true }),
          sessionId: session.sessionId,
          itemId: work.itemId,
          deviceId: work.deviceId,
          requestId: work.requestId,
          expectedRevision: session.revision,
          runtimeBootId: session.runtimeBootId,
        })) as Record<string, unknown> | undefined;
        if (prepared?.accepted !== true || typeof prepared.permitId !== "string") {
          const reason = prepared?.reason ?? prepared?.error;
          const paused = await deferPreparation(reason);
          trace(
            scheduleRejection(reason, REMOTE_CONTROL_OUTCOMES.notDispatched),
            reason,
            paused,
            prepared,
          );
          continue;
        }
        preparedCodex = codex;
        if (claude)
          recovery = {
            operation: "schedule-recover",
            sessionId: session.sessionId,
            itemId: work.itemId,
            deviceId: work.deviceId,
            requestId: work.requestId,
            runtimeBootId: session.runtimeBootId,
            permitId: prepared.permitId,
          };
        if (!authorityIsCurrent()) continue;
        phase = "pre-send";
        const verified = await authorize();
        if (!authorityIsCurrent()) continue;
        dispatched = true;
        const dispatch = this.invoke({
          operation: "schedule-dispatch",
          ...(session.agent === "codex" ? { agent: "codex" } : {}),
          ...(session.hostQueue && { hostQueue: true }),
          sessionId: session.sessionId,
          itemId: work.itemId,
          deviceId: work.deviceId,
          requestId: work.requestId,
          expectedRevision: prepared.expectedRevision,
          runtimeBootId: prepared.runtimeBootId,
          permitId: prepared.permitId,
          ...((session.agent === "codex" || verified) && {
            restrictNativePolicy: verified?.restrictNativePolicy !== false,
          }),
        });
        const outcome = (await (recovery ? this.waitForClaudeSchedule(dispatch) : dispatch)) as
          | Record<string, unknown>
          | undefined;
        if (outcome?.accepted !== true || outcome.controlOutcome === "unknown") {
          const reason = outcome?.reason ?? outcome?.error;
          const rejection = scheduleRejection(reason, outcome?.controlOutcome);
          let paused =
            typeof outcome?.schedulePaused === "boolean" ? outcome.schedulePaused : undefined;
          if (
            rejection !== "unknown" &&
            (reason === REMOTE_ERROR_CODES.workerRemoved ||
              (serial &&
                ((reason === REMOTE_ERROR_CODES.accessChanged && outcome?.completed === true) ||
                  (reason === REMOTE_ERROR_CODES.delegationPaused && paused === false))))
          ) {
            trace(rejection, reason, paused, outcome);
            continue;
          }
          if (recovery) recoverDispatch(recovery);
          else if (rejection !== "unknown") {
            if (serial) {
              const changed = await deferPreparation(reason);
              paused = paused ?? changed;
            } else this.deferRetry(session);
          } else if (authorityIsCurrent())
            await this.pause(session, "scheduled-dispatch-unconfirmed");
          trace(rejection, reason, paused, outcome);
        } else {
          this.retries.delete(session.sessionId);
          trace("accepted", undefined, false, outcome);
        }
      } catch (error) {
        const reason = rejectionReason(error);
        const workspaceRefusal =
          claude && checkingAuthorization && reason === REMOTE_ERROR_CODES.workspaceNotAuthorized;
        const workspaceRefusalIsCurrent = () =>
          checkedAuthorizationVersion === this.authorizationVersion && authorityIsCurrent();
        // A replacement desktop owns an unsent permit's expiry. Once dispatch was attempted,
        // the original request still needs a receipt lookup.
        if (recovery && (dispatched || authorityIsCurrent())) {
          if (workspaceRefusal) {
            // This attempt's trace belongs to recovery, including a late reply.
            traced = true;
            recovery.workspaceRefusal = {
              isCurrent: workspaceRefusalIsCurrent,
              settled: (paused) =>
                trace(
                  scheduleRejection(reason, REMOTE_CONTROL_OUTCOMES.notDispatched),
                  reason,
                  paused,
                ),
            };
          } else {
            trace(
              dispatched
                ? "unknown"
                : scheduleRejection(reason, REMOTE_CONTROL_OUTCOMES.notDispatched),
              reason,
            );
          }
          recoverDispatch(recovery);
          continue;
        }
        if (!authorityIsCurrent()) continue;
        if (!dispatched) {
          const workspacePaused =
            workspaceRefusal &&
            workspaceRefusalIsCurrent() &&
            (await this.pauseWorkspaceRefusal({
              sessionId: session.sessionId,
              runtimeBootId: session.runtimeBootId,
              itemId: work.itemId,
              requestId: work.requestId,
              deviceId: work.deviceId,
            }));
          const paused = workspacePaused ? true : await deferPreparation(reason);
          trace(scheduleRejection(reason, REMOTE_CONTROL_OUTCOMES.notDispatched), reason, paused);
          continue;
        }
        // Fence this session's permit without revoking the device.
        await this.pause(session, "scheduled-outcome-unknown").catch(() => undefined);
        trace("unknown", reason);
      } finally {
        if (!traced) trace("transient", REMOTE_ERROR_CODES.authorizationChanged);
        authority.release(session.sessionId);
        await authority.settled(session.sessionId);
      }
    }
    if (this.serialOnly) return;
    // The runtime can omit empty Claude queues. Previously observed attachment
    // receipts still need their own verification after the queue drops out.
    for (const [id, session] of this.sessions) {
      const previous = session.next;
      if (reported.has(id) || blocked.has(id) || session.agent || !previous?.requiresAttachments)
        continue;
      const authority = [...this.authorities].find((entry) => entry.owns(previous.deviceId));
      if ((await authority?.settled(id)) === true) this.sessions.delete(id);
    }
  }
}
