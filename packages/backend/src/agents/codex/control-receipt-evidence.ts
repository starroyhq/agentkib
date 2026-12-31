import { codexPromptEvidence, codexStopRecorded } from "../../native-control-evidence";
import type { CodexAppServerSession } from "./codex-app-server";
import { readManagedQueue } from "./codex-quit-work";

export async function codexReceiptObserved(
  receipt: { operation: string; requestId: string; turnId?: unknown },
  nativeId: string,
  transcript: string | null,
  readQueue: CodexAppServerSession["request"],
): Promise<boolean> {
  if (transcript?.endsWith(".jsonl")) {
    const turnId = typeof receipt.turnId === "string" ? receipt.turnId : undefined;
    if (receipt.operation === "stop") return !!turnId && codexStopRecorded(transcript, turnId);
    if (receipt.operation === "steer" && !turnId) return false;
    const prompt = codexPromptEvidence(
      transcript,
      nativeId,
      receipt.requestId,
      receipt.operation === "steer" ? turnId : undefined,
    );
    if (prompt !== "missing") return prompt === "matched";
  }
  if (receipt.operation !== "queue-add") return false;
  const queue = await readManagedQueue({ request: readQueue }, nativeId, 100);
  return (
    queue.complete &&
    queue.data.some(
      (item) =>
        typeof item.id === "string" && !!item.id && item.clientUserMessageId === receipt.requestId,
    )
  );
}
