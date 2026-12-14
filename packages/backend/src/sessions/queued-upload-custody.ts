import {
  checkedQueuedAcpPrompt,
  isQueuedAcpAttachmentReference,
  queuedAcpUploadFingerprint,
} from "../acp-prompt-attachments";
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
  files?: { id: string; size: number; version: string; name: string; mime: string }[];
  /** Computable while the work still has its admission input. */
  fingerprint?: string;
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
            state: Pick<QueuedUploadCustody, "status" | "files" | "turnId" | "fingerprint">,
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
            const receiptColumns = new Set(
              db
                .prepare("SELECT name FROM pragma_table_info('managed_commands')")
                .all()
                .map(({ name }) => name),
            );
            // Compatibility: Ledgers without evidence cannot record a dispatched queue upload.
            const hasEvidence = receiptColumns.has("evidence");
            const result = receiptColumns.has("result") ? "result" : "NULL";
            const readMode = hasEvidence
              ? db.prepare(`SELECT json_extract(evidence,'$.executionMode') AS mode
                  FROM managed_commands WHERE request_id=? AND session_id=? AND device_id=?`)
              : undefined;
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
                  if (!isObject(work)) throw new Error("invalid-queued-upload-work");
                  const hasReferences =
                    Array.isArray(work.input) && work.input.some(isQueuedAcpAttachmentReference);
                  const unexpectedMarker =
                    work.requiresAttachments !== undefined &&
                    typeof work.requiresAttachments !== "boolean";
                  if (work.requiresAttachments === false && typeof work.input === "string")
                    continue;
                  const mode =
                    typeof work.originRequestId === "string" &&
                    typeof work.originDeviceId === "string"
                      ? readMode?.get(work.originRequestId, sessionId, work.originDeviceId)?.mode
                      : undefined;
                  const nativeAttachments = mode === "codex-managed" || mode === "dsh-follower";
                  if (!hasReferences && nativeAttachments) continue;
                  if (work.status === "cancelled" || work.status === "failed") {
                    // Only a terminal row with retired input is consistent with this state.
                    // The surviving receipt below still protects dispatched originals.
                    if (work.input === "" && !unexpectedMarker) continue;
                    throw new Error("invalid-terminal-upload-input");
                  }
                  if (!(unfinished.has(String(work.status)) || work.status === "succeeded"))
                    throw new Error("invalid-queued-upload-status");
                  let files: QueuedUploadCustody["files"];
                  let fingerprint: string | undefined;
                  try {
                    if (nativeAttachments || unexpectedMarker || work.requiresAttachments === false)
                      throw new Error("invalid-queued-upload-mode");
                    const parts = checkedQueuedAcpPrompt(work.input);
                    files = parts
                      .filter((part) => part.type === "acpAttachment")
                      .map(({ id, size, version, name, mime }) => ({
                        id,
                        size,
                        version,
                        name,
                        mime,
                      }));
                    const first = parts[0];
                    // A successful item's original reference list is archived without its text.
                    // Do not claim to have checked the admission fingerprint when text was retired.
                    if (first?.type === "text" || work.status !== "succeeded")
                      fingerprint = queuedAcpUploadFingerprint(
                        files.map(({ id }) => id),
                        first?.type === "text" ? first.text : "",
                      );
                  } catch {
                    // The independent requiresAttachments marker survives an unreadable or missing input.
                  }
                  const owner = add(work.originDeviceId, sessionId, work.originRequestId, {
                    status: work.status === "succeeded" ? "dispatched" : "queued",
                    files,
                    fingerprint,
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
            if (hasEvidence)
              for (const row of db
                .prepare(`
            SELECT device_id,session_id,request_id,json_extract(evidence,'$.executionMode') AS mode,
              json_extract(evidence,'$.queuedSubmission.id') AS item_id,
              json_extract(evidence,'$.queuedSubmission.requestId') AS attempt,
              json_extract(evidence,'$.queuedSubmission.turnId') AS turn_id,
              json_extract(evidence,'$.queuedSubmission.status') AS status,
              (json_type(${result},'$.accepted')='true'
                AND json_extract(${result},'$.queuedSubmission.id')=json_extract(evidence,'$.queuedSubmission.id')
                AND json_extract(${result},'$.queuedSubmission.clientUserMessageId')=request_id
                AND json_extract(evidence,'$.operation') IN ('send','queue-add')) AS accepted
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
                  if (
                    original.status === "dispatched" &&
                    status === "completed" &&
                    row.accepted === 1
                  ) {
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
