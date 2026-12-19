import {
  checkedQueuedAcpPrompt,
  isQueuedAcpAttachmentReference,
  queuedAcpUploadFingerprint,
} from "../acp-prompt-attachments";
import { withManagedLedgerReader } from "../managed-ledger";
import { hasNativeSerialQueueInput } from "./serial-queue-input";
import { serialQueueMode } from "./validate/serial-queue";
import { serialQueuePrefix } from "./worker-queue-withdrawal";

export type QueuedUploadCustody = {
  deviceId: string;
  sessionId: string;
  requestId: string;
  status: "queued" | "dispatched" | "completed" | "non-upload";
  turnId?: string;
  /** Original references from the queue item, retained after dispatch. */
  files?: { id: string; size: number; version: string; name: string; mime: string }[];
  /** Computable while the work still has its admission input. */
  fingerprint?: string;
};
function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

type UploadRequest = Pick<QueuedUploadCustody, "deviceId" | "sessionId" | "requestId">;

const unfinished = new Set(["pending", "claimed", "dispatched", "unknown"]);
const retired = new Set(["succeeded", "cancelled", "failed"]);
const attemptKey = (...identity: unknown[]) => JSON.stringify(identity);

/** A missing ledger is distinct from a readable ledger with no protected uploads. */
export function readQueuedUploadCustody(
  dataDir: string,
  pins: readonly UploadRequest[] = [],
): QueuedUploadCustody[] | null | undefined {
  try {
    return (
      withManagedLedgerReader(
        dataDir,
        (db) => {
          const owners: QueuedUploadCustody[] = [];
          const attempts = new Map<string, QueuedUploadCustody | null>();
          const queuedRequests = new Set<string>();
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
            const readOrigin = hasEvidence
              ? db.prepare(`
                  SELECT session_id,device_id,phase,json_extract(evidence,'$.executionMode') AS mode,
                    json_extract(evidence,'$.operation') AS operation,
                    json_extract(evidence,'$.workspaceId') AS workspace,
                    json_extract(evidence,'$.queuedSubmission.status') AS upload_status,
                    json_extract(evidence,'$.queuedSubmission.id') AS upload_item,
                    json_extract(evidence,'$.queuedSubmission.requestId') AS upload_attempt,
                    json_type(${result},'$.accepted')='true' AS accepted,
                    json_extract(${result},'$.queuedSubmission.id') AS item_id,
                    json_extract(${result},'$.queuedSubmission.clientUserMessageId') AS client_id
                  FROM managed_commands WHERE request_id=?`)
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
                  const active = unfinished.has(String(work.status));
                  const terminal = retired.has(String(work.status));
                  const plainText =
                    work.requiresAttachments === false &&
                    typeof work.input === "string" &&
                    ((active && !!work.input.trim()) || (terminal && work.input === ""));
                  if (plainText && typeof work.originRequestId !== "string") continue;
                  // Read by the original request alone. Using unverified owner fields
                  // in the lookup would hide the receipt that can contradict them.
                  const origin =
                    typeof work.originRequestId === "string"
                      ? readOrigin?.get(work.originRequestId)
                      : undefined;
                  if (typeof work.originRequestId === "string")
                    queuedRequests.add(work.originRequestId);
                  if (plainText) {
                    if (
                      origin &&
                      (origin.upload_status != null ||
                        origin.session_id !== sessionId ||
                        origin.device_id !== work.originDeviceId)
                    )
                      throw new Error("conflicting-text-upload-receipt");
                    if (typeof work.originDeviceId === "string")
                      add(work.originDeviceId, sessionId, work.originRequestId, {
                        status: "non-upload",
                      });
                    continue;
                  }
                  if (
                    typeof work.deviceId !== "string" ||
                    !work.deviceId ||
                    work.deviceId !== work.originDeviceId ||
                    (origin &&
                      (origin.session_id !== sessionId || origin.device_id !== work.originDeviceId))
                  )
                    throw new Error("conflicting-queued-upload-owner");
                  const mode = origin?.mode;
                  const nativeAttachments = mode === "codex-managed" || mode === "dsh-follower";
                  if (nativeAttachments) {
                    const attempt =
                      work.status === "succeeded" &&
                      typeof work.requiresAttachments === "boolean" &&
                      (work.input === "" || (Array.isArray(work.input) && !work.input.length)) &&
                      typeof work.requestId === "string" &&
                      work.requestId !== work.originRequestId
                        ? readOrigin?.get(work.requestId)
                        : undefined;
                    const nativeRetirement =
                      attempt?.session_id === sessionId &&
                      attempt.device_id === work.deviceId &&
                      attempt.mode === mode &&
                      typeof origin?.workspace === "string" &&
                      attempt.workspace === origin.workspace &&
                      attempt.operation === "send" &&
                      attempt.phase === "resolved" &&
                      attempt.accepted === 1 &&
                      attempt.upload_status == null;
                    if (
                      !origin ||
                      origin.phase !== "resolved" ||
                      origin.accepted !== 1 ||
                      (origin.operation !== "queue-add" && origin.operation !== "send") ||
                      (origin.item_id != null &&
                        (origin.item_id !== work.id ||
                          origin.client_id !== work.originRequestId)) ||
                      origin.upload_status != null ||
                      unexpectedMarker ||
                      hasReferences ||
                      !(
                        nativeRetirement ||
                        (active &&
                          hasNativeSerialQueueInput(mode, work.input, work.requiresAttachments))
                      )
                    )
                      throw new Error("unverified-non-acp-queue-input");
                    add(work.originDeviceId, sessionId, work.originRequestId, {
                      status: "non-upload",
                    });
                    continue;
                  }
                  if (
                    !origin ||
                    !serialQueueMode(mode) ||
                    origin.phase !== "resolved" ||
                    origin.accepted !== 1 ||
                    (origin.operation !== "queue-add" && origin.operation !== "send") ||
                    typeof work.id !== "string" ||
                    !work.id ||
                    origin.item_id !== work.id ||
                    origin.client_id !== work.originRequestId
                  )
                    throw new Error("unverified-queued-upload-origin");
                  if (work.status === "cancelled" || work.status === "failed") {
                    // Retiring the input is not, on its own, proof of release.
                    if (
                      work.input === "" &&
                      !unexpectedMarker &&
                      origin.upload_item === work.id &&
                      typeof work.requestId === "string" &&
                      origin.upload_attempt === work.requestId &&
                      (origin.upload_status === "cancelled" ||
                        origin.upload_status === "dispatched" ||
                        origin.upload_status === "completed")
                    )
                      continue;
                    throw new Error("invalid-terminal-upload-input");
                  }
                  if (!(active || work.status === "succeeded"))
                    throw new Error("invalid-queued-upload-status");
                  let files: QueuedUploadCustody["files"];
                  let fingerprint: string | undefined;
                  try {
                    if (unexpectedMarker || work.requiresAttachments === false)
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
                if (!serialQueueMode(row.mode)) throw new Error("invalid-queued-upload-mode");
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
            for (const pin of pins) {
              if (queuedRequests.has(pin.requestId)) continue;
              const origin = readOrigin?.get(pin.requestId);
              if (!origin || (origin.item_id == null && origin.upload_status == null)) continue;
              // A settled local pin cannot release an accepted item whose queue row is missing.
              const withdrawn =
                origin.session_id === pin.sessionId &&
                origin.device_id === pin.deviceId &&
                origin.phase === "resolved" &&
                origin.accepted === 1 &&
                serialQueueMode(origin.mode) &&
                (origin.operation === "queue-add" || origin.operation === "send") &&
                origin.client_id === pin.requestId &&
                typeof origin.item_id === "string" &&
                origin.item_id.length > 0 &&
                origin.upload_item === origin.item_id &&
                typeof origin.upload_attempt === "string" &&
                origin.upload_attempt.length > 0 &&
                origin.upload_status === "cancelled";
              if (!withdrawn)
                add(origin.device_id, String(origin.session_id), pin.requestId, {
                  status: "queued",
                });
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
