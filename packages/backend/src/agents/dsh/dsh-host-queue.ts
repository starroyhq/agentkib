import {
  REMOTE_ERROR_CODES as codes,
  REMOTE_CONTROL_OUTCOMES,
  type DshIdlePromptSource,
} from "@agentkib/runtime-protocol";
import type { SerialSessionQueue } from "../../sessions/serial-session-queue";
import type { ClaudeHostWork } from "../claude/claude-host-state";
import { MessageLeadReports, leadReportReceiptReader } from "../../message-lead-reports";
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

type NativeQueue = Record<string, unknown> & { data: { id: string }[] };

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
): Promise<unknown> {
  const { queueSource: _queueSource, commandAccess, ...input } = request;
  const runNative = () => native({ ...input, commandAccess });
  const { sessionId, operation } = input;
  if (typeof operation !== "string") return runNative();
  if (serialOperations.has(operation)) return serial.control(input, delegated);
  if (!isDshHostQueueOperation(operation)) return runNative();

  const original = await nativeQueue();
  if (operation === "queue-list") {
    const scheduled = serial.list(sessionId);
    return {
      ...original,
      ...scheduled,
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
  return operation === "queue-steer" ? unavailable : serial.control(input, delegated);
}

type QueueBridge = Pick<
  DshBridge,
  "queueMigrationConnection" | "live" | "request" | "dispatchIdlePrompt" | "replayQueueSubmission"
>;

export class DshHostQueue {
  #journal: DshQueueMigration;
  #checks = new Map<string, { dirty: boolean; retry?: ReturnType<typeof setTimeout> }>();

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

  #hostScope(sessionId: string) {
    const scope = this.#scope(sessionId);
    if (
      scope &&
      (this.bridge.queueMigrationConnection(sessionId) !== undefined ||
        this.serial.stateStore.peek(scope.key) !== null)
    )
      return scope;
  }

  async request(request: Record<string, unknown> & { sessionId: string }, delegated = false) {
    const { sessionId, operation } = request;
    const scope = this.#hostScope(sessionId);
    if (!scope) return this.bridge.request(request);
    if (
      operation === "queue-add" &&
      typeof request.requestId === "string" &&
      this.#journal.owned(scope, [request.requestId]).length
    )
      return this.bridge.replayQueueSubmission(request) ?? unavailable;
    if (typeof operation === "string" && isDshHostQueueOperation(operation))
      return routeDshHostQueue(
        this.serial,
        request,
        () => this.bridge.request({ operation: "queue-list", sessionId }) as Promise<NativeQueue>,
        (input) => this.bridge.request(input),
        delegated,
      );
    const result = await this.bridge.request(request);
    if (operation !== "capabilities" || !result || typeof result !== "object") return result;
    const caps = result as Record<string, unknown>;
    const live = await this.live(sessionId);
    const queue = this.serial.features(sessionId, live, request.experimentalEnabled === true);
    const native = caps.features as Record<string, unknown> | undefined;
    return {
      ...caps,
      features: {
        ...native,
        ...queue,
        "queue-steer": native?.["queue-steer"] ?? queue["queue-steer"],
        ...(Number(live.queuedCount) > 0 && {
          "queue-reorder": { available: false, reason: "queue-unavailable" },
        }),
      },
    };
  }

  async live(sessionId: string) {
    const live = this.bridge.live(sessionId, true);
    if (!this.#hostScope(sessionId)) return live;
    const queue = this.serial.list(sessionId, 1);
    const currentPlugin = this.bridge.queueMigrationConnection(sessionId) !== undefined;
    return {
      ...live,
      queueEnabled: live.status !== "unsupported",
      sendEnabled: live.sendEnabled && (currentPlugin || live.executionLocation === null),
      ...(queue.paused && {
        workerQueue: {
          paused: true,
          reason: queue.reason === "user-paused" ? "user" : "system",
          requiresResume: true,
          canQueue: false,
        },
      }),
    };
  }

  dispatch(request: Record<string, unknown>, beforeDispatch: () => void, item: ClaudeHostWork) {
    const source: DshIdlePromptSource = {
      requestId: item.dshQueueMigration?.requestId ?? item.originRequestId ?? item.requestId,
      messageId: item.id,
      ...(item.dshQueueMigration && { reclaimed: true }),
    };
    return this.bridge.dispatchIdlePrompt(request, beforeDispatch, source);
  }

  observe(sessionId: string) {
    const current = this.#checks.get(sessionId);
    if (current && !current.retry) {
      current.dirty = true;
      return;
    }
    if (current?.retry) clearTimeout(current.retry);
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
    const check: { dirty: boolean; retry?: ReturnType<typeof setTimeout> } = { dirty: false };
    this.#checks.set(sessionId, check);
    void migrateDshQueue(this.#journal, scope, native.connection)
      .catch(() => false)
      .then((complete) => {
        if (this.#checks.get(sessionId) !== check) return;
        if (check.dirty) {
          this.#checks.delete(sessionId);
          this.observe(sessionId);
          return;
        }
        if (!complete && this.#journal.copies(scope).length) {
          check.retry = setTimeout(() => this.observe(sessionId), 10_000);
          check.retry.unref?.();
          return;
        }
        this.#checks.delete(sessionId);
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
  const request = (value: Record<string, unknown>) => {
    if (typeof value.sessionId !== "string" || !provider().bridge)
      throw new Error("dsh-bridge-unavailable");
    return provider().orchestrationRequest({ ...value, sessionId: value.sessionId });
  };
  return new MessageLeadReports({
    dataDir,
    receipt: leadReportReceiptReader(dataDir),
    live: async (id) => {
      const bridge = provider().bridge;
      if (!bridge) throw new Error("dsh-bridge-unavailable");
      return bridge.live(id, true);
    },
    control: async (value) => (await request(value)) as Record<string, unknown>,
    queue: async (sessionId) =>
      (await request({ operation: "queue-list", sessionId })) as NativeQueue,
  });
}
