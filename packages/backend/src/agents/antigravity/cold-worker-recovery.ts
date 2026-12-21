import { AcpUndispatchedError } from "./antigravity-acp";
import { traceAntigravityAdmission, traceAntigravityRecoveryBlocker } from "./admission-trace";
import type { AntigravityAttachmentLifecycle } from "./attachment-lifecycle";
import {
  assertNoPendingAntigravityRepair,
  coldRecoveryAttempt,
  coldRecoveryBlocker,
  type ColdRecoveryAttempt,
} from "./resident-repair";
import type { AntigravitySessionHost } from "./session-host";
import type { AntigravityTargets, AntigravityRunnerRecord, LookupTarget } from "./session-target";
import type { AntigravitySharedBindings } from "./shared-binding";
import type { SharedSlotLeaseHandle } from "../../sessions/shared-slot-leases";
import {
  antigravityResumeBlocker,
  antigravityUpgradeBlocker,
  assertAntigravityOrdinaryAttachment,
  assertAntigravityUpgradeAdmission,
} from "./upgrade-work";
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

function recoveryEvidenceKey(
  host: Pick<AntigravitySessionHost, "runtimeBootId" | "launchRevision">,
  binding: NonNullable<LookupTarget["binding"]>,
  database: string,
  settings: Record<string, string>,
) {
  return [
    binding.hostId,
    binding.sessionId,
    binding.nativeId,
    binding.createdAt,
    binding.slotId,
    database,
    host.launchRevision?.(),
    settings,
  ];
}

function connectionEvidenceKey(
  host: Pick<AntigravitySessionHost, "runtimeBootId">,
  settings: unknown,
  lease: SharedSlotLeaseHandle,
  version: string | null,
) {
  return [settings, version, lease.hostInstanceId, lease.leaseEpoch, host.runtimeBootId];
}

export function antigravityAttachmentAdmission(
  host: Pick<AntigravitySessionHost, "dataDir" | "runtimeBootId" | "launchRevision">,
  input: {
    binding: LookupTarget["binding"];
    version: Pick<NonNullable<LookupTarget["attachmentVersion"]>, "cli" | "cliDatabaseIdentity">;
    savedSettings: Record<string, string>;
    passiveRead: boolean;
    repair: boolean;
    recovery?: { attempt: ColdRecoveryAttempt };
  },
) {
  const { binding, version, savedSettings, passiveRead, repair, recovery } = input;
  const verify = (lease?: SharedSlotLeaseHandle) => {
    if (binding?.storageScope !== "shared-slot" || recovery || repair) return;
    const database = version.cliDatabaseIdentity;
    assertAntigravityOrdinaryAttachment(host, binding, database, passiveRead);
    if (database) {
      const settings = recoveryEvidenceKey(host, binding, database, savedSettings);
      const blocker = coldRecoveryBlocker(
        host.dataDir,
        binding.sessionId,
        settings,
        lease && connectionEvidenceKey(host, settings, lease, version.cli),
      );
      if (blocker)
        throw new AcpUndispatchedError(
          blocker === "settings-unverified" ? "control-outcome-unconfirmed" : blocker,
        );
    }
  };
  verify();
  const options = recovery
    ? {
        reuseSharedProcess: true,
        verifySharedSettingsWithoutWrites: true,
        coldRecovery: recovery.attempt,
      }
    : {
        beforeSharedAttach: verify,
        beforeSharedStart:
          binding?.storageScope === "shared-slot"
            ? () => assertAntigravityUpgradeAdmission(host, binding, "startup")
            : undefined,
      };
  return options;
}

const blocked = (reason: AntigravityRecoveryBlocker["reason"]) =>
  ({ status: "blocked", blocker: { reason } }) as const;

type RecoveryEvidence =
  | AntigravityRecoveryCheck
  | {
      status: "cold";
      target: LookupTarget;
      verify(): void;
      verifyTarget(): void;
      settingsEvidence: unknown;
      connectionEvidence: unknown;
    };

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
    const settingsEvidence =
      !existing && recoveryEvidenceKey(host, binding, database, savedSettings(target.nativeId));
    const persisted =
      settingsEvidence && coldRecoveryBlocker(host.dataDir, sessionId, settingsEvidence);
    if (persisted) {
      if (!summary)
        traceAntigravityAdmission({ stage: "recovery-ledger", result: persisted }, started);
      return blocked(persisted);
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
    const lease = owner.observedRecoveryLease(binding.slotId);
    if (
      !lease ||
      (existing &&
        (!existing.runner.connected ||
          existing.runner.snapshot().status === "outcome-unknown" ||
          existing.launchRevision !== host.launchRevision?.()))
    )
      throw new AcpUndispatchedError("session-not-running");
    if (!summary)
      traceAntigravityAdmission({ stage: "recovery-transport", result: "verified" }, started);
    if (existing) return { status: "verified", attachment: "resident" };
    const connectionEvidence = connectionEvidenceKey(host, settingsEvidence, lease, initial.cli);
    const refusal = coldRecoveryBlocker(host.dataDir, sessionId, undefined, connectionEvidence);
    if (refusal) {
      if (!summary)
        traceAntigravityAdmission({ stage: "recovery-ledger", result: refusal }, started);
      return blocked(refusal);
    }
    const verifyTarget = () => {
      if (!enabled() || !assigned() || attachments.get(sessionId))
        throw new AcpUndispatchedError("session-unavailable");
      targets.verifyBinding(sessionId, target);
      if (
        proof?.proveSharedWorkspace(target.nativeId, target.workspace).cliDatabaseIdentity !==
        database
      )
        throw new AcpUndispatchedError("control-outcome-unconfirmed");
    };
    const verify = () => {
      verifyTarget();
      const currentLease = owner.observedRecoveryLease(binding.slotId);
      if (
        currentLease?.leaseEpoch !== lease.leaseEpoch ||
        currentLease.hostInstanceId !== lease.hostInstanceId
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
      verifyTarget,
      settingsEvidence,
      connectionEvidence,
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
  const { target, verify, verifyTarget, settingsEvidence, connectionEvidence } = inspected;
  const attempt = coldRecoveryAttempt(
    recovery.host.dataDir,
    target.binding!,
    settingsEvidence,
    connectionEvidence,
    verifyTarget,
  );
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
