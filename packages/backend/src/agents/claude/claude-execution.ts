import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { ClaudeBridge } from "./claude-bridge";
import type { ClaudeManagedReadOwner } from "./claude-managed-read";
import type { ClaudeManagedRunnerProcess } from "./claude-managed-runner";
import type { ClaudeRecord } from "./claude-managed-record";
import type { UnknownManagedCommands } from "../../managed-ledger";
import type { SessionReaders } from "../../session-readers";
import { readClaudeLatestPrompt } from "./claude-terminal-turn-evidence";
import type { ClaudeHostWork } from "./claude-host-state";
import { claudeCommandKind, claudeHasPendingOwnership } from "./claude-receipt-scope";

export function claudeReleaseHasPendingInput(
  dataDir: string,
  sessionId: string,
  work: readonly ClaudeHostWork[] | undefined,
): boolean {
  return (
    work?.some((item) => item.status === "claimed" || item.status === "dispatched") === true ||
    claudeHasPendingOwnership(dataDir, sessionId, true)
  );
}

export function claudeReleaseOwnerAvailable(ownershipReason: unknown, terminalHandover: boolean) {
  // Only the explicit return can proceed while the original interactive terminal is open.
  return !ownershipReason || (terminalHandover && ownershipReason === "claude-owner-busy");
}

export function assertClaudeBridgeUnclaimed(
  record: ClaudeRecord | null,
  runnerActive: boolean,
  commands: () => UnknownManagedCommands,
  binding?: { bindingId: string; workspaceId: string; nativeId?: string },
): void {
  if ((record?.terminalHandover && !record.released) || runnerActive)
    throw new Error("session-already-managed");
  if (
    (typeof record?.snapshot.reason === "string" &&
      record.snapshot.reason.startsWith("Claude process cleanup unconfirmed")) ||
    commands().some(({ evidence }) => {
      const kind = claudeCommandKind(evidence);
      if (kind !== "lease" && kind !== "unclassified") return false;
      // A terminal may report completion of its own dispatched input using the same binding.
      return !(
        binding &&
        evidence?.executionMode === "claude-follower" &&
        evidence.bindingId === binding.bindingId &&
        evidence.nativeId === binding.nativeId &&
        evidence.workspaceId === binding.workspaceId
      );
    })
  )
    throw new Error("control-outcome-unconfirmed");
}

type ClaudeCatalogExecution = { owned: boolean; commands: UnknownManagedCommands };
export type ClaudeCatalogFacts = {
  owners: Set<string>;
  commands: ReadonlyMap<string, UnknownManagedCommands>;
};

const hasPendingSteering = (snapshot: Record<string, unknown>): boolean =>
  Array.isArray(snapshot.pendingSteeringIds) && snapshot.pendingSteeringIds.length > 0;

/** A stored snapshot of a turn the CLI started by itself that had not ended when it was stored. */
export const interruptedSelfTurn = (snapshot: Record<string, unknown>): boolean =>
  snapshot.turnOrigin === "self" &&
  !hasPendingSteering(snapshot) &&
  ["running", "waiting-approval", "waiting-input"].includes(String(snapshot.status));

export function coldClaudeStatus(snapshot: Record<string, unknown>) {
  return typeof snapshot.reason === "string" &&
    snapshot.reason.startsWith("Claude process cleanup unconfirmed")
    ? "outcome-unknown"
    : "idle";
}

export function coldClaudeHandoverTurn(record: ClaudeRecord | null): string | undefined {
  if (!record?.terminalHandover || !record.adopted || record.released || record.fresh) return;
  // A completed opener says nothing about an accepted steer that may have run separately.
  if (hasPendingSteering(record.snapshot)) return;
  const { turnId, status, turnOrigin, terminalResult } = record.snapshot;
  if (status !== "outcome-unknown" || turnOrigin !== "host" || typeof turnId !== "string") return;
  if (
    terminalResult &&
    typeof terminalResult === "object" &&
    "turnId" in terminalResult &&
    terminalResult.turnId === turnId &&
    "success" in terminalResult &&
    terminalResult.success === false
  )
    return;
  return turnId || undefined;
}

export function settledClaudeSnapshot(snapshot: Record<string, unknown>, turnId: string | null) {
  return {
    ...snapshot,
    status: "idle",
    lastOutcome: turnId ? "succeeded" : null,
    reason: null,
    turnId,
    sendEnabled: true,
    stopEnabled: false,
    approvals: [],
    questions: [],
    streamText: "",
    streamTextTruncated: false,
    activity: null,
    apiRetry: null,
    revision: Number(snapshot.revision ?? 0) + 1,
  };
}

