import { lstatSync } from "node:fs";
import { withManagedLedgerReader } from "../../managed-ledger";
import { readClaudeForkHistory } from "./claude-fork-history";
import { CLAUDE_OWNER_DEVICES } from "./claude-host-control-input";
import type { ClaudeRecord } from "./claude-managed-record";
import { uuidPattern } from "./claude-quit-evidence";
import { CONTROL_TRANSCRIPT_LIMIT } from "./claude-transcript-proof";

type Source = Pick<ClaudeRecord, "id" | "nativeId" | "workspace" | "workspaceId">;
type Fork = Source & Pick<ClaudeRecord, "forkSourceNativeId" | "forkCutoff">;

/** Read only the authority and identity already recorded by the ordinary Claude fork operation. */
export async function claudeLeadForkCutoff(
  dataDir: string,
  deviceId: string,
  source: Source,
  fork: Fork,
  transcript: () => string,
): Promise<number> {
  const cutoff = fork.forkCutoff;
  if (
    !cutoff ||
    !uuidPattern.test(cutoff) ||
    !uuidPattern.test(fork.id) ||
    fork.id !== fork.nativeId ||
    fork.nativeId === source.nativeId ||
    fork.forkSourceNativeId !== source.nativeId ||
    fork.workspace !== source.workspace ||
    fork.workspaceId !== source.workspaceId
  )
    throw new Error("fork-request-conflict");

  const receiptDevices = CLAUDE_OWNER_DEVICES.has(deviceId)
    ? [...CLAUDE_OWNER_DEVICES]
    : [deviceId];
  const verified = withManagedLedgerReader(dataDir, (database) =>
    database
      .prepare(`
      SELECT 1 FROM managed_commands
      WHERE request_id=? AND session_id=? AND phase='resolved'
        AND device_id IN (${receiptDevices.map(() => "?").join(",")})
        AND json_valid(evidence) AND json_valid(result)
        AND json_extract(evidence,'$.operation')='fork'
        AND json_extract(evidence,'$.executionMode')='claude-managed'
        AND json_extract(evidence,'$.workspaceId')=?
        AND json_extract(result,'$.controlOutcome')='accepted'
        AND json_type(result,'$.accepted')='true' AND json_type(result,'$.completed')='true'
        AND json_extract(result,'$.sessionId')=? AND json_extract(result,'$.forkSourceSessionId')=?
    `)
      .get(fork.id, source.id, ...receiptDevices, source.workspaceId, fork.id, source.nativeId),
  );
  if (!verified) throw new Error("fork-request-conflict");
  const file = transcript();
  if (lstatSync(file, { bigint: true }).size > CONTROL_TRANSCRIPT_LIMIT)
    throw new Error("invalid-Claude-transcript");
  const { anchor } = await readClaudeForkHistory(file, source.nativeId, uuidPattern, true, cutoff);
  const at = anchor?.timestamp === undefined ? Number.NaN : Date.parse(anchor.timestamp);
  if (!Number.isFinite(at) || file !== transcript()) throw new Error("fork-cutoff-unavailable");
  return at;
}

export async function prepareClaudeLeadFork(
  dataDir: string,
  input: { sessionId: string; targetSessionId: string; deviceId: string },
  lookup: (id: string) => Fork | null,
  sessions: { verifiedClaudeControlTarget(nativeId: string, workspace: string): string },
) {
  const source = lookup(input.sessionId);
  const fork = lookup(input.targetSessionId);
  if (!source || !fork) throw new Error("fork-request-conflict");
  const signature = (row: Fork | null) =>
    row &&
    JSON.stringify([
      row.id,
      row.nativeId,
      row.workspace,
      row.workspaceId,
      row.forkSourceNativeId,
      row.forkCutoff,
    ]);
  const sourceSignature = signature(source);
  const forkSignature = signature(fork);
  const assertCurrent = () => {
    if (
      signature(lookup(source.id)) !== sourceSignature ||
      signature(lookup(fork.id)) !== forkSignature
    )
      throw new Error("fork-request-conflict");
  };
  const forkCutoffAt = await claudeLeadForkCutoff(dataDir, input.deviceId, source, fork, () =>
    sessions.verifiedClaudeControlTarget(source.nativeId, source.workspace),
  );
  assertCurrent();
  return { workspaceId: fork.workspaceId, forkCutoffAt, assertCurrent };
}
