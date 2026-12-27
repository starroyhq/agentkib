import { observeManagedCommandCompletion } from "../../managed-ledger";

export function observeDshStoppedTurn(
  dataDir: string,
  sessionId: string,
  nativeId: string,
  runtimeId: string,
  turnId: string,
): void {
  observeManagedCommandCompletion(
    dataDir,
    sessionId,
    { permitMissingRequestId: true },
    {
      operation: "stop",
      executionMode: "dsh-follower",
      nativeId,
      runtimeId,
      turnId,
      stopGuard: "turn-scoped",
    },
    { accepted: true, completed: false, requestId: "", turnId },
  );
}
