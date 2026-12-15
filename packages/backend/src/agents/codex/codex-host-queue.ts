import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { LeadReportDispatch } from "../../message-lead-reports";
import { codexServerVersion } from "./codex-runtime-preflight";
import { managedControlSchema } from "../../sessions/control-admission";
import { readManagedRecord } from "../../managed-ledger";
import { managedRecordSchema } from "./managed-session-catalog";
import type { CodexAppServerSession } from "./codex-app-server";
import type { ManagedCodexEventBridge } from "./managed-codex-event-bridge";
import type { ManagedRecord } from "./managed-records";
import { persistIdleCodexRetirement } from "./idle-retirement";
import { managedTurnSettings } from "./managed-policy";
import { dispatchCodexHostQueue, reconcileCodexHostQueue } from "./codex-host-queue-native";
import {
  codexHostQueueSettingsMatch,
  ensureCodexHostQueueSettings,
} from "./codex-host-queue-settings";
import { SerialSessionQueue } from "../../sessions/serial-session-queue";
import type { SerialQueueTarget } from "../../sessions/serial-session-queue";
import type { CodexUsageLimits } from "./usage-limits";

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function readCodexHostQueueRecord(dataDir: string, id: string) {
  const stored = readManagedRecord(dataDir, id);
  const record = stored && managedRecordSchema.parse(stored);
  return record?.native_id && !record.archived && !record.released ? record : undefined;
}

function codexHostQueueMode(version: string | null, queueVerified: boolean | null) {
  if (version === "0.147.0" && queueVerified === false) return "no-native-queue";
  const minor = /^0\.(\d+)\.0$/.exec(version ?? "")?.[1];
  if (minor && Number(minor) >= 148 && Number(minor) <= 167 && queueVerified === true)
    return "native-atomic";
  return null;
}

export function hostQueueMode(runner: {
  session: CodexAppServerSession;
  queueVerified: boolean | null;
}) {
  return codexHostQueueMode(codexServerVersion(runner.session.userAgent), runner.queueVerified);
}

type Target = SerialQueueTarget & { agent: "codex"; enabled: boolean };
type Options = NonNullable<ConstructorParameters<typeof SerialSessionQueue>[7]>;
type QueueRequest = Record<string, unknown> & { sessionId: string };
type NativeQueue = { data: Record<string, unknown>[]; complete: boolean };

function visibleNativeRows(native: NativeQueue, hosted: readonly { requestId: string }[]) {
  const attempts = new Set(hosted.map(({ requestId }) => requestId));
  return native.data.filter(
    (item) =>
      typeof item.clientUserMessageId !== "string" || !attempts.has(item.clientUserMessageId),
  );
}
const writes = new Set([
  "queue-add",
  "queue-update",
  "queue-delete",
  "queue-reorder",
  "queue-pause",
  "queue-resume",
]);

export class CodexHostQueue {
  readonly serial: SerialSessionQueue;
  #waiting = new Map<string, { revision: number; waiting: boolean }>();
  #nativeAddAttempts = new WeakMap<CodexAppServerSession, string>();

  constructor(
    dataDir: string,
    bootId: string,
    target: (id: string) => Target | undefined,
    live: (id: string) => Promise<Record<string, unknown>>,
    send: ConstructorParameters<typeof SerialSessionQueue>[4],
    changed: (id: string) => void,
    options: Options,
    private readonly readNative: (id: string) => Promise<NativeQueue>,
    queuedReports?: ConstructorParameters<typeof SerialSessionQueue>[8],
  ) {
    this.serial = new SerialSessionQueue(
      dataDir,
      bootId,
      (id) => {
        const current = target(id);
        if (!current) return;
        const scope = this.serial.scope(id, current);
        if (current.enabled || (scope && this.serial.stateStore.peek(scope.key))) return current;
      },
      async (id) => {
        const snapshot = await live(id);
        if (this.#waiting.get(id)?.waiting) return { ...snapshot, sendEnabled: false };
        return snapshot;
      },
      send,
      changed,
      undefined,
      options,
      queuedReports,
    );
  }

  addCapabilities(
    features: Record<string, unknown>,
    id: string,
    live: Record<string, unknown>,
    controls: boolean,
  ): void {
    if (live.ownershipReason !== "codex-owner-busy" && this.serial.scope(id))
      Object.assign(features, this.serial.features(id, live, controls));
    if (this.serial.hasWork(id))
      features.release = { available: false, reason: REMOTE_ERROR_CODES.hostQueuePending };
  }

  retireIdle(record: ManagedRecord, hasRegisteredLead?: (id: string) => boolean): void {
    persistIdleCodexRetirement(
      this.serial.stateStore.dataDir,
      record,
      (id) => this.serial.hasWork(id) || hasRegisteredLead?.(id) === true,
    );
  }

  async scheduleList<T extends { sessionId: string }>(ownerWait: () => T[]) {
    const hosted = await this.serial.scheduleList();
    const waiting = ownerWait();
    const occupied = new Set(waiting.map(({ sessionId }) => sessionId));
    return [
      ...waiting,
      ...hosted
        .filter(({ sessionId }) => !occupied.has(sessionId))
        .map((row) => ({ ...row, hostQueue: true as const })),
    ];
  }

  async list(id: string, limit = 100, noNativeQueue: boolean, quotaHeld: () => boolean) {
    const native = noNativeQueue ? { data: [], complete: true } : await this.#nativeQueue(id);
    const host = this.serial.list(id);
    const data = [...visibleNativeRows(native, host.data), ...host.data];
    return {
      ...host,
      ...(quotaHeld() &&
        (!host.paused || host.reason === "cancelled") && { paused: true, reason: "usage-limit" }),
      data: data.slice(0, limit),
      complete: native.complete && data.length <= limit,
      nextCursor: null,
    };
  }

  #nativeQueue(id: string): Promise<NativeQueue> {
    return this.readNative(id).catch(() => ({ data: [], complete: false }));
  }

