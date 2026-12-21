import { AcpUndispatchedError } from "./antigravity-acp";
import { traceAntigravityAdmission, traceAntigravityRecoveryBlocker } from "./admission-trace";
import type { AntigravityAttachmentLifecycle } from "./attachment-lifecycle";
import {
  assertNoPendingAntigravityRepair,
  coldRecoveryAttempt,
  hasColdRecoverySettingsMismatch,
  type ColdRecoveryAttempt,
} from "./resident-repair";
import type { AntigravitySessionHost } from "./session-host";
import type { AntigravityTargets, AntigravityRunnerRecord, LookupTarget } from "./session-target";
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
  enabled(): boolean;
  savedSettings(id: string): Record<string, string>;
  connect(
    target: LookupTarget,
    revision: number,
    verify: () => void,
    attempt: ColdRecoveryAttempt,
  ): Promise<AntigravityRunnerRecord>;
};

export function antigravityRecoveryConnectionOptions(
  recovery: { attempt: ColdRecoveryAttempt } | undefined,
  beforeStart: (() => void) | undefined,
) {
  return recovery
    ? {
        reuseSharedProcess: true,
        verifySharedSettingsWithoutWrites: true,
        coldRecovery: recovery.attempt,
      }
    : { beforeSharedStart: beforeStart };
}

const blocked = (reason: AntigravityRecoveryBlocker["reason"]) =>
  ({ status: "blocked", blocker: { reason } }) as const;

type RecoveryEvidence =
  | AntigravityRecoveryCheck
  | { status: "cold"; target: LookupTarget; verify(): void; settingsEvidence: unknown };

/** Shared evidence path for the explicit read-only check and automatic host maintenance. */
function inspectRecovery(
  { host, targets, shared, attachments, enabled, savedSettings }: Omit<Recovery, "connect">,
  sessionId: string,
  workspaceId: string,
  assigned: () => boolean,
  summary = false,
): RecoveryEvidence {
  if (!enabled() || !assigned()) return blocked("binding-unverified");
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
    const settingsEvidence = !existing && [
      binding.hostId,
      binding.sessionId,
      binding.nativeId,
      binding.createdAt,
      binding.slotId,
      database,
      host.launchRevision?.(),
      savedSettings(target.nativeId),
    ];
    if (
      settingsEvidence &&
      hasColdRecoverySettingsMismatch(host.dataDir, sessionId, settingsEvidence)
    ) {
      if (!summary)
        traceAntigravityAdmission(
          { stage: "recovery-ledger", result: "settings-unverified" },
          started,
        );
      return blocked("settings-unverified");
    }
    passed("connection-unverified");
    if (attachments.pending(sessionId)) throw new AcpUndispatchedError("session-not-running");
    const owner = shared.connection(
      host.sessions.antigravityControlExecutable(),
      binding,
      "existing",
    )?.owner;
    if (!owner?.recoveryTransportAvailable) {
      if (owner?.hasProcess) throw new AcpUndispatchedError("session-not-running");
      if (!summary)
        traceAntigravityAdmission(
          { stage: "recovery-transport", result: "slot-startup-unverified" },
          started,
        );
      return blocked("slot-startup-unverified");
    }
    if (
      !owner.recoverySlotVerified(binding.slotId) ||
      (existing &&
        (!existing.runner.connected ||
          existing.runner.snapshot().status === "outcome-unknown" ||
          existing.launchRevision !== host.launchRevision?.()))
    )
      throw new AcpUndispatchedError("session-not-running");
    if (!summary)
      traceAntigravityAdmission({ stage: "recovery-transport", result: "verified" }, started);
    if (existing) return { status: "verified", attachment: "resident" };
    const verify = () => {
      if (!enabled() || !assigned() || attachments.get(sessionId))
        throw new AcpUndispatchedError("session-unavailable");
      targets.verifyBinding(sessionId, target);
      if (
        proof?.proveSharedWorkspace(target.nativeId, target.workspace).cliDatabaseIdentity !==
        database
      )
        throw new AcpUndispatchedError("control-outcome-unconfirmed");
      const blocker = antigravityResumeBlocker(host, binding, database);
      if (blocker) {
        traceAntigravityRecoveryBlocker(
          { stage: "recovery-ledger", result: blocker.reason },
          blocker,
          started,
        );
        throw new AcpUndispatchedError("control-outcome-unconfirmed");
      }
    };
    return {
      status: "cold",
      target: { ...target, attachmentVersion: initial },
      verify,
      settingsEvidence,
    };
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

/** An explicit evidence query; even a verified result writes no management or business frame. */
export function recheckColdAntigravityWorker(
  recovery: Parameters<typeof inspectRecovery>[0],
  sessionId: string,
  workspaceId: string,
  assigned: () => boolean,
  scope: AntigravityUpgradeBlockerScope,
): AntigravityRecoveryCheck {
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
  return result.status === "cold"
    ? { status: "verified", attachment: "eligible-for-recovery" }
    : result;
}

/** Only maintenance may use the evidence to attach. The native write rechecks it independently. */
export async function recoverColdAntigravityWorker(
  recovery: Recovery,
  sessionId: string,
  workspaceId: string,
  assigned: () => boolean,
): Promise<boolean> {
  if (!recovery.enabled() || !assigned()) return false;
  const existing = recovery.attachments.get(sessionId);
  if (existing) return existing.runner.connected;
  if (recovery.attachments.pending(sessionId)) return false;
  const started = performance.now();
  const inspected = inspectRecovery(recovery, sessionId, workspaceId, assigned);
  if (inspected.status !== "cold") return false;
  const { attachments, connect } = recovery;
  const { target, verify, settingsEvidence } = inspected;
  const attempt = coldRecoveryAttempt(recovery.host.dataDir, target.binding!, settingsEvidence);
  let result: "resumed" | "unverified" = "unverified";
  try {
    const flight = attachments.startReplacement(
      sessionId,
      undefined,
      (revision) => connect(target, revision, verify, attempt),
      () => {},
    );
    try {
      await flight;
      result = "resumed";
      return true;
    } finally {
      attachments.finishReplacement(sessionId, flight);
    }
  } catch {
    return false;
  } finally {
    traceAntigravityAdmission({ stage: "cold-recovery", result }, started);
  }
}

export type ColdWorkerRecoveryArguments = [
  id: string,
  workspaceId: string,
  assigned: () => boolean,
  recheck?: AntigravityUpgradeBlockerScope,
];

export async function runAntigravityWorkerRecovery(
  host: Recovery["host"],
  targets: Recovery["targets"],
  shared: Recovery["shared"],
  attachments: Recovery["attachments"],
  enabled: Recovery["enabled"],
  savedSettings: Recovery["savedSettings"],
  connect: Recovery["connect"],
  ...[id, workspaceId, assigned, recheck]: ColdWorkerRecoveryArguments
) {
  const options = { host, targets, shared, attachments, enabled, savedSettings, connect };
  return recheck
    ? recheckColdAntigravityWorker(options, id, workspaceId, assigned, recheck)
    : recoverColdAntigravityWorker(options, id, workspaceId, assigned);
}
