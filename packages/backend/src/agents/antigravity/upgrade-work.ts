import {
  controlRequestFingerprint,
  workerReviewRequestFingerprint,
} from "../../control-delivery-trace";
import { traceAntigravityRecoveryBlocker } from "./admission-trace";
import type { AntigravityRecoveryBlocker } from "../../sessions/antigravity-recovery-evidence";
import { withManagedLedgerReader } from "../../managed-ledger";
import type { ManagedBinding } from "../../sessions/managed-binding-record";
import { AcpUndispatchedError } from "./antigravity-acp";
import { ANTIGRAVITY_EXECUTION_MODE as EXECUTION_MODE } from "./recovery-ledger";
import { exactBindingLease, hasNativeWriteAnchor } from "./upgrade-command-proof";
import {
  antigravityCommandCandidates,
  confirmedCreateInCurrentBoot,
  confirmedCreateReceipt,
  confirmedCurrentControl,
  verifiedCreateWithoutPrompt,
  readUpgradeCommandRecord as record,
  type UpgradeCommandRow as CommandRow,
  type AntigravityCommandCandidate,
} from "./upgrade-command-candidates";
import { antigravityCreateInProgress } from "./create-first-write";
import { currentUnsentAntigravityTask } from "./upgrade-derived-work";
import { isSerialQueueControl } from "../../sessions/serial-session-queue";

type Host = { dataDir: string; runtimeBootId: string | undefined };

type JsonRecord = Record<string, unknown>;

function isSettledWithoutWrite(result: JsonRecord | undefined) {
  return (
    result?.controlOutcome === "not-dispatched" &&
    result.accepted === false &&
    result.completed === false
  );
}

function isCompleted(result: JsonRecord | undefined) {
  return result?.accepted === true && result.completed === true;
}

function verifiedZeroWrite(
  row: CommandRow,
  evidence: JsonRecord,
  result: JsonRecord | undefined,
  sessionId: string | undefined,
) {
  return (
    row.phase === "resolved" &&
    row.claim_version === 1 &&
    isSettledWithoutWrite(result) &&
    result?.requestId === row.request_id &&
    result.sessionId === sessionId &&
    typeof evidence.runtimeBootId === "string" &&
    evidence.runtimeBootId.length > 0 &&
    result.runtimeBootId === evidence.runtimeBootId &&
    !hasNativeWriteAnchor(evidence)
  );
}

// A parent terminal can corroborate a settled receipt. It cannot settle outstanding work.
function verifiedSettledSend(
  row: CommandRow,
  evidence: JsonRecord,
  result: JsonRecord | undefined,
  binding: ManagedBinding,
  database?: string,
  currentBoot?: string,
) {
  const terminal = evidence.agyPromptTerminal;
  return (
    row.phase === "resolved" &&
    row.claim_version === 1 &&
    evidence.operation === "send" &&
    row.session_id === binding.sessionId &&
    exactBindingLease(evidence, binding) &&
    evidence.workspaceId === binding.workspaceId &&
    typeof evidence.cliDatabaseIdentity === "string" &&
    evidence.cliDatabaseIdentity.length > 0 &&
    (database === undefined || database === evidence.cliDatabaseIdentity) &&
    typeof evidence.runtimeBootId === "string" &&
    evidence.runtimeBootId.length > 0 &&
    result?.requestId === row.request_id &&
    result.sessionId === binding.sessionId &&
    result.runtimeBootId === evidence.runtimeBootId &&
    result.accepted === true &&
    (result.completed === true ||
      (currentBoot !== undefined &&
        evidence.runtimeBootId === currentBoot &&
        result.completed === false)) &&
    (result.controlOutcome === undefined || result.controlOutcome === "accepted") &&
    terminal !== null &&
    typeof terminal === "object" &&
    "rpcId" in terminal &&
    typeof terminal.rpcId === "string" &&
    /^[1-9][0-9]{0,18}$/.test(terminal.rpcId) &&
    "outcome" in terminal &&
    terminal.outcome === "completed" &&
    "at" in terminal &&
    typeof terminal.at === "number" &&
    Number.isSafeInteger(terminal.at) &&
    terminal.at >= binding.createdAt
  );
}

