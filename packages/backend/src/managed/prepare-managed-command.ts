import type { DatabaseSync } from "node:sqlite";
import { authorizeQueueEvidenceWrite } from "../sessions/queue-evidence-commit";
import {
  assertScheduledControlClaim,
  observeControlClaimPreparation,
} from "../sessions/control-claim-observation";
import { leadGenerationAtDelete } from "../orchestration/deleted-leads";

export function prepareManagedCommandInTransaction(
  database: DatabaseSync,
  requestId: string,
  sessionId: string,
  fingerprint: string,
  deviceId: string | null,
  evidence: Record<string, unknown>,
): void {
  assertScheduledControlClaim(database, requestId, sessionId, deviceId, fingerprint, evidence);
  observeControlClaimPreparation(requestId);
  authorizeQueueEvidenceWrite("prepare", requestId, requestId, [
    sessionId,
    deviceId,
    fingerprint,
    evidence,
  ]);
  const leadCreatedAt =
    evidence.operation === "delete" ? leadGenerationAtDelete(database, sessionId) : undefined;
  database
    .prepare(
      "INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,result,device_id,evidence,claim_version) VALUES(?,?,?,'prepared',NULL,?,?,1)",
    )
    .run(
      requestId,
      sessionId,
      fingerprint,
      deviceId ?? "",
      JSON.stringify(
        leadCreatedAt ? { ...evidence, projectAgentLeadCreatedAt: leadCreatedAt } : evidence,
      ),
    );
}
