import type { DatabaseSync } from "node:sqlite";
import { verifyManagedBindingRegistrationSchema } from "../../sessions/managed-bindings";
import {
  registrationColumnsWritable,
  registrationKeysSupported,
} from "../../sessions/registration-constraints";
import { AcpUndispatchedError } from "./antigravity-acp";
import { readCreateOriginSql } from "./create-origin-binding";

export const claimMatch = `request_id=$requestId AND session_id=$claimId AND device_id=$deviceId
  AND fingerprint=$fingerprint AND claim_version=1 AND evidence=$evidence`;

// A private create can only transition from its unpreserved preimage.
export const privateCreatePending = ` AND ledger_row_state=phase
  AND preservation_state='not-applicable' AND settlement_state='pending'`;

export const selectPreparedCreateSql = (pending: string) =>
  `SELECT request_id,submitted_intent_snapshot FROM managed_commands
    WHERE ${claimMatch} AND phase='prepared' AND result IS NULL${pending}`;

export const dispatchCreateSql = (pending: string) =>
  `UPDATE managed_commands SET phase='dispatched',ledger_row_state='dispatched', evidence=json_patch(evidence,$association)
    WHERE ${claimMatch} AND phase='prepared' AND result IS NULL${pending} RETURNING evidence`;

export const selectDispatchedPrivateCreateSql = `SELECT request_id,submitted_intent_snapshot FROM managed_commands
  WHERE ${claimMatch} AND phase='dispatched' AND result IS NULL${privateCreatePending}`;

export const selectCreateSettlementSql = (pending: string) =>
  `SELECT request_id,evidence FROM managed_commands WHERE ${claimMatch} AND phase=$phase AND result IS NULL${pending}`;

export const selectCreateSnapshotSql =
  "SELECT submitted_intent_snapshot FROM managed_commands WHERE request_id=? AND session_id=? AND device_id=? AND fingerprint=?";

export const settleCreateSql = (pending: string, association: boolean) =>
  `UPDATE managed_commands SET phase='resolved',ledger_row_state='resolved',preservation_state=$preservation,settlement_state=$settlement,result=$result
    ${association ? ",evidence=json_patch(evidence,$association)" : ""}
    WHERE ${claimMatch} AND phase=$phase AND result IS NULL${pending}`;

export const replaySettledCreateSql = `SELECT result FROM managed_commands
  WHERE ${claimMatch} AND phase='resolved' AND json_valid(result)`;

const originInsertColumns = [
  "session_id",
  "create_request_id",
  "native_id",
  "device_id",
  "workspace_id",
  "runtime_boot_id",
  "cli_database_identity",
  "request_fingerprint",
  "claim_id",
  "created_at",
  "origin_state",
];
export const insertCreateOriginSql = `INSERT INTO managed_session_origins
  (${originInsertColumns.join(",")})
  VALUES(?,?,?,?,?,?,?,?,?,?,?)`;

function hasPrimaryKey(database: DatabaseSync, table: string, column: string) {
  const keys = database.prepare("SELECT name FROM pragma_table_info(?) WHERE pk>0").all(table);
  return keys.length === 1 && keys[0]?.name === column;
}

function hasUniqueKey(database: DatabaseSync, column: string) {
  return Boolean(
    database
      .prepare(`SELECT 1 FROM pragma_index_list('managed_session_origins') AS idx
    WHERE idx."unique"=1 AND idx.partial=0
      AND (SELECT count(*) FROM pragma_index_info(idx.name))=1
      AND EXISTS (SELECT 1 FROM pragma_index_info(idx.name) WHERE name=?)`)
      .get(column),
  );
}

/** Compile the statements the create transaction will actually execute. */
export function verifyPrivateCreateRegistration(
  database: DatabaseSync,
  { requestId, claimId }: { requestId: string; claimId: string },
) {
  for (const sql of [
    selectPreparedCreateSql(privateCreatePending),
    dispatchCreateSql(privateCreatePending),
    selectDispatchedPrivateCreateSql,
    selectCreateSettlementSql(privateCreatePending),
    selectCreateSnapshotSql,
    replaySettledCreateSql,
    settleCreateSql(privateCreatePending, false),
    insertCreateOriginSql,
    readCreateOriginSql,
  ])
    database.prepare(sql);
  if (
    !hasPrimaryKey(database, "managed_commands", "request_id") ||
    !hasPrimaryKey(database, "managed_session_origins", "session_id") ||
    !hasUniqueKey(database, "create_request_id") ||
    !hasUniqueKey(database, "claim_id") ||
    !registrationKeysSupported(database, "managed_commands", 1) ||
    !registrationKeysSupported(database, "managed_session_origins", 3) ||
    !registrationColumnsWritable(database, "managed_session_origins", originInsertColumns) ||
    database
      .prepare(`SELECT count(*) AS count FROM sqlite_schema
      WHERE type='trigger' AND tbl_name='managed_commands' AND name IN
        ('managed_commands_submitted_intent_snapshot_immutable', 'managed_commands_submitted_intent_snapshot_delete')`)
      .get()?.count !== 2
  )
    throw new Error("invalid-create-registration");
  verifyManagedBindingRegistrationSchema(database);
  if (
    database
      .prepare("SELECT 1 FROM managed_session_origins WHERE create_request_id=? OR claim_id=?")
      .get(requestId, claimId)
  )
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
}