function verifiedSettingsCompletion(
  row: CommandRow,
  evidence: JsonRecord,
  result: JsonRecord | undefined,
  binding: ManagedBinding,
) {
  return (
    evidence.operation === "settings" &&
    row.phase === "resolved" &&
    row.claim_version === 1 &&
    row.session_id === binding.sessionId &&
    exactBindingLease(evidence, binding) &&
    typeof evidence.runtimeBootId === "string" &&
    evidence.runtimeBootId.length > 0 &&
    result?.requestId === row.request_id &&
    result.sessionId === binding.sessionId &&
    result.runtimeBootId === evidence.runtimeBootId &&
    isCompleted(result) &&
    (result.controlOutcome === undefined || result.controlOutcome === "accepted") &&
    !hasNativeWriteAnchor(evidence)
  );
}

function validBindingEvidence(evidence: JsonRecord, binding: ManagedBinding) {
  if (
    evidence.operation === "create" &&
    evidence.nativeId === undefined &&
    evidence.agyCreateSessionId === undefined &&
    evidence.agyLease === undefined
  )
    return true;
  const lease = evidence.agyLease;
  if (
    evidence.nativeId !== binding.nativeId ||
    lease === null ||
    typeof lease !== "object" ||
    Array.isArray(lease)
  )
    return false;
  const row = lease as Record<string, unknown>;
  return (
    row.bindingHostId === binding.hostId &&
    row.slotId === binding.slotId &&
    (row.bindingCreatedAt === undefined || row.bindingCreatedAt === binding.createdAt)
  );
}

function isUnattributedControlRefusal(
  row: CommandRow,
  evidence: JsonRecord,
  result: JsonRecord | undefined,
  binding: ManagedBinding,
) {
  return (
    (evidence.operation === "send" || evidence.operation === "settings") &&
    row.session_id === binding.sessionId &&
    evidence.nativeId === undefined &&
    evidence.agyLease === undefined &&
    verifiedZeroWrite(row, evidence, result, binding.sessionId)
  );
}

function isQueueBookkeeping(
  row: CommandRow,
  evidence: JsonRecord,
  result: JsonRecord | undefined,
  binding: ManagedBinding,
) {
  // A queued draft can survive recovery. Its native dispatch has a separate send claim.
  return (
    row.claim_version === 1 &&
    row.phase === "resolved" &&
    row.session_id === binding.sessionId &&
    isSerialQueueControl(evidence.operation) &&
    typeof evidence.runtimeBootId === "string" &&
    evidence.runtimeBootId.length > 0 &&
    result?.requestId === row.request_id &&
    result.runtimeBootId === evidence.runtimeBootId &&
    result.sessionId === binding.sessionId &&
    ((evidence.nativeId === undefined && evidence.agyLease === undefined) ||
      exactBindingLease(evidence, binding)) &&
    result.accepted === true &&
    result.controlOutcome !== "unknown" &&
    result.controlOutcome !== "not-dispatched" &&
    !hasNativeWriteAnchor(evidence)
  );
}

function oldCommandIsUnsettled(
  row: { phase: string; evidence: string | null; result: string | null },
  runtimeBootId: string | undefined,
) {
  const evidence = record(row.evidence);
  const result = record(row.result);
  if (typeof evidence?.runtimeBootId !== "string") return true;
  if (evidence.runtimeBootId === runtimeBootId) return false;
  if (row.phase === "dispatched") return true;
  if (isSettledWithoutWrite(result) || isCompleted(result)) return false;
  return result?.controlOutcome === "unknown" || result?.accepted === true;
}

function commandBlocker(
  row: CommandRow,
  binding: ManagedBinding,
  reason: AntigravityRecoveryBlocker["reason"],
  expose = true,
): AntigravityRecoveryBlocker {
  const evidence = record(row.evidence);
  const result = record(row.result);
  // Workspace-wide create claims may block a target before the session is known.
  // Only disclose a request number when the original record identifies this session.
  const owned =
    (result?.sessionId === undefined || result.sessionId === binding.sessionId) &&
    (row.session_id === binding.sessionId ||
      (row.session_id === `antigravity-create:${row.request_id}` &&
        evidence?.agyCreateSessionId === binding.sessionId));
  const numbered =
    controlRequestFingerprint(row.request_id) ?? workerReviewRequestFingerprint(row.request_id);
  return { reason, ...(expose && owned && numbered && { blockingRequestId: row.request_id }) };
}

