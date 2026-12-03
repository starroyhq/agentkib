import { REMOTE_ERROR_CODES as codes, REMOTE_CONTROL_OUTCOMES } from "@agentkib/runtime-protocol";
import type { SerialSessionQueue } from "../../sessions/serial-session-queue";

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
  const { queueSource: _queueSource, ...input } = request;
  const { sessionId, operation } = input;
  if (typeof operation !== "string") return native(input);
  if (serialOperations.has(operation)) return serial.control(input, delegated);
  if (!isDshHostQueueOperation(operation)) return native(input);

  const original = await nativeQueue();
  if (operation === "queue-list") {
    const scheduled = serial.list(sessionId);
    return {
      ...original,
      ...scheduled,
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
  if (atNative) return native(input);
  return operation === "queue-steer" ? unavailable : serial.control(input, delegated);
}
