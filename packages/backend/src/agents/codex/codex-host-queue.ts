import {
  combineEffectSources,
  mapEffectRejection,
  type EffectSourceCheck,
} from "../../managed/effect-permission";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { LeadReportDispatch } from "../../message-lead-reports";
import { codexServerVersion } from "./codex-runtime-preflight";
import { managedControlSchema } from "../../sessions/control-admission";
import { readManagedRecord } from "../../managed-ledger";
import { SCHEDULE_DISPATCH_REFUSED } from "../../schedule-rejection";
import { managedRecordSchema } from "./managed-session-catalog";
import {
  CodexAppServerError,
  CodexAppServerWriteNotEntered,
  type CodexAppServerSession,
} from "./codex-app-server";
import { isCodexAccountModelRejection, requestCodexModelWrite } from "./codex-account-model-access";
import type { ManagedRecord } from "./managed-records";
import { persistIdleCodexRetirement } from "./idle-retirement";
import { managedTurnSettings } from "./managed-policy";
import { dispatchCodexHostQueue, reconcileCodexHostQueue } from "./codex-host-queue-native";
import {
  codexHostQueueSettingsMatch,
  ensureCodexHostQueueSettings,
} from "./codex-host-queue-settings";
import type { CodexNativeModelSettings } from "./codex-model-settings";
import { SerialSessionQueue } from "../../sessions/serial-session-queue";
import type { SerialQueueTarget } from "../../sessions/serial-session-queue";
import type { CodexUsageLimits } from "./usage-limits";
import type { CodexModelTurns } from "./codex-model-turn-observation";
import type { ManagedCodexEventBridge } from "./managed-codex-event-bridge";
import { codexTurnMeta } from "./codex-turn-end";
import type { CodexOccupancyPage } from "./codex-turn-occupancy";
import type { HostedCodexQueueRead } from "./codex-native-queue-control";

type HostedRunner = {
  session: CodexAppServerSession;
  bridge: ManagedCodexEventBridge;
  state: ManagedCodexEventBridge["state"];
  persist: (state: ManagedCodexEventBridge["state"]) => void;
  modelTurns: CodexModelTurns;
  retiring?: boolean;
  leaseReleased?: boolean;
};

