import {
  REMOTE_ERROR_CODES as codes,
  REMOTE_CONTROL_OUTCOMES,
  type DshIdlePromptSource,
} from "@agentkib/runtime-protocol";
import type { EffectSourceCheck } from "../../managed/effect-permission";
import type { SerialSessionQueue } from "../../sessions/serial-session-queue";
import { withPersonStopEffect } from "../../sessions/person-stop";
import type { ClaudeHostWork } from "../claude/claude-host-state";
import {
  MessageLeadReports,
  leadReportReceiptReader,
  leadReportTransferReceiptReader,
  type LeadReportDispatch,
} from "../../message-lead-reports";
import type { DshSessionProvider } from "./session-provider";
import type { DshBridge } from "./dsh-bridge";
import { DshQueueMigration, migrateDshQueue } from "./dsh-queue-migration";

const itemOperations = new Set(["queue-update", "queue-delete", "queue-steer"]);
const serialOperations = new Set(["queue-add", "queue-pause", "queue-resume", "queue-reorder"]);
const unavailable = {
  accepted: false,
  completed: false,
  controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
  reason: codes.queueItemUnavailableDetail,
};
const capabilityPause = {
  paused: true,
  requiresResume: true,
  reason: "queue-unavailable",
} as const;

type NativeQueue = Record<string, unknown> & { data: { id: string }[] };
export type DshQueueOrigin =
  | { readonly kind: "person" }
  | { readonly kind: "delegated"; readonly source: EffectSourceCheck | undefined }
  | { readonly kind: "report"; readonly report: LeadReportDispatch | undefined };

export function isDshHostQueueOperation(operation: string): boolean {
  return (
    operation === "queue-list" || itemOperations.has(operation) || serialOperations.has(operation)
  );
}

/**
 * A native inbox entry stays in its own queue. Neither client-provided source nor ID syntax
 * establishes ownership. A stale or ambiguous item reference cannot mutate either queue.
 */
export async function routeDshHostQueue(
  serial: Pick<SerialSessionQueue, "owns" | "control" | "list">,
  request: Record<string, unknown> & { sessionId: string },
  nativeQueue: () => Promise<NativeQueue>,
  native: (request: Record<string, unknown>) => Promise<unknown>,
  delegated: boolean,
  dispatchBlocked = false,
  beforeEnqueue?: EffectSourceCheck,
  report?: LeadReportDispatch,
): Promise<unknown> {
  const { queueSource: _queueSource, commandAccess, ...input } = request;
  const runNative = () => native({ ...input, commandAccess });
  const { sessionId, operation } = input;
  if (typeof operation !== "string") return runNative();
  if (delegated && !["queue-list", "queue-add", "queue-steer"].includes(operation))
    return unavailable;
  if (dispatchBlocked && (operation === "queue-add" || operation === "queue-resume"))
    return unavailable;
  if (serialOperations.has(operation))
    return serial.control(
      input,
      delegated,
      report,
      undefined,
      beforeEnqueue,
      undefined,
      beforeEnqueue,
    );
  if (!isDshHostQueueOperation(operation)) return runNative();

  const original = await nativeQueue();
  if (operation === "queue-list") {
    const scheduled = serial.list(sessionId);
    return {
      ...original,
      ...scheduled,
      ...(dispatchBlocked &&
        (!scheduled.paused || scheduled.reason === "cancelled") &&
        capabilityPause),
      available: true,
      data: [
        ...original.data.map((item) => ({ ...item, queueSource: "native" })),
        ...scheduled.data.map((item) => ({ ...item, queueSource: "host" })),
      ],
    };
  }

  const itemId = input.queuedSubmissionId;
  if (typeof itemId !== "string") return unavailable;
  const atHost = serial.owns(sessionId, itemId);
  const atNative = original.data.some(({ id }) => id === itemId);
  if (atHost === atNative) return unavailable;
  if (atNative) return runNative();
  return operation === "queue-steer" ? unavailable : serial.control(input, delegated, report);
}

const MIGRATION_RETRY_MIN_MS = 10_000;
const MIGRATION_RETRY_MAX_MS = 60_000;
type MigrationCheck = { dirty: boolean; delay: number; retry?: ReturnType<typeof setTimeout> };

