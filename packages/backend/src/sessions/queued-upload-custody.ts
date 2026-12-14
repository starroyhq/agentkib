import { checkedQueuedAcpPrompt, isQueuedAcpAttachmentReference } from "../acp-prompt-attachments";
import { withManagedLedgerReader } from "../managed-ledger";
import { serialQueueMode } from "./validate/serial-queue";
import { serialQueuePrefix } from "./worker-queue-withdrawal";

export type QueuedUploadCustody = {
  deviceId: string;
  sessionId: string;
  requestId: string;
  status: "queued" | "dispatched" | "completed";
  turnId?: string;
  /** Original references from the queue item, retained after dispatch. */
  files?: { id: string; size: number; version: string }[];
};
function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const unfinished = new Set(["pending", "claimed", "dispatched", "unknown"]);
const attemptKey = (...identity: unknown[]) => JSON.stringify(identity);

/** A missing ledger is distinct from a readable ledger with no protected uploads. */
export function readQueuedUploadCustody(dataDir: string): QueuedUploadCustody[] | null | undefined {
  try {
    return (
      withManagedLedgerReader(
        dataDir,
        (db) => {
          const owners: QueuedUploadCustody[] = [];
          const attempts = new Map<string, QueuedUploadCustody | null>();
          const add = (
            deviceId: unknown,
            sessionId: string,
            requestId: unknown,
            state: Pick<QueuedUploadCustody, "status" | "files" | "turnId">,
          ) => {
            if (
              typeof deviceId !== "string" ||
              !deviceId ||
              !sessionId ||
              typeof requestId !== "string" ||
              !requestId
            )
              throw new Error("invalid-queued-upload-owner");
            const owner = { deviceId, sessionId, requestId, ...state };
            owners.push(owner);
            return owner;
          };
          // Queue state and started receipts can exchange the evidence during dispatch.
          // A single read transaction must cover both sources.
          db.exec("BEGIN");
          try {
            if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get()) {
              const queues = db
                .prepare(`SELECT session_id,record FROM claude_host_states
            WHERE session_id>=? AND session_id<?`)
                .iterate(serialQueuePrefix, serialQueuePrefix + "\uffff");
              for (const row of queues) {
                const key = String(row.session_id);
                const sessionId = key.slice(serialQueuePrefix.length, key.lastIndexOf(":"));
                const state: unknown = JSON.parse(String(row.record));
                if (!isObject(state) || !Array.isArray(state.work))
                  throw new Error("invalid-queued-upload-state");
                for (const work of state.work) {
                  if (
                    !isObject(work) ||
                    !(unfinished.has(String(work.status)) || work.status === "succeeded") ||
                    !Array.isArray(work.input)
                  )
                    continue;
                  if (!work.input.some(isQueuedAcpAttachmentReference)) continue;
                  let files: QueuedUploadCustody["files"];
                  try {
                    files = checkedQueuedAcpPrompt(work.input)
                      .filter((part) => part.type === "acpAttachment")
                      .map(({ id, size, version }) => ({ id, size, version }));
                  } catch {
                    // Invalid stored references can identify the scope, but cannot prove its files.
                  }
                  const owner = add(work.originDeviceId, sessionId, work.originRequestId, {
                    status: work.status === "succeeded" ? "dispatched" : "queued",
                    files,
                  });
                  if (typeof work.id === "string" && typeof work.requestId === "string") {
                    const key = attemptKey(
                      sessionId,
                      work.originDeviceId,
                      work.originRequestId,
                      work.id,
                      work.requestId,
                    );
                    attempts.set(key, attempts.has(key) || !files ? null : owner);
                  }
                }
              }
            }
            // Compatibility: Ledgers without evidence cannot record a dispatched queue upload.
            if (
              db
                .prepare(
                  "SELECT 1 FROM pragma_table_info('managed_commands') WHERE name='evidence'",
                )
                .get()
            )
              for (const row of db
                .prepare(`
            SELECT device_id,session_id,request_id,json_extract(evidence,'$.executionMode') AS mode,
              json_extract(evidence,'$.queuedSubmission.id') AS item_id,
              json_extract(evidence,'$.queuedSubmission.requestId') AS attempt,
              json_extract(evidence,'$.queuedSubmission.turnId') AS turn_id,
              json_extract(evidence,'$.queuedSubmission.status') AS status
            FROM managed_commands WHERE phase='resolved'
              AND json_extract(evidence,'$.queuedSubmission.status') IN ('dispatched','completed')`)
                .iterate()) {
                if (!serialQueueMode(row.mode)) continue;
                const status = row.status === "completed" ? "completed" : "dispatched";
                const original =
                  typeof row.item_id === "string" && typeof row.attempt === "string"
                    ? attempts.get(
                        attemptKey(
                          row.session_id,
                          row.device_id,
                          row.request_id,
                          row.item_id,
                          row.attempt,
                        ),
                      )
                    : undefined;
                const turnId =
                  typeof row.turn_id === "string" && row.turn_id ? row.turn_id : undefined;
                if (original) {
                  // An active work item proves the IDs but cannot publish history ahead of settlement.
                  if (original.status === "dispatched" && status === "completed") {
                    original.status = "completed";
                    original.turnId = turnId;
                  } else original.status = "dispatched";
                } else
                  add(row.device_id, String(row.session_id), row.request_id, { status, turnId });
              }
            return owners;
          } finally {
            db.exec("ROLLBACK");
          }
        },
        "no-wait",
      ) ?? undefined
    );
  } catch {
    return null;
  }
}
