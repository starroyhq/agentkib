import { notifyManagedCommandResolution, openManagedLedger } from "../../managed-ledger";
import { DEVIN_EXECUTION_MODE } from "./devin-managed-runner";
import type { DevinManagementOperation } from "./devin-session-management";

type Command = {
  requestId: string;
  sessionId: string;
  operation: DevinManagementOperation;
  workspaceId: string;
  deviceId: string | undefined;
};

/* write-port: devin-management-receipts */
export function settleDevinManagement(
  dataDir: string,
  runtimeBootId: string,
  command: Command,
  accepted: boolean,
) {
  const { requestId, sessionId, deviceId, operation, workspaceId } = command;
  const result = {
    requestId,
    sessionId,
    runtimeBootId,
    accepted,
    completed: accepted,
    ...(accepted
      ? {
          controlOutcome: "accepted",
          reconciled: true,
          completionObserved: true,
          ...(operation === "delete" && { deleted: true }),
        }
      : { controlOutcome: "unknown", reason: "control-outcome-unconfirmed" }),
  };
  const database = openManagedLedger(dataDir);
  if (!database) return;
  try {
    const { changes } = database
      .prepare(`
        UPDATE managed_commands SET phase='resolved',result=?
        WHERE request_id=? AND session_id=? AND device_id=? AND phase='dispatched' AND result IS NULL
          AND json_extract(evidence,'$.operation')=?
          AND json_extract(evidence,'$.workspaceId')=?
          AND json_extract(evidence,'$.executionMode')=?
          AND json_extract(evidence,'$.runtimeBootId')=?`)
      .run(
        JSON.stringify(result),
        requestId,
        sessionId,
        deviceId ?? "",
        operation,
        workspaceId,
        DEVIN_EXECUTION_MODE,
        runtimeBootId,
      );
    if (!changes) return;
  } finally {
    database.close();
  }
  return result;
}

/** An earlier boot can release its fences, but cannot certify what the native writer did. */
export function retirePreviousDevinCommands(dataDir: string, runtimeBootId: string) {
  const database = openManagedLedger(dataDir);
  if (!database) return;
  let resolved: Array<{ request_id: string }>;
  try {
    resolved = database
      .prepare(`
        UPDATE managed_commands SET phase='resolved',result=json_object(
          'requestId',request_id,'sessionId',session_id,'runtimeBootId',json_extract(evidence,'$.runtimeBootId'),
          'accepted',json('false'),'completed',json('false'),
          'controlOutcome','unknown','reason','control-outcome-unconfirmed')
        WHERE phase='dispatched' AND result IS NULL AND CASE WHEN json_valid(evidence) THEN
          json_extract(evidence,'$.executionMode')=?
          AND json_extract(evidence,'$.operation') IN ('rename','delete','send','settings')
          AND json_type(evidence,'$.runtimeBootId')='text'
          AND json_extract(evidence,'$.runtimeBootId') NOT IN ('',?)
        END RETURNING request_id`)
      .all(DEVIN_EXECUTION_MODE, runtimeBootId) as typeof resolved;
  } finally {
    database.close();
  }
  for (const { request_id } of resolved) notifyManagedCommandResolution(dataDir, request_id);
}