function unresolvedCandidate(
  candidate: AntigravityCommandCandidate,
  binding: ManagedBinding,
  host: Host,
  activeControl?: string,
): AntigravityRecoveryBlocker | null {
  const {
    row,
    evidence,
    result,
    linkedCreate,
    workspaceCreate,
    derived,
    missingCommand,
    conflict,
  } = candidate;
  const boot = host.runtimeBootId;
  if (missingCommand && derived && currentUnsentAntigravityTask(derived)) return null;
  if (conflict)
    return commandBlocker(
      row,
      binding,
      linkedCreate || workspaceCreate
        ? "first-write-unverified"
        : missingCommand || derived
          ? "derived-work-unverified"
          : "old-binding-unverified",
      false,
    );
  if (!evidence) return { reason: "old-binding-unverified" };
  if (workspaceCreate) {
    if (
      boot &&
      evidence.runtimeBootId === boot &&
      row.phase === "prepared" &&
      row.claim_version === 1 &&
      row.result === null &&
      antigravityCreateInProgress(host.dataDir, row.request_id, row.evidence)
    )
      return null;
    return verifiedCreateWithoutPrompt(row, evidence, result, false)
      ? null
      : { reason: "old-outcome-unconfirmed" };
  }
  if (linkedCreate) {
    if (
      confirmedCreateReceipt(row, evidence, result, binding.sessionId) ||
      verifiedCreateWithoutPrompt(row, evidence, result, true)
    )
      return null;
    return commandBlocker(row, binding, "first-write-unverified");
  }
  if (
    isQueueBookkeeping(row, evidence, result, binding) ||
    verifiedSettledSend(row, evidence, result, binding, undefined, boot) ||
    verifiedSettingsCompletion(row, evidence, result, binding)
  )
    return null;
  if (boot && evidence.runtimeBootId === boot) {
    if (
      !derived &&
      row.phase === "prepared" &&
      row.result === null &&
      row.claim_version === 1 &&
      !hasNativeWriteAnchor(evidence)
    )
      return null;
    if (
      activeControl === row.request_id &&
      (row.phase === "prepared" || row.phase === "dispatched") &&
      row.result === null &&
      row.claim_version === 1
    )
      return null;
    if (
      confirmedCurrentControl(candidate, binding, boot) &&
      !(derived?.queue && result?.accepted === true && !hasNativeWriteAnchor(evidence))
    )
      return null;
    // Same-host restart is already serialized by the shared connection. A history
    // probe must reach that gate to report a busy read rather than a lost source.
    if (
      !derived &&
      evidence.operation === "worker-restart" &&
      row.phase === "dispatched" &&
      row.result === null
    )
      return null;
  }
  if (derived && !verifiedZeroWrite(row, evidence, result, binding.sessionId))
    return commandBlocker(row, binding, "old-outcome-unconfirmed");
  const valid = validBindingEvidence(evidence, binding);
  if (!valid && isUnattributedControlRefusal(row, evidence, result, binding)) return null;
  if (!valid)
    return {
      ...commandBlocker(row, binding, "old-binding-unverified"),
      ...(oldCommandIsUnsettled(row, boot) && { outcomeUnconfirmed: true as const }),
    };
  return (hasNativeWriteAnchor(evidence) &&
    (isSettledWithoutWrite(result) || isSerialQueueControl(evidence.operation))) ||
    oldCommandIsUnsettled(row, boot)
    ? commandBlocker(row, binding, "old-outcome-unconfirmed")
    : null;
}

/**
 * Old AGY work is admissible only after every old command and derived task has a
 * durable no-write or completed result. This check is read-only and fail-closed.
 */
export function antigravityUpgradeBlocker(
  host: Host,
  binding: ManagedBinding,
  activeControl?: string,
): AntigravityRecoveryBlocker | null {
  if (binding.storageScope !== "shared-slot") return null;
  try {
    const result = withManagedLedgerReader(
      host.dataDir,
      (database) => {
        for (const candidate of antigravityCommandCandidates(database, binding)) {
          const blocker = unresolvedCandidate(candidate, binding, host, activeControl);
          if (blocker) return blocker;
        }
        return false;
      },
      "no-wait",
    );
    return result === false ? null : (result ?? { reason: "ledger-unavailable" });
  } catch {
    return { reason: "ledger-unavailable" };
  }
}

export function hasAntigravityUpgradeWork(host: Host, binding: ManagedBinding): boolean {
  return antigravityUpgradeBlocker(host, binding) !== null;
}

export function assertAntigravityOrdinaryAttachment(
  host: Host,
  binding: ManagedBinding,
  database: string | null,
  send: boolean,
): void {
  const blocker = database
    ? antigravityResumeBlocker(host, binding, database, send ? "send" : "read")
    : { reason: "native-store-unverified" as const };
  if (blocker) {
    traceAntigravityRecoveryBlocker(
      { stage: "upgrade-admission", result: blocker.reason },
      blocker,
      performance.now(),
    );
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
  }
}

