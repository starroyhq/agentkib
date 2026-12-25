import { AcpUndispatchedError } from "./antigravity-acp";
import { traceAntigravityAdmission, traceAntigravityRecoveryBlocker } from "./admission-trace";
import type { AntigravityAttachmentLifecycle } from "./attachment-lifecycle";
import type { AntigravitySessionHost } from "./session-host";
import type { AntigravityTargets } from "./session-target";
import type { AntigravitySharedBindings } from "./shared-binding";
import { antigravityResumeBlockerFrom, antigravityUpgradeBlockerFrom } from "./upgrade-work";
import {
  projectAntigravityUpgradeBlockers,
  type AntigravityUpgradeBlockerScope,
} from "./upgrade-blocker-evidence";
import { assignedAntigravityBlockerTarget } from "./upgrade-blocker-host-observations";
import { withAntigravityUpgradeFacts } from "./upgrade-facts";
import type { AntigravityAdmissionResult } from "../../local-runtime-trace";
import { readAntigravityTargetRepair } from "../../sessions/worker-restart-budget";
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

const stages = {
  binding: { stage: "recovery-binding", result: "binding-unverified" },
  store: { stage: "recovery-store", result: "native-store-unverified" },
  ledger: { stage: "recovery-ledger", result: "ledger-unavailable" },
  transport: { stage: "recovery-transport", result: "connection-unverified" },
} as const;

export type AntigravityWorkerRecheckArguments = [
  id: string,
  workspaceId: string,
  assigned: () => boolean,
  scope: AntigravityUpgradeBlockerScope,
];

/** Inspect the current evidence. The explicit send path independently authorizes frames. */
function inspectRecovery(
  { host, targets, shared, attachments, enabled }: Recovery,
  [sessionId, workspaceId, assigned, scope]: AntigravityWorkerRecheckArguments,
): AntigravityRecoveryCheck {
  if (!enabled || !assigned()) return blocked("binding-unverified");
  const { summary } = scope;
  type Stage = keyof typeof stages;
  const check: { stage: Stage } = { stage: "binding" };
  let started = performance.now();
  function trace(event: AntigravityAdmissionResult) {
    if (!summary) traceAntigravityAdmission(event, started);
  }
  function passed(next: Stage) {
    trace({ stage: stages[check.stage].stage, result: "verified" });
    check.stage = next;
    started = performance.now();
  }
  try {
    const target = targets.boundRecoveryTarget(sessionId, workspaceId);
    const binding = target.binding;
    const existing = attachments.get(sessionId);
    passed("store");
    const initial = shared.source(binding)?.proveSharedWorkspace(target.nativeId, target.workspace);
    const identity = initial?.cliDatabaseIdentity;
    if (!identity || (existing && existing.idleCliVersion.cliDatabaseIdentity !== identity))
      throw new AcpUndispatchedError("session-unavailable");
    passed("ledger");
    // The first blocker, its scoped explanation, the repair row and the lease use the same read.
    const result = withAntigravityUpgradeFacts(
      host,
      binding,
      (snapshot): AntigravityRecoveryCheck => {
        if (
          scope.assignment &&
          !assignedAntigravityBlockerTarget(snapshot.database, binding, scope.assignment)
        )
          return blocked("binding-unverified");
        const blocker = existing
          ? antigravityUpgradeBlockerFrom(snapshot)
          : antigravityResumeBlockerFrom(host, binding, snapshot, identity);
        if (blocker) {
          if (!summary)
            traceAntigravityRecoveryBlocker(
              { stage: "recovery-ledger", result: blocker.reason },
              blocker,
              started,
            );
          const { reason, blockingRequestId, outcomeUnconfirmed } = blocker;
          if (reason === "native-store-unverified") return blocked(reason);
          const evidence = projectAntigravityUpgradeBlockers(
            snapshot,
            binding,
            scope,
            summary ? { requestId: blockingRequestId } : undefined,
          );
          return {
            status: "blocked",
            blocker: {
              reason,
              ...(outcomeUnconfirmed && { outcomeUnconfirmed }),
              ...(blockingRequestId &&
                evidence.blockers.some((row) => row.receiptRequestId === blockingRequestId) && {
                  blockingRequestId,
                }),
            },
            evidence,
          };
        }
        const repair = readAntigravityTargetRepair(snapshot.database, binding);
        if (repair !== "clear") {
          const reason = repair === "pending" ? "repair-unconfirmed" : "ledger-unavailable";
          trace({ stage: "recovery-ledger", result: reason });
          return blocked(reason);
        }
        passed("transport");
        try {
          if (attachments.pending(sessionId)) throw new AcpUndispatchedError("session-not-running");
          const owner = shared.connection(
            host.sessions.antigravityControlExecutable(),
            binding,
            "existing",
          )?.owner;
          if (!owner?.hasProcess) {
            trace({ stage: "recovery-transport", result: "slot-startup-unverified" });
            return blocked("slot-startup-unverified");
          }
          if (
            !owner.observeVerifiedTransport(binding.slotId, snapshot.database) ||
            (existing &&
              (!existing.runner.connected ||
                existing.runner.snapshot().status === "outcome-unknown" ||
                existing.launchRevision !== host.launchRevision?.()))
          )
            throw new AcpUndispatchedError("session-not-running");
          trace({ stage: "recovery-transport", result: "verified" });
          return { status: "verified", attachment: existing ? "resident" : "eligible-for-send" };
        } catch {
          trace(stages.transport);
          return blocked("connection-unverified");
        }
      },
    );
    check.stage = "binding";
    if (!assigned()) return blocked("binding-unverified");
    targets.verifyBinding(sessionId, target);
    if ("reason" in result) {
      trace({ stage: "recovery-ledger", result: result.reason });
      return blocked(result.reason);
    }
    return result;
  } catch {
    const failure = stages[check.stage];
    trace(failure);
    return blocked(failure.result);
  }
}

/** An explicit evidence query; even a verified result writes no management or business frame. */
export function recheckColdAntigravityWorker(
  host: AntigravitySessionHost,
  targets: AntigravityTargets,
  shared: AntigravitySharedBindings,
  attachments: AntigravityAttachmentLifecycle,
  enabled: boolean,
  ...args: AntigravityWorkerRecheckArguments
): AntigravityRecoveryCheck {
  const started = performance.now();
  const result = inspectRecovery({ host, targets, shared, attachments, enabled }, args);
  if (!args[3].summary) {
    if (result.status === "blocked")
      traceAntigravityRecoveryBlocker(
        { stage: "recovery-recheck", result: result.blocker.reason },
        result.blocker,
        started,
      );
    else traceAntigravityAdmission({ stage: "recovery-recheck", result: "verified" }, started);
  }
  return result;
}
