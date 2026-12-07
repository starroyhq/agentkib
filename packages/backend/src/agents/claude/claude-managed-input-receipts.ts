import { acceptNativeControlReceipt, isPendingNativeReceipt } from "../../control-receipt";
import { readUnknownManagedCommands } from "../../managed-ledger";
import { captureClaudeTranscriptMark, readClaudeInputDelivery } from "./claude-input-delivery";
import type { ClaudeRecord } from "./claude-managed-record";
import { ORPHANED_CLAUDE_COMMAND } from "./claude-reconcile";
import { recoverStoredSteeringReceipt } from "./claude-steering-receipts";
import { measureClaudeSendStage } from "./claude-send-trace";
import { matchesClaudeResumeFile, type ClaudeResumeProof } from "./claude-transcript-proof";

type ClaudeManagedInputReceipts = {
  dataDir: string;
  bootId: string;
  load(id: string): ClaudeRecord | null;
  transcript(record: ClaudeRecord): string;
  refresh(id: string): Promise<unknown>;
  settledScheduledReceipt(id: string, requestId: string): boolean;
  deliveryChanged(id: string): void;
};

export const isClaudeTurnInput = (operation: unknown): boolean =>
  operation === "send" || operation === "steer" || operation === "queue-steer";

export function markClaudeManagedInput(
  record: ClaudeRecord,
  transcript: () => string,
  proof?: ClaudeResumeProof,
) {
  return measureClaudeSendStage("transcriptMs", () => {
    const claimedAt = Date.now();
    try {
      const reused =
        !record.fresh && proof?.nativeId === record.nativeId && proof.workspace === record.workspace
          ? captureClaudeTranscriptMark(proof.transcript, record.nativeId, (file) =>
              matchesClaudeResumeFile(proof, file),
            )
          : undefined;
      const transcriptMark =
        reused ??
        captureClaudeTranscriptMark(record.fresh ? undefined : transcript(), record.nativeId);
      return { claimedAt, transcriptMark };
    } catch {
      return { claimedAt };
    }
  });
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Project the device's original receipt, accepting only observed native delivery or completion. */
export async function reconcileClaudeManagedInputReceipt(
  value: unknown,
  deviceId: string,
  owner: ClaudeManagedInputReceipts,
): Promise<unknown> {
  if (
    !object(value) ||
    value.found !== true ||
    value.executionMode !== "claude-managed" ||
    typeof value.sessionId !== "string" ||
    typeof value.requestId !== "string"
  )
    return value;
  const ack = object(value.ack) ? value.ack : undefined;
  if (ack?.recovery === ORPHANED_CLAUDE_COMMAND) return value;
  const { sessionId, requestId } = value;
  const record = owner.load(sessionId);
  if (!record) return value;
  if (
    isPendingNativeReceipt(value) &&
    value.workspaceId === record.workspaceId &&
    isClaudeTurnInput(value.operation)
  ) {
    try {
      const file = owner.transcript(record);
      const evidence = readUnknownManagedCommands(owner.dataDir, record.id).find(
        (command) => command.requestId === requestId,
      )?.evidence;
      const proof = await readClaudeInputDelivery(
        file,
        record.nativeId,
        { requestId, kind: value.operation === "send" ? "send" : "steer" },
        { mark: evidence?.transcriptMark },
      );
      if (proof.status === "delivered") {
        const recovered = acceptNativeControlReceipt(owner.dataDir, deviceId, value);
        if (!isPendingNativeReceipt(recovered)) {
          owner.deliveryChanged(record.id);
          return recovered;
        }
      }
    } catch {
      // An unavailable or still unwritten transcript supplies no evidence.
    }
  }
  await owner.refresh(sessionId).catch(() => {
    // Live refresh can recover more evidence, but the device's durable receipt remains valid.
  });
  const current = owner.load(sessionId);
  const completionObserved = Boolean(
    value.completionObserved === true ||
    current?.completedRequests.includes(requestId) ||
    owner.settledScheduledReceipt(sessionId, requestId) ||
    (current &&
      (await recoverStoredSteeringReceipt(owner.dataDir, deviceId, current, value, () =>
        owner.transcript(current),
      ))),
  );
  const receipt: Record<string, unknown> = { ...value, completionObserved };
  if (typeof ack?.publicInputHash === "string") receipt.publicInputHash = ack.publicInputHash;
  if (
    completionObserved &&
    isClaudeTurnInput(value.operation) &&
    value.status === "unknown" &&
    current
  ) {
    receipt.ack = {
      accepted: true,
      completed: true,
      controlOutcome: "accepted",
      requestId,
      sessionId: current.id,
      sourceSessionId: current.nativeId,
      runtimeBootId: typeof value.runtimeBootId === "string" ? value.runtimeBootId : owner.bootId,
      completionObserved: true,
    };
    receipt.status = "accepted";
  }
  return receipt;
}
