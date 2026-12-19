import type { ProviderValidation } from "./types";

const TEXT_QUEUE_OPERATIONS = [
  "queue-add",
  "queue-update",
  "queue-delete",
  "queue-reorder",
  "queue-pause",
  "queue-resume",
];

export function serialQueueMode(
  mode: unknown,
): mode is "devin-print" | "acp-managed" | "antigravity-acp-managed" {
  return ["devin-print", "acp-managed", "antigravity-acp-managed"].includes(String(mode));
}

export function serialQueueRequiresSend(operation: string): boolean {
  return ["queue-add", "queue-update", "queue-resume"].includes(operation);
}

export function serialQueueItemAccess(
  item: { input: unknown; requiresAttachments: boolean; status: string },
  structured: boolean,
  codex: boolean,
) {
  // On text queues a non-string input is attachment evidence even if the flag
  // was lost. Never downgrade such a row to editable, disposable plain text.
  const protectedUpload =
    !structured && (item.requiresAttachments !== false || typeof item.input !== "string");
  return {
    hasAttachments: protectedUpload || item.requiresAttachments,
    protectedUpload,
    unconfirmed: item.status === "unknown" && (codex || protectedUpload),
  };
}

export function serialQueueAdmission(operation: string): ProviderValidation | undefined {
  if (!TEXT_QUEUE_OPERATIONS.includes(operation)) return;
  return {
    available: true,
    publicReceipt: true,
    textOnlyQueue: true,
    requiresSend: serialQueueRequiresSend(operation),
    ...(operation === "queue-delete"
      ? { queueItem: "pending-or-unknown" }
      : operation === "queue-update"
        ? { queueItem: "pending" }
        : {}),
  };
}
