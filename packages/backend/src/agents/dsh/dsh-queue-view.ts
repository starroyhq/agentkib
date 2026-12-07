import type { DshBridgeQueueItem, DshBridgeSessionState } from "@agentkib/runtime-protocol";

/** Messages waiting for the next turn. Steering is already part of the running turn. */
export const queuedFor = (state: DshBridgeSessionState | null | undefined) =>
  (state?.queue ?? []).filter((item) => item.placement === "queued");
const attachedFileNote = (line: string) => line.startsWith("User attached file ");
export function queueEditRefusal(item: DshBridgeQueueItem) {
  if (
    item.hasAttachments === true ||
    item.images > 0 ||
    item.text.split("\n").some(attachedFileNote)
  )
    return "queue_attachments_edit_unsupported";
  // Earlier plugins omitted native file blocks from the preview.
  return item.hasAttachments === false ? null : "dsh-queue-edit-unverified";
}

export function dshQueueView(revision: unknown, state: DshBridgeSessionState | null | undefined) {
  return {
    available: true,
    revision,
    paused: false,
    requiresResume: false,
    reason: null,
    data: queuedFor(state).map((item) => {
      const lines = item.text.split("\n");
      const editRefusal = queueEditRefusal(item);
      return {
        id: item.id,
        kind: "queue",
        // The request that queued it, when AgentKib did (a Project Agent's reports merge by it).
        ...(item.rpcId ? { clientUserMessageId: item.rpcId } : {}),
        input: [
          { type: "text", text: lines.filter((line) => !attachedFileNote(line)).join("\n") },
          ...lines.filter(attachedFileNote).map((text) => ({ type: "text", text })),
          ...Array.from({ length: item.images }, () => ({ type: "image" })),
        ],
        ...(editRefusal === "queue_attachments_edit_unsupported" ? { hasAttachments: true } : {}),
        ...(editRefusal ? { actions: { update: { available: false, reason: editRefusal } } } : {}),
        status: "pending",
        createdAt: null,
        requiresAttachments: false,
      };
    }),
    nextCursor: null,
  };
}

/** What a control is decided on; streamed text and the history cursor are progress. */
export const controlView = (state: DshBridgeSessionState | null | undefined) =>
  state
    ? {
        live: state.live,
        status: state.status,
        turn: state.turn,
        queue: state.queue,
        pending: state.pending,
        activity: state.activity ?? null,
        // A goal changed in DSH's own window makes the goal controls read it again.
        goal: state.goal ?? null,
      }
    : null;
