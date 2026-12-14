import { withManagedLedgerReader } from "../managed-ledger";
import { serialQueueMode } from "./validate/serial-queue";
import { serialQueuePrefix } from "./worker-queue-withdrawal";

type UploadOwner = {
  deviceId: string;
  sessionId: string;
  requestId: string;
  /** Only the persisted queue item proves the original attachment IDs. */
  ids?: string[];
};
function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const unfinished = new Set(["pending", "claimed", "dispatched", "unknown"]);

export function readQueuedUploadCustody(dataDir: string): UploadOwner[] | null {
  try {
    return (
      withManagedLedgerReader(
        dataDir,
        (db) => {
          const owners: UploadOwner[] = [];
          const add = (
            deviceId: unknown,
            sessionId: string,
            requestId: unknown,
            ids?: string[],
          ) => {
            if (
              typeof deviceId !== "string" ||
              !deviceId ||
              !sessionId ||
              typeof requestId !== "string" ||
              !requestId
            )
              throw new Error("invalid-queued-upload-owner");
            owners.push({ deviceId, sessionId, requestId, ids });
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
                    !unfinished.has(String(work.status)) ||
                    !Array.isArray(work.input)
                  )
                    continue;
                  const ids: string[] = [];
                  for (const part of work.input as unknown[]) {
                    if (!isObject(part) || part.type !== "acpQueuedAttachmentV1") continue;
                    if (typeof part.id !== "string" || !/^[a-f0-9-]{36}$/.test(part.id))
                      throw new Error("invalid-queued-upload-id");
                    ids.push(part.id);
                  }
                  if (ids.length) add(work.originDeviceId, sessionId, work.originRequestId, ids);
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
            SELECT device_id,session_id,request_id,json_extract(evidence,'$.executionMode') AS mode
            FROM managed_commands WHERE phase='resolved'
              AND json_extract(evidence,'$.queuedSubmission.status')='dispatched'`)
                .iterate()) {
                if (serialQueueMode(row.mode))
                  add(row.device_id, String(row.session_id), row.request_id);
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
