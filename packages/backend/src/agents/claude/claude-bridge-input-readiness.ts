import type { ClaudeBridgeSnapshot } from "@agentkib/runtime-protocol";
import { z } from "zod";
import type { UnknownManagedCommand } from "../../managed-ledger";
import type { ClaudeBridgeTarget } from "./claude-bridge";

const commandId = z.string().uuid();

export function verifiedTerminalInputIdle(snapshot: ClaudeBridgeSnapshot): boolean {
  return (
    snapshot.status === "idle" &&
    snapshot.capabilities.read &&
    snapshot.capabilities.send &&
    !snapshot.currentTurnId &&
    !snapshot.waiting &&
    !snapshot.compacting &&
    !snapshot.modelPickerOpen &&
    snapshot.outbox.length === 0
  );
}

export function precedesTerminalIdleSnapshot(
  evidence: Record<string, unknown> | null,
  binding: { bindingId: string; target: ClaudeBridgeTarget },
  runtimeBootId: string,
  idleRevision: number | undefined,
): boolean {
  if (
    idleRevision === undefined ||
    !evidence ||
    evidence.executionMode !== "claude-follower" ||
    evidence.bindingId !== binding.bindingId ||
    evidence.nativeId !== binding.target.nativeId ||
    evidence.workspaceId !== binding.target.workspaceId ||
    !commandId.safeParse(evidence.commandId).success ||
    !["send", "steer", "queue-add"].includes(String(evidence.operation)) ||
    typeof evidence.runtimeBootId !== "string" ||
    !evidence.runtimeBootId
  )
    return false;
  return (
    evidence.runtimeBootId !== runtimeBootId ||
    (typeof evidence.expectedRevision === "number" &&
      Number.isSafeInteger(evidence.expectedRevision) &&
      evidence.expectedRevision < idleRevision)
  );
}

export function observeLateTerminalSend(
  row: { inflight: { commandId: string; requestId: string; turnId: string | null } | null },
  input: { commandId: string; status: string; turnId?: string },
  claim: UnknownManagedCommand | undefined,
  completed: ReadonlyMap<string, boolean>,
) {
  const inflight = row.inflight?.commandId === input.commandId ? row.inflight : null;
  const requestId =
    inflight?.requestId ?? (claim?.evidence?.operation === "send" ? claim.requestId : undefined);
  if (!requestId) return;
  const turnId = input.status === "accepted" ? input.turnId : undefined;
  if (!turnId && input.status !== "rejected") return;
  const completedTurns = claim?.evidence?.completedTurns;
  const done =
    !!turnId &&
    (completed.has(turnId) || (Array.isArray(completedTurns) && completedTurns.includes(turnId)));
  if (inflight) {
    if (turnId && !done) inflight.turnId = turnId;
    else row.inflight = null;
  }
  return { requestId, accepted: !!turnId, done, saveBinding: !!inflight };
}
