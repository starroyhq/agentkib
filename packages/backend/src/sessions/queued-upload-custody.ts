import { isQueuedAcpAttachmentReference } from "../acp-prompt-attachments";
import { withManagedLedgerReader } from "../managed-ledger";
import { serialQueueMode } from "./validate/serial-queue";
import { serialQueuePrefix } from "./worker-queue-withdrawal";

export type QueuedUploadCustody = {
  deviceId: string;
  sessionId: string;
  requestId: string;
  status: "queued" | "dispatched" | "completed";
  turnId?: string;
  /** Original IDs from the queue item, including its retained references after dispatch. */
  ids?: string[];
};
function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const unfinished = new Set(["pending", "claimed", "dispatched", "unknown"]);
const attemptKey = (...identity: unknown[]) => JSON.stringify(identity);

export function readQueuedUploadCustody(dataDir: string): QueuedUploadCustody[] | null {
  try {
    return (
      withManagedLedgerReader(
        dataDir,
        (db) => {
          const owners: QueuedUploadCustody[] = [];
          const dispatchedRefs = new Map<string, QueuedUploadCustody | null>();
          const add = (
            deviceId: unknown,
            sessionId: string,
            requestId: unknown,
            state: Pick<QueuedUploadCustody, "status" | "ids" | "turnId">,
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
                  const ids: string[] = [];
                  for (const part of (work.input as unknown[]).filter(
                    isQueuedAcpAttachmentReference,
                  )) {
                    if (typeof part.id !== "string" || !/^[a-f0-9-]{36}$/.test(part.id))
                      throw new Error("invalid-queued-upload-id");
                    ids.push(part.id);
                  }
                  if (!ids.length) continue;
                  if (work.status === "succeeded") {
                    const owner = add(work.originDeviceId, sessionId, work.originRequestId, {
                      status: "dispatched",
                      ids,
                    });
                    const key = attemptKey(
                      sessionId,
                      work.originDeviceId,
                      work.originRequestId,
                      work.id,
                      work.requestId,
                    );
                    dispatchedRefs.set(
                      key,
                      dispatchedRefs.has(key) || new Set(ids).size !== ids.length ? null : owner,
                    );
                  } else
                    add(work.originDeviceId, sessionId, work.originRequestId, {
                      status: "queued",
                      ids,
                    });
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
                    ? dispatchedRefs.get(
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
                  original.status = status;
                  original.turnId = turnId;
                } else
                  add(row.device_id, String(row.session_id), row.request_id, { status, turnId });
              }
            return owners;
          } finally {
            db.exec("ROLLBACK");
          }
        },
        "no-wait",
      ) ?? []
    );
  } catch {
    return null;
  }
}
