import { openManagedLedger } from "../../../../packages/backend/src/managed-ledger";

/** Inject persisted pre-upgrade or conflicting evidence without going through current admission. */
export function persistScheduledClaimFixture(
  dataDir: string,
  requestId: string,
  sessionId: string,
  fingerprint: string,
  deviceId: string | null,
  evidence: Record<string, unknown>,
): null {
  const database = openManagedLedger(dataDir, true);
  if (!database) throw new Error("Expected a fixture database");
  try {
    database
      .prepare(`INSERT INTO managed_commands
      (request_id,session_id,fingerprint,device_id,phase,claim_version,evidence,result)
      VALUES (?,?,?,?,'prepared',1,?,NULL)`)
      .run(requestId, sessionId, fingerprint, deviceId ?? "", JSON.stringify(evidence));
    return null;
  } finally {
    database.close();
  }
}