export function claudeLiveOwner(
  record: ClaudeRecord,
  runner: ClaudeManagedRunnerProcess | undefined,
  starting: boolean,
) {
  return {
    record,
    runner,
    starting,
    pid: runner?.hasWorker ? runner.processId : null,
    startupPending: runner?.startupPending === true,
  };
}

export function sameClaudeLiveOwner(
  previous: ReturnType<typeof claudeLiveOwner>,
  current: ReturnType<typeof claudeLiveOwner>,
) {
  const { record: before } = previous;
  const { record: after } = current;
  return (
    before.createdAt === after.createdAt &&
    before.nativeId === after.nativeId &&
    before.home === after.home &&
    before.workspaceId === after.workspaceId &&
    before.workspace === after.workspace &&
    before.released === after.released &&
    previous.runner === current.runner &&
    previous.pid === current.pid &&
    previous.startupPending === current.startupPending &&
    previous.starting === current.starting
  );
}

/** A retired runner's saved plan is displayable only for the current native round. */
export async function observeClaudeRetiredPlan(
  { record, runner, starting }: ReturnType<typeof claudeLiveOwner>,
  sessions: Pick<SessionReaders, "verifiedClaudeControlTarget">,
): Promise<string | undefined> {
  if (record.released || starting || runner?.hasWorker) return;
  const { status, turnId, planProgress } = runner?.state ?? record.snapshot;
  if (
    status !== "idle" ||
    typeof turnId !== "string" ||
    !turnId ||
    !planProgress ||
    typeof planProgress !== "object" ||
    !("turnId" in planProgress) ||
    planProgress.turnId !== turnId
  )
    return;
  try {
    const file = sessions.verifiedClaudeControlTarget(record.nativeId, record.workspace);
    return (await readClaudeLatestPrompt(file, record.nativeId)) === turnId ? turnId : undefined;
  } catch {
    // An unavailable or changed transcript cannot confirm the plan.
    return undefined;
  }
}

export function claudeManagedLiveSnapshot(
  record: Pick<ClaudeRecord, "snapshot" | "released">,
  hasWorker: boolean,
  unconfirmed: boolean,
  cleanupUnconfirmed: boolean,
  retiredPlanTurn: string | undefined,
): Record<string, unknown> {
  const { snapshot, released } = record;
  if (unconfirmed || cleanupUnconfirmed)
    return {
      ...snapshot,
      status: "outcome-unknown",
      sendEnabled: false,
      stopEnabled: false,
      approvals: [],
      questions: [],
      streamText: "",
      // A pending command takes precedence over a process cleanup diagnostic.
      reason: unconfirmed ? "control-outcome-unconfirmed" : snapshot.reason,
    };
  const live: Record<string, unknown> =
    !hasWorker && snapshot.status !== "idle"
      ? { ...settledClaudeSnapshot(snapshot, null), revision: snapshot.revision }
      : { ...snapshot };
  if (
    !hasWorker &&
    live.planProgress &&
    (snapshot.status !== "idle" || !retiredPlanTurn || live.turnId !== retiredPlanTurn)
  )
    live.planProgress = null;
  if (released && live.status !== "outcome-unknown")
    return { ...live, status: "idle", reason: null, sendEnabled: true };
  return live;
}

/** A retained credential lets Claude reconnect. Only a lease or an unsettled bridge command
 * claims execution on the terminal side. Managed ownership survives runner retirement. */
export function claudeExecutionSource(
  id: string,
  managed: Pick<ClaudeManagedReadOwner, "managedWorkspace"> | undefined,
  bridge: Pick<ClaudeBridge, "claimsExecution"> | undefined,
  catalog?: ClaudeCatalogExecution,
): "terminal" | "agentkib" | null {
  if (bridge?.claimsExecution(id, catalog?.commands)) return "terminal";
  return (catalog?.owned ?? Boolean(managed?.managedWorkspace(id))) ? "agentkib" : null;
}

export function projectClaudeWorkerTerminalLive(
  bridge: Pick<ClaudeBridge, "terminalHandoverSource">,
  id: string,
  live: Record<string, unknown>,
): Record<string, unknown> {
  const reason = REMOTE_ERROR_CODES.controlOutcomeUnconfirmed;
  // A receipt can retain terminal ownership after the connection is gone.
  if (live.executionLocation !== null || bridge.terminalHandoverSource(id)?.reason !== reason)
    return live;
  return { ...live, status: "outcome-unknown", reason };
}
