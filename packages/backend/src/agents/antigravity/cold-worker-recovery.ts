import { AcpUndispatchedError } from "./antigravity-acp";
import { traceAntigravityAdmission, traceAntigravityRecoveryBlocker } from "./admission-trace";
import type { AntigravityAttachmentLifecycle } from "./attachment-lifecycle";
import { assertNoPendingAntigravityRepair } from "./resident-repair";
import type { AntigravitySessionHost } from "./session-host";
import type { AntigravityTargets } from "./session-target";
import type { AntigravitySharedBindings } from "./shared-binding";
import { antigravityResumeBlocker, antigravityUpgradeBlocker } from "./upgrade-work";
import {
  readAntigravityUpgradeBlockers,
  type AntigravityUpgradeBlockerScope,
} from "./upgrade-blocker-evidence";
import type {
  AntigravityRecoveryBlocker,
  AntigravityRecoveryCheck,
} from "../../sessions/antigravity-recovery-evidence";

type Recovery = {
  host: AntigravitySessionHost;
  targets: AntigravityTargets;
  shared: AntigravitySharedBindings;
  attachments: AntigravityAttachmentLifecycle;
  enabled: boolean;
};

const blocked = (reason: AntigravityRecoveryBlocker["reason"]) =>
  ({ status: "blocked", blocker: { reason } }) as const;

/** Inspect only the current evidence. The explicit send path independently authorizes frames. */
function inspectRecovery(
  { host, targets, shared, attachments, enabled }: Recovery,
  sessionId: string,
  workspaceId: string,
  assigned: () => boolean,
  summary = false,
): AntigravityRecoveryCheck {
  if (!enabled || !assigned()) return blocked("binding-unverified");
  const stages = {
    "binding-unverified": "recovery-binding",
    "native-store-unverified": "recovery-store",
    "repair-unconfirmed": "recovery-ledger",
    "connection-unverified": "recovery-transport",
  } as const;
  type StageFailure = keyof typeof stages;
  const check: { failure: StageFailure } = { failure: "binding-unverified" };
  let started = performance.now();
  function passed(next: StageFailure) {
    if (!summary)
      traceAntigravityAdmission({ stage: stages[check.failure], result: "verified" }, started);
    check.failure = next;
    started = performance.now();
  }
  try {
    const target = targets.boundRecoveryTarget(sessionId, workspaceId);
    const binding = target.binding;
    const existing = attachments.get(sessionId);
    passed("native-store-unverified");
    const proof = shared.source(binding);
    const initial = proof?.proveSharedWorkspace(target.nativeId, target.workspace);
    if (!initial?.cliDatabaseIdentity) throw new AcpUndispatchedError("session-unavailable");
    if (existing && existing.idleCliVersion.cliDatabaseIdentity !== initial.cliDatabaseIdentity)
      throw new AcpUndispatchedError("session-unavailable");
    const database = initial.cliDatabaseIdentity;
    passed("repair-unconfirmed");
    const blocker =
      antigravityUpgradeBlocker(host, binding) ??
      (!existing ? antigravityResumeBlocker(host, binding, database) : null);
    if (blocker) {
      if (!summary)
        traceAntigravityRecoveryBlocker(
          { stage: "recovery-ledger", result: blocker.reason },
          blocker,
          started,
        );
      return { status: "blocked", blocker };
    }
    assertNoPendingAntigravityRepair(host.dataDir, sessionId);
    passed("connection-unverified");
    if (attachments.pending(sessionId)) throw new AcpUndispatchedError("session-not-running");
    const owner = shared.connection(
      host.sessions.antigravityControlExecutable(),
      binding,
      "existing",
    )?.owner;
    if (!owner?.hasProcess) {
      if (!summary)
        traceAntigravityAdmission(
          { stage: "recovery-transport", result: "slot-startup-unverified" },
          started,
        );
      return blocked("slot-startup-unverified");
    }
    if (
      !owner.hasVerifiedTransport(binding.slotId) ||
      (existing &&
        (!existing.runner.connected ||
          existing.runner.snapshot().status === "outcome-unknown" ||
          existing.launchRevision !== host.launchRevision?.()))
    )
      throw new AcpUndispatchedError("session-not-running");
    if (!summary)
      traceAntigravityAdmission({ stage: "recovery-transport", result: "verified" }, started);
    return { status: "verified", attachment: existing ? "resident" : "eligible-for-send" };
  } catch {
    const { failure } = check;
    if (summary) return blocked(failure);
    if (failure === "repair-unconfirmed")
      traceAntigravityAdmission({ stage: "recovery-ledger", result: failure }, started);
    else if (failure === "native-store-unverified")
      traceAntigravityAdmission({ stage: "recovery-store", result: failure }, started);
    else if (failure === "connection-unverified")
      traceAntigravityAdmission({ stage: "recovery-transport", result: failure }, started);
    else traceAntigravityAdmission({ stage: "recovery-binding", result: failure }, started);
    return blocked(failure);
  }
}

export type AntigravityWorkerRecheckArguments = [
  id: string,
  workspaceId: string,
  assigned: () => boolean,
  scope: AntigravityUpgradeBlockerScope,
];

/** An explicit evidence query; even a verified result writes no management or business frame. */
export function recheckColdAntigravityWorker(
  host: AntigravitySessionHost,
  targets: AntigravityTargets,
  shared: AntigravitySharedBindings,
  attachments: AntigravityAttachmentLifecycle,
  enabled: boolean,
  ...[sessionId, workspaceId, assigned, scope]: AntigravityWorkerRecheckArguments
): AntigravityRecoveryCheck {
  const recovery: Recovery = { host, targets, shared, attachments, enabled };
  const started = performance.now();
  const result = inspectRecovery(recovery, sessionId, workspaceId, assigned, scope.summary);
  if (result.status === "blocked") {
    const { reason, blockingRequestId, outcomeUnconfirmed } = result.blocker;
    if (!scope.summary)
      traceAntigravityRecoveryBlocker(
        { stage: "recovery-recheck", result: reason },
        result.blocker,
        started,
      );
    const safe = {
      status: "blocked" as const,
      blocker: { reason, ...(outcomeUnconfirmed && { outcomeUnconfirmed }) },
    };
    if (
      ![
        "old-binding-unverified",
        "old-outcome-unconfirmed",
        "derived-work-unverified",
        "first-write-unverified",
        "ledger-unavailable",
      ].includes(reason)
    )
      return safe;
    try {
      if (!assigned()) return blocked("binding-unverified");
      const target = recovery.targets.boundRecoveryTarget(sessionId, workspaceId);
      const evidence = readAntigravityUpgradeBlockers(
        recovery.host,
        target.binding,
        scope,
        scope.summary ? { requestId: blockingRequestId } : undefined,
      );
      const receiptAllowed =
        !!blockingRequestId &&
        evidence.blockers.some((row) => row.receiptRequestId === blockingRequestId);
      return {
        ...safe,
        blocker: {
          ...safe.blocker,
          ...(receiptAllowed && blockingRequestId && { blockingRequestId }),
        },
        evidence,
      };
    } catch {
      return safe;
    }
  }
  if (!scope.summary)
    traceAntigravityAdmission({ stage: "recovery-recheck", result: "verified" }, started);
  return result;
}