function beginHostedTurnHistory(runner: HostedRunner, current: () => boolean) {
  const watermark = runner.modelTurns.beginHistory();
  return (page: CodexOccupancyPage) => {
    if (!current()) return;
    const { currentTurn } = runner.modelTurns.observeHistoryTurns(page, watermark);
    if (!currentTurn) return;
    // This is occupancy evidence. It cannot establish a model binding or advance
    // directory activity as if we had just received a native start acknowledgement.
    runner.bridge.applyReadFacts(() => {
      const state = runner.state;
      if (state.status !== "idle" || state.activity !== null) return;
      state.acceptStartedTurn(currentTurn, state.revision);
      runner.persist(state);
    });
  };
}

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
    private readonly changed: (id: string, domains?: string[]) => void,
    options: Options,
    private readonly readNative: (id: string) => Promise<NativeQueue>,
    queuedReports?: ConstructorParameters<typeof SerialSessionQueue>[8],
    pauseDiagnostic?: ConstructorParameters<typeof SerialSessionQueue>[10],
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
      undefined,
      pauseDiagnostic,
    );
  }

  observe(id: string) {
    const scope = this.serial.scope(id);
    if (!scope) return;
    const state = this.serial.stateStore.peek(scope.key, "no-wait");
    return {
      scope,
      boot: state?.bootId,
      paused: state?.paused,
      reason: state?.reason,
      work: state?.work.filter(
        ({ status }) =>
          status === "pending" ||
          status === "claimed" ||
          status === "dispatched" ||
          status === "unknown",
      ),
    };
  }

  capabilityObservation(id: string, live: Record<string, unknown>, controls: boolean) {
    const features =
      live.ownershipReason !== "codex-owner-busy" && this.serial.scope(id)
        ? this.serial.features(id, live, controls)
        : {};
    return this.observe(id)?.work?.length
      ? { ...features, release: { available: false, reason: REMOTE_ERROR_CODES.hostQueuePending } }
      : features;
  }

  ownershipChanged(id: string): void {
    // A queue invalidation would also wake the scheduler.
    try {
      this.changed(id, ["capabilities", "ownership"]);
    } catch {
      // Publication cannot undo a committed lease transition or command receipt.
      console.warn("AgentKib could not publish a Codex queue ownership change");
    }
  }

  retireIdle(record: ManagedRecord, hasRegisteredLead?: (id: string) => boolean): boolean {
    persistIdleCodexRetirement(
      this.serial.stateStore.dataDir,
      record,
      (id) => this.serial.hasWork(id) || hasRegisteredLead?.(id) === true,
    );
    return record.released;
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

  readPlan(
    id: string,
    limit: number | undefined,
    runner: Parameters<typeof hostQueueMode>[0] | undefined,
    quotaHeld: () => boolean,
  ): HostedCodexQueueRead | undefined {
    const scope = this.serial.scope(id);
    if (!scope) return;
    const noNativeQueue = !!runner && hostQueueMode(runner) === "no-native-queue";
    return {
      scope,
      ...(noNativeQueue && { withoutNative: runner.session }),
      list: async (readNative) => {
        const host = this.serial.list(id, 100, scope);
        const held = quotaHeld();
        const observed = noNativeQueue ? undefined : await readNative();
        const page = observed?.kind === "page-unavailable" ? undefined : observed?.page;
        if (page?.reason === "queue-too-large") return page;
        const native = page ?? { data: [], complete: noNativeQueue };
        const data = [...visibleNativeRows(native, host.data), ...host.data];
        return {
          ...host,
          ...(held &&
            (!host.paused || host.reason === "cancelled") && {
              paused: true,
              reason: "usage-limit",
            }),
          data: data.slice(0, limit ?? 100),
          complete: native.complete && data.length <= (limit ?? 100),
          nextCursor: null,
        };
      },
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
    beforeQueueAdd?: EffectSourceCheck,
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
    // Only account admission can reject here. A lost caller is settled with the
    // queue receipt inside the transaction, without appending an item.
    return this.serial.control(
      request,
      delegated,
      report,
      undefined,
      assertEnqueue,
      undefined,
      beforeQueueAdd,
    );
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
    currentRunner: () => HostedRunner | undefined,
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
    const proof = await reconcileCodexHostQueue(
      runner.session,
      nativeId,
      requestId,
      () => !!ownsThread() && this.#nativeAddAttempts.get(runner.session) !== requestId,
      () => beginHostedTurnHistory(runner, () => !!ownsThread()),
    );
    if (!ownsThread()) {
      return proof.outcome === "accepted" && codexTurnMeta(proof.turn)
        ? proof
        : { outcome: "unknown" as const };
    }
    if (
      proof.outcome === "not-dispatched" ||
      proof.outcome === "retired-unconfirmed" ||
      (proof.outcome === "accepted" &&
        (proof.turn.status === "inProgress" ||
          codexTurnMeta(proof.turn) ||
          runner.state.lastTurnId === proof.turnId))
    )
      runner.state.settleTurnDispatch(requestId);
    return proof;
  }

  async dispatch({
    runner,
    nativeId,
    id,
    record,
    cwd,
    requestId,
    input,
    hasNativeQueue,
    guard,
    assertHandoff,
    consumeModelPermission,
    recheckModel,
    attempt,
    flush,
    nativeSettings,
    observeNativeSettings,
    beforeTurnStart,
    observeTurnReply,
    confirmTurn,
    discardTurn,
    onModelRejection,
    onTurn,
    idle,
  }: {
    runner: HostedRunner;
    nativeId: string;
    id: string;
    record: ManagedRecord;
    cwd: string;
    requestId: string;
    input: unknown;
    hasNativeQueue: boolean;
    guard: () => void;
    assertHandoff: EffectSourceCheck;
    consumeModelPermission: (step: string) => void;
    recheckModel: () => Promise<void>;
    attempt: ReturnType<CodexUsageLimits["hostQueueAttempt"]>;
    flush: () => Promise<void>;
    nativeSettings: ReturnType<CodexNativeModelSettings["current"]>;
    observeNativeSettings: CodexNativeModelSettings["current"];
    beforeTurnStart?: () => void;
    observeTurnReply: (value: unknown) => void;
    confirmTurn: (turn: Record<string, unknown>) => boolean;
    discardTurn: () => void;
    onModelRejection?: (step: string) => void;
    onTurn: (turn: { id: string; status: unknown }) => void;
    idle: () => boolean;
  }) {
    const { session, state } = runner;
    const ownsThread = () =>
      session.connected && !runner.retiring && !runner.leaseReleased && state.nativeId === nativeId;
    let dispatched = false;
    let turnDispatched = false;
    const checkNativeSettings = () => nativeSettings.recheck();
    const handoff = mapEffectRejection(
      combineEffectSources(assertHandoff, checkNativeSettings),
      (error) => (error instanceof Error ? new CodexAppServerWriteNotEntered(error) : error),
    );
    const begin = () => {
      attempt.beforeWrite();
      // A queued draft becomes account activity once this dispatch owns a native write.
      state.noteTurnDispatch(requestId);
      dispatched = true;
    };
    const started = (id: string, turn: Record<string, unknown>) => {
      // When add lost its reply, only an exact history proof can reach accepted without
      // a native start frame. It settles delivery without granting an execution binding.
      if (turnDispatched ? !confirmTurn(turn) : !ownsThread() && !codexTurnMeta(turn))
        return {
          accepted: false,
          controlOutcome: "unknown",
          reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
        };
      attempt.started(id);
      if (turnDispatched) onTurn({ id, status: turn.status });
      if (turn.status === "inProgress" || state.lastTurnId === id || codexTurnMeta(turn))
        state.settleTurnDispatch(requestId);
      return { accepted: true, controlOutcome: "accepted" };
    };
    const requestTurn = async (...args: Parameters<CodexAppServerSession["request"]>) => {
      const [method, params, beforeWrite, timeout] = args;
      const opensTurn = method === "turn/start" || method === "thread/queue/start";
      return requestCodexModelWrite(
        session,
        method,
        params,
        () => {
          beforeWrite?.();
          if (opensTurn) {
            beforeTurnStart?.();
            turnDispatched = true;
          }
        },
        onModelRejection,
        timeout,
        opensTurn ? observeTurnReply : undefined,
        handoff,
      );
    };
    if (!hasNativeQueue) {
      let response: unknown;
      try {
        response = await requestTurn(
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
            checkNativeSettings();
            consumeModelPermission("turn/start");
            begin();
          },
        );
      } catch (error) {
        if (turnDispatched) discardTurn();
        if (error instanceof CodexAppServerWriteNotEntered) {
          state.settleTurnDispatch(requestId);
          attempt.refused();
          return {
            accepted: false,
            controlOutcome: "not-dispatched",
            reason: error.message,
            scheduleNative: false,
          };
        }
        if (
          dispatched &&
          !isCodexAccountModelRejection(error) &&
          error instanceof CodexAppServerError &&
          [-32600, -32601, -32602].includes(error.code ?? 0)
        )
          state.settleTurnDispatch(requestId);
        throw error;
      }
      if (!isObject(response) || !isObject(response.turn) || typeof response.turn.id !== "string") {
        discardTurn();
        throw new Error("control-outcome-unconfirmed");
      }
      return started(response.turn.id, response.turn);
    }
    await ensureCodexHostQueueSettings(
      session,
      nativeId,
      record,
      cwd,
      () => {
        guard();
        checkNativeSettings();
        consumeModelPermission("thread/settings/update");
      },
      handoff,
      onModelRejection,
      {
        current: nativeSettings.nativeSettings,
        confirm: () => {
          const confirmed = observeNativeSettings();
          if (!codexHostQueueSettingsMatch(record, cwd, confirmed.nativeSettings))
            throw new Error(REMOTE_ERROR_CODES.nativePolicyUnconfirmed);
          nativeSettings = confirmed;
        },
      },
    );
    await flush();
    await recheckModel();
    const checkSettings = () => {
      checkNativeSettings();
      if (!codexHostQueueSettingsMatch(record, cwd, observeNativeSettings().nativeSettings))
        throw new Error(REMOTE_ERROR_CODES.nativePolicyUnconfirmed);
    };
    const generation = this.generation(id);
    const guardedSession = {
      request: async (...args: Parameters<CodexAppServerSession["request"]>) => {
        if (args[0] === "thread/queue/start") await flush();
        if (args[0] === "thread/queue/add" || args[0] === "thread/queue/start")
          return requestTurn(...args);
        return session.request(...args);
      },
    };
    const result = await dispatchCodexHostQueue(guardedSession, nativeId, requestId, input, {
      beginHistory: () => beginHostedTurnHistory(runner, ownsThread),
      beforeAdd: () => {
        guard();
        checkSettings();
        consumeModelPermission("thread/queue/add");
        begin();
        this.#nativeAddAttempts.set(session, requestId);
      },
      recheckBeforeStart: recheckModel,
      beforeStart: () => {
        guard();
        checkSettings();
        consumeModelPermission("thread/queue/start");
      },
    });
    if (result.outcome === "accepted") return started(result.turnId, result.turn);
    if (turnDispatched) discardTurn();
    if (result.outcome === "not-dispatched") {
      if (this.#nativeAddAttempts.get(session) === requestId)
        this.#nativeAddAttempts.delete(session);
      if (dispatched) state.settleTurnDispatch(requestId);
      attempt.refused();
      if (result.reason === REMOTE_ERROR_CODES.workerBusy) this.waitForIdle(id, generation);
    }
    return {
      accepted: false,
      controlOutcome: result.outcome,
      ...(result.outcome === "not-dispatched" &&
        result.inputNotEntered && { scheduleNative: false }),
      reason:
        result.outcome === "unknown"
          ? "control-outcome-unconfirmed"
          : (result.reason ?? SCHEDULE_DISPATCH_REFUSED),
    };
  }
}