type QueueBridge = Pick<
  DshBridge,
  | "queueMigrationConnection"
  | "supportsIdlePrompt"
  | "live"
  | "request"
  | "dispatchIdlePrompt"
  | "delegatedRequest"
  | "replayQueueSubmission"
>;

export class DshHostQueue {
  #journal: DshQueueMigration;
  #checks = new Map<string, MigrationCheck>();

  constructor(
    private readonly serial: SerialSessionQueue,
    private readonly bridge: QueueBridge,
  ) {
    this.#journal = new DshQueueMigration(serial.stateStore);
  }

  #scope(sessionId: string) {
    const scope = this.serial.scope(sessionId);
    return scope?.agent === "deepseek-harness" ? scope : undefined;
  }

  #hostQueue(
    scope: NonNullable<ReturnType<SerialSessionQueue["scope"]>>,
    live: Record<string, unknown>,
  ) {
    const { sessionId } = scope;
    const capable = this.bridge.supportsIdlePrompt(sessionId);
    const queue = this.serial.list(sessionId, 1);
    if (!capable && !queue.data.length) return;
    // Cold dispatch may start DSH. The guarded send checks the resulting connection again.
    const startable = live.executionLocation === null && live.sendEnabled === true;
    return { queue, dispatchBlocked: !capable && !startable };
  }

  async request(request: Record<string, unknown> & { sessionId: string }, origin: DshQueueOrigin) {
    if (!origin) throw new Error("permission-denied");
    const { sessionId, operation } = request;
    const delegated = origin.kind === "delegated";
    const report = origin.kind === "report" ? origin.report : undefined;
    const beforeDispatch =
      origin.kind === "delegated"
        ? origin.source
        : report && typeof report.beforeDispatch === "function"
          ? () => report.beforeDispatch()
          : undefined;
    const runNative = (input: Record<string, unknown>) =>
      origin.kind === "person"
        ? this.bridge.request(input)
        : this.bridge.delegatedRequest(input, beforeDispatch);
    if (origin.kind !== "person" && typeof beforeDispatch !== "function") return runNative(request);
    if (operation === "stop" && origin.kind === "person")
      return withPersonStopEffect(
        request,
        () => this.bridge.request(request),
        (id) => this.serial.stopUserQueue(id),
      );
    if (operation === "send" && request.allowQueue === true) {
      const { allowQueue: _allowQueue, ...value } = request;
      if (origin.kind !== "person") return runNative(value);
      const scope = this.#scope(sessionId);
      return this.bridge.request(
        value,
        scope && this.bridge.supportsIdlePrompt(sessionId)
          ? (admission, input) => this.serial.tryQueuePersonalSend(scope, admission, input)
          : undefined,
      );
    }
    const isQueue = typeof operation === "string" && isDshHostQueueOperation(operation);
    if (!isQueue && operation !== "capabilities") return runNative(request);
    const scope = this.#scope(sessionId);
    if (!scope) return runNative(request);
    if (
      operation === "queue-add" &&
      typeof request.requestId === "string" &&
      this.#journal.owned(scope, [request.requestId]).length
    )
      return this.bridge.replayQueueSubmission(request) ?? unavailable;
    const live = this.bridge.live(sessionId, true);
    const host = this.#hostQueue(scope, live);
    if (!host) return runNative(request);
    if (isQueue)
      return routeDshHostQueue(
        this.serial,
        request,
        () => this.bridge.request({ operation: "queue-list", sessionId }) as Promise<NativeQueue>,
        runNative,
        delegated,
        host.dispatchBlocked,
        beforeDispatch,
        report,
      );
    const result = await this.bridge.request(request);
    if (!result || typeof result !== "object") return result;
    const caps = result as Record<string, unknown>;
    const queue = this.serial.features(
      sessionId,
      live,
      request.experimentalEnabled === true,
      !host.dispatchBlocked,
    );
    const native = caps.features as Record<string, unknown> | undefined;
    return {
      ...caps,
      features: {
        ...native,
        ...queue,
        ...(host.dispatchBlocked && {
          queue: { available: false, reason: capabilityPause.reason },
          "queue-add": { available: false, reason: capabilityPause.reason },
          "queue-resume": { available: false, reason: capabilityPause.reason },
        }),
        "queue-steer": native?.["queue-steer"] ?? queue["queue-steer"],
        ...(Number(live.queuedCount) > 0 && {
          "queue-reorder": { available: false, reason: "queue-unavailable" },
        }),
      },
    };
  }

  async live(sessionId: string) {
    const live = this.bridge.live(sessionId, true);
    const scope = this.#scope(sessionId);
    const host = scope && this.#hostQueue(scope, live);
    if (!host) return live;
    const { queue, dispatchBlocked } = host;
    return {
      ...live,
      queueEnabled: live.status !== "unsupported" && !dispatchBlocked,
      sendEnabled: live.sendEnabled && !dispatchBlocked,
      ...(dispatchBlocked && !live.reason && { reason: codes.workerQueuePaused }),
      ...((queue.paused || dispatchBlocked) && {
        workerQueue: {
          paused: true,
          reason:
            queue.reason === "user-paused" || (!dispatchBlocked && queue.reason === "cancelled")
              ? "user"
              : "system",
          requiresResume: true,
          canQueue: false,
        },
      }),
    };
  }

  dispatch(
    request: Record<string, unknown>,
    beforeDispatch: () => void,
    item: ClaudeHostWork,
    assertCurrent: EffectSourceCheck,
  ) {
    const source: DshIdlePromptSource = {
      requestId: item.dshQueueMigration?.requestId ?? item.originRequestId ?? item.requestId,
      messageId: item.id,
      ...(item.dshQueueMigration && { reclaimed: true }),
    };
    return this.bridge.dispatchIdlePrompt(request, beforeDispatch, assertCurrent, source);
  }

  observe(sessionId: string) {
    const current = this.#checks.get(sessionId);
    if (current) {
      current.dirty = true;
      return;
    }
    this.#check(sessionId, MIGRATION_RETRY_MIN_MS);
  }

  #check(sessionId: string, delay: number) {
    const scope = this.#scope(sessionId);
    const native = this.bridge.queueMigrationConnection(sessionId);
    if (
      !scope ||
      !native ||
      scope.nativeId !== native.nativeId ||
      scope.workspaceId !== native.workspaceId
    ) {
      this.#checks.delete(sessionId);
      return;
    }
    const check: MigrationCheck = { dirty: false, delay };
    this.#checks.set(sessionId, check);
    void migrateDshQueue(this.#journal, scope, native.connection)
      .catch(() => false)
      .then((complete) => {
        if (this.#checks.get(sessionId) !== check) return;
        if (!complete && this.#journal.copies(scope).length) {
          check.retry = setTimeout(
            () => this.#check(sessionId, Math.min(check.delay * 2, MIGRATION_RETRY_MAX_MS)),
            check.delay,
          );
          check.retry.unref?.();
          return;
        }
        this.#checks.delete(sessionId);
        if (check.dirty) this.observe(sessionId);
      })
      .catch(() => this.#checks.delete(sessionId));
  }

  close() {
    for (const { retry } of this.#checks.values()) if (retry) clearTimeout(retry);
    this.#checks.clear();
  }
}

export function dshLeadReports(
  dataDir: () => string | undefined,
  provider: () => DshSessionProvider,
) {
  return new MessageLeadReports({
    dataDir,
    receipt: leadReportReceiptReader(dataDir),
    transferReceipt: leadReportTransferReceiptReader(dataDir),
    live: async (id) => {
      const bridge = provider().bridge;
      if (!bridge) throw new Error("dsh-bridge-unavailable");
      return bridge.live(id, true);
    },
    control: async (value, report) => {
      if (typeof value.sessionId !== "string") throw new Error("dsh-bridge-unavailable");
      return (await provider().reportRequest(
        { ...value, sessionId: value.sessionId },
        report,
      )) as Record<string, unknown>;
    },
    queue: async (sessionId) =>
      (await provider().orchestrationRequest(
        { operation: "queue-list", sessionId },
        false,
      )) as NativeQueue,
  });
}