  async #nativeReorderPrefix(id: string): Promise<readonly string[] | null> {
    const native = await this.#nativeQueue(id);
    if (!native.complete) return null;
    const ids = visibleNativeRows(native, this.serial.list(id).data).map(({ id }) => id);
    return ids.every((id): id is string => typeof id === "string" && id.length > 0) ? ids : null;
  }

  beforeReportDispatch(
    request: { operation: string; sessionId: string },
    report: LeadReportDispatch,
  ) {
    report.beforeDispatch();
    const sending = request.operation === "send";
    if (
      (!sending && report.expectedQueuedText === undefined) ||
      !this.serial.scope(request.sessionId)
    )
      return;
    const host = this.serial.list(request.sessionId, 1);
    if (host.data.length || (sending && host.paused))
      throw new Error(
        sending ? REMOTE_ERROR_CODES.sessionBusy : REMOTE_ERROR_CODES.queueItemUnavailableDetail,
      );
  }

  canControl(request: QueueRequest) {
    if (!writes.has(String(request.operation)) || !this.serial.scope(request.sessionId))
      return false;
    if (request.operation === "queue-update" || request.operation === "queue-delete")
      return (
        typeof request.queuedSubmissionId === "string" &&
        this.serial.owns(request.sessionId, request.queuedSubmissionId)
      );
    if (request.operation === "queue-reorder" && Array.isArray(request.queuedSubmissionIds))
      return (
        request.queuedSubmissionIds.length === 0 ||
        request.queuedSubmissionIds.some(
          (id) => typeof id === "string" && this.serial.owns(request.sessionId, id),
        )
      );
    return true;
  }

  control(
    value: Record<string, unknown>,
    delegated: boolean,
    assertEnqueue: () => void,
    report?: LeadReportDispatch,
  ) {
    if (
      typeof value.sessionId !== "string" ||
      value.ownerWaitOnly ||
      !this.canControl({ ...value, sessionId: value.sessionId })
    )
      return;
    if (value.operation === "queue-add" || value.operation === "queue-update") {
      const request = managedControlSchema.parse(value);
      if (request.input?.some((part) => isObject(part) && part.type === "codexResourceRefs"))
        throw new Error("invalid-queue-input");
      if (request.input && request.text !== undefined) throw new Error("ambiguous-input");
    }
    const input =
      value.resourceRefs === undefined
        ? value
        : {
            ...value,
            text: undefined,
            input: [
              ...(Array.isArray(value.input)
                ? value.input
                : value.text === undefined
                  ? []
                  : [{ type: "text", text: value.text }]),
              { type: "codexResourceRefs", refs: value.resourceRefs },
            ],
          };
    const { resourceRefs: _resourceRefs, turnId: _turnId, ...request } = input;
    assertEnqueue();
    const { sessionId } = value;
    if (
      request.operation === "queue-reorder" &&
      Array.isArray(request.queuedSubmissionIds) &&
      request.queuedSubmissionIds.some(
        (id) => typeof id !== "string" || !this.serial.owns(sessionId, id),
      )
    ) {
      return this.#nativeReorderPrefix(sessionId).then((prefix) =>
        this.serial.control(request, delegated, report, undefined, assertEnqueue, prefix),
      );
    }
    return this.serial.control(request, delegated, report, undefined, assertEnqueue);
  }

  generation(id: string) {
    let current = this.#waiting.get(id);
    if (!current) this.#waiting.set(id, (current = { revision: 0, waiting: false }));
    return current.revision;
  }

  waitForIdle(id: string, generation: number) {
    const current = this.#waiting.get(id);
    if (current?.revision === generation) current.waiting = true;
  }

  idle(id: string) {
    const current = this.#waiting.get(id);
    if (current) {
      current.revision++;
      current.waiting = false;
    }
  }

  forget(id: string) {
    this.#waiting.delete(id);
  }
  async recover(
    currentRunner: () =>
      | {
          session: CodexAppServerSession;
          state: { nativeId: string | null };
          retiring?: boolean;
          leaseReleased?: boolean;
        }
      | undefined,
    nativeId: string,
    requestId: string,
  ) {
    const runner = currentRunner();
    const ownsThread = () =>
      runner &&
      runner === currentRunner() &&
      runner.state.nativeId === nativeId &&
      runner.session.connected &&
      !runner.retiring &&
      !runner.leaseReleased;
    if (!runner || !ownsThread()) return { outcome: "unknown" as const };
    // A writable attachment to the same native thread excludes an earlier writer. On
    // the original connection, an unacknowledged add can still reach the native queue.
    return reconcileCodexHostQueue(
      runner.session,
      nativeId,
      requestId,
      () => !!ownsThread() && this.#nativeAddAttempts.get(runner.session) !== requestId,
    );
  }

  async dispatch({
    session,
    bridge,
    nativeId,
    id,
    record,
    cwd,
    requestId,
    input,
    hasNativeQueue,
    guard,
    attempt,
    flush,
    currentRecord,
    onTurn,
    idle,
  }: {
    session: CodexAppServerSession;
    bridge: Pick<ManagedCodexEventBridge, "requestTurnStart" | "withTurnStartEvidence">;
    nativeId: string;
    id: string;
    record: ManagedRecord;
    cwd: string;
    requestId: string;
    input: unknown;
    hasNativeQueue: boolean;
    guard: () => void;
    attempt: ReturnType<CodexUsageLimits["hostQueueAttempt"]>;
    flush: () => Promise<void>;
    currentRecord: () => ManagedRecord;
    onTurn: (turn: { id: string; status: unknown; startedAt: unknown }) => void;
    idle: () => boolean;
  }) {
    if (!hasNativeQueue) {
      const response = await bridge.requestTurnStart(
        "turn/start",
        {
          threadId: nativeId,
          clientUserMessageId: requestId,
          input,
          ...managedTurnSettings(record, cwd),
        },
        () => {
          guard();
          if (!idle()) throw new Error("session-busy");
          attempt.beforeWrite();
        },
      );
      if (!isObject(response) || !isObject(response.turn) || typeof response.turn.id !== "string")
        throw new Error("control-outcome-unconfirmed");
      attempt.started(response.turn.id);
      onTurn({
        id: response.turn.id,
        status: response.turn.status,
        startedAt: response.turn.startedAt,
      });
      return { accepted: true, controlOutcome: "accepted" };
    }
    await ensureCodexHostQueueSettings(session, nativeId, record, cwd, guard);
    await flush();
    const checkSettings = () => {
      guard();
      if (!codexHostQueueSettingsMatch(currentRecord(), cwd))
        throw new Error("native-policy-unconfirmed");
    };
    const generation = this.generation(id);
    const guardedSession = {
      request: async (...args: Parameters<CodexAppServerSession["request"]>) => {
        if (args[0] === "thread/queue/start") await flush();
        return session.request(...args);
      },
    };
    const result = await bridge.withTurnStartEvidence(
      (recordWrite, recordAdd) =>
        dispatchCodexHostQueue(guardedSession, nativeId, requestId, input, {
          beforeAdd: () => {
            checkSettings();
            attempt.beforeWrite();
            recordAdd();
            this.#nativeAddAttempts.set(session, requestId);
          },
          beforeStart: () => {
            checkSettings();
            recordWrite();
          },
        }),
      (outcome) =>
        outcome.outcome === "accepted"
          ? { turn: outcome.turn, evidence: outcome.evidence }
          : undefined,
    );
    if (result.outcome === "accepted") {
      attempt.started(result.turnId);
      onTurn({ id: result.turnId, status: result.turn.status, startedAt: result.turn.startedAt });
      return { accepted: true, controlOutcome: "accepted" };
    }
    if (result.outcome === "not-dispatched") {
      attempt.refused();
      if (!result.reason) this.waitForIdle(id, generation);
    }
    return {
      accepted: false,
      controlOutcome: result.outcome,
      reason:
        result.outcome === "unknown"
          ? "control-outcome-unconfirmed"
          : (result.reason ?? "worker-busy"),
    };
  }
}