/** A pre-prompt create receipt proves absence of old prompt work for this target only. */
export function antigravityResumeBlocker(
  host: Host,
  binding: ManagedBinding,
  cliDatabaseIdentity: string,
  ordinary?: "read" | "send",
): AntigravityRecoveryBlocker | null {
  try {
    const verdict = withManagedLedgerReader(
      host.dataDir,
      (database) => {
        const candidates = [...antigravityCommandCandidates(database, binding)];
        for (const candidate of candidates) {
          const blocker = unresolvedCandidate(candidate, binding, host);
          if (blocker) return blocker;
        }
        let createdInThisBoot = false;
        let crossBootWork = false;
        if (ordinary) {
          for (const candidate of candidates) {
            const { row, evidence, result, linkedCreate, missingCommand, workspaceCreate } =
              candidate;
            if (missingCommand || (workspaceCreate && row.phase === "prepared")) continue;
            if (
              evidence?.runtimeBootId !== undefined &&
              evidence.runtimeBootId === host.runtimeBootId
            ) {
              createdInThisBoot ||= confirmedCreateInCurrentBoot(
                candidate,
                host.runtimeBootId,
                binding.sessionId,
              );
              continue;
            }
            if (
              evidence &&
              ((!linkedCreate && verifiedCreateWithoutPrompt(row, evidence, result, false)) ||
                isUnattributedControlRefusal(row, evidence, result, binding))
            )
              continue;
            if (ordinary === "read") return commandBlocker(row, binding, "first-write-unverified");
            crossBootWork = true;
          }
          if (createdInThisBoot && !crossBootWork) return true;
          if (ordinary === "read") return { reason: "first-write-unverified" as const };
        }
        let originalSourceVerified = false;
        for (const { row, evidence, result, linkedCreate, missingCommand } of candidates) {
          if (missingCommand) continue;
          if (!evidence)
            return commandBlocker(
              row,
              binding,
              linkedCreate ? "first-write-unverified" : "old-binding-unverified",
            );
          if (isQueueBookkeeping(row, evidence, result, binding)) continue;
          if (
            verifiedSettledSend(
              row,
              evidence,
              result,
              binding,
              cliDatabaseIdentity,
              ordinary === "send" ? host.runtimeBootId : undefined,
            ) ||
            verifiedSettingsCompletion(row, evidence, result, binding)
          )
            continue;
          if (
            evidence.operation === "create" &&
            evidence.agyCreateSessionId !== binding.sessionId
          ) {
            if (!linkedCreate && verifiedCreateWithoutPrompt(row, evidence, result, false))
              continue;
            return commandBlocker(row, binding, "first-write-unverified");
          }
          if (
            (evidence.nativeId !== undefined || evidence.agyLease !== undefined) &&
            !exactBindingLease(evidence, binding)
          )
            return commandBlocker(row, binding, "old-binding-unverified");
          if (
            !verifiedZeroWrite(
              row,
              evidence,
              result,
              evidence.operation === "create" ? undefined : binding.sessionId,
            )
          )
            return commandBlocker(
              row,
              binding,
              evidence.operation === "create"
                ? "first-write-unverified"
                : "old-outcome-unconfirmed",
            );
          if (evidence.operation === "create") {
            if (
              !exactBindingLease(evidence, binding) ||
              evidence.cliDatabaseIdentity !== cliDatabaseIdentity ||
              row.session_id !== `antigravity-create:${row.request_id}` ||
              evidence.agyFirstPromptWritten !== false ||
              originalSourceVerified
            )
              return commandBlocker(row, binding, "first-write-unverified");
            originalSourceVerified = true;
          }
        }
        return originalSourceVerified || { reason: "first-write-unverified" as const };
      },
      "no-wait",
    );
    return verdict === true ? null : (verdict ?? { reason: "ledger-unavailable" });
  } catch {
    return { reason: "ledger-unavailable" };
  }
}

export function assertAntigravityUpgradeAdmission(
  host: Host,
  binding: ManagedBinding,
  activeControl?: string,
): void {
  const started = performance.now();
  const blocker = antigravityUpgradeBlocker(host, binding, activeControl);
  if (!blocker) return;
  traceAntigravityRecoveryBlocker(
    { stage: "upgrade-admission", result: blocker.reason },
    blocker,
    started,
  );
  throw new AcpUndispatchedError("control-outcome-unconfirmed");
}
