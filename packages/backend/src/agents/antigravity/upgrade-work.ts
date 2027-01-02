import type { DatabaseSync } from "node:sqlite";
import { traceAntigravityRecoveryBlocker } from "./admission-trace";
import type { AntigravityRecoveryBlocker } from "../../sessions/antigravity-recovery-evidence";
import type { ManagedBinding } from "../../sessions/managed-binding-record";
import { AcpUndispatchedError } from "./antigravity-acp";
import { managedSessionHasUnknownCommands } from "../../managed-ledger";
import { scheduledControlAuthority } from "../../sessions/control-claim-observation";
import type { AntigravityControl } from "./session-host";
import type { AntigravityTarget } from "./session-target";
import {
  canContinueAntigravityDefaultControl,
  type AntigravityControlClaim as ActiveControl,
} from "./control-command";
import {
  commandBlocker,
  withAntigravityUpgradeFacts,
  type AntigravityUpgradeSnapshot,
  type Host,
} from "./upgrade-facts";

export function antigravityUpgradeBlocker(
  host: Host,
  binding: ManagedBinding,
  activeControl?: ActiveControl,
  database?: DatabaseSync,
): AntigravityRecoveryBlocker | null {
  if (binding.storageScope !== "shared-slot") return null;
  return withAntigravityUpgradeFacts(
    host,
    binding,
    antigravityUpgradeBlockerFrom,
    activeControl,
    database,
  );
}

export function antigravityUpgradeBlockerFrom({ facts }: AntigravityUpgradeSnapshot) {
  return (
    facts.find((fact) => fact.blocker?.reason === "first-write-unverified")?.blocker ??
    facts.find((fact) => fact.state === "unresolved")?.blocker ??
    null
  );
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

/** Queue admission cannot replace a proven source that already contradicts the current file. */
export function assertAntigravityQueueSource(
  host: Host,
  binding: ManagedBinding,
  identity: string | null,
) {
  const observed = withAntigravityUpgradeFacts(host, binding, ({ facts }) => ({
    contradictory: facts.some(
      (fact) =>
        fact.candidate.linkedCreate &&
        (fact.state === "zero-write" || fact.state === "settled") &&
        fact.source &&
        fact.source !== identity,
    ),
  }));
  if ("reason" in observed) throw new AcpUndispatchedError("control-outcome-unconfirmed");
  if (observed.contradictory) throw new AcpUndispatchedError("session-open-elsewhere");
}

/** A pre-prompt create receipt proves absence of old prompt work for this target only. */
export function antigravityResumeBlocker(
  host: Host,
  binding: ManagedBinding,
  cliDatabaseIdentity: string,
  ordinary?: "read" | "send",
): AntigravityRecoveryBlocker | null {
  return withAntigravityUpgradeFacts(host, binding, (snapshot) =>
    antigravityResumeBlockerFrom(host, binding, snapshot, cliDatabaseIdentity, ordinary),
  );
}

export function antigravityResumeBlockerFrom(
  host: Host,
  binding: ManagedBinding,
  snapshot: AntigravityUpgradeSnapshot,
  cliDatabaseIdentity: string,
  ordinary?: "read" | "send",
): AntigravityRecoveryBlocker | null {
  const { facts } = snapshot;
  const blocker = antigravityUpgradeBlockerFrom(snapshot);
  if (blocker) return blocker;
  const inFlight = facts.find((fact) => fact.state === "resident" && fact.operation === "send");
  if (inFlight) return commandBlocker(inFlight.candidate, binding, "old-outcome-unconfirmed");
  const create = facts.find((fact) => fact.candidate.linkedCreate);
  const currentBoot = (fact: (typeof facts)[number]) =>
    host.runtimeBootId !== undefined &&
    fact.candidate.evidence?.runtimeBootId === host.runtimeBootId;
  const staleManagedWrite = facts.find(
    (fact) =>
      !fact.portable &&
      fact.operation === "send" &&
      typeof fact.candidate.evidence?.runtimeBootId === "string" &&
      !currentBoot(fact),
  );
  if (staleManagedWrite)
    return commandBlocker(staleManagedWrite.candidate, binding, "first-write-unverified");
  if (
    ordinary &&
    create &&
    currentBoot(create) &&
    facts.every((fact) => currentBoot(fact) || fact.portable)
  ) {
    return create.source === cliDatabaseIdentity ? null : { reason: "native-store-unverified" };
  }
  if (ordinary === "read" || create?.state !== "zero-write")
    return create
      ? commandBlocker(create.candidate, binding, "first-write-unverified")
      : { reason: "first-write-unverified" };
  if (create.source !== cliDatabaseIdentity)
    return commandBlocker(create.candidate, binding, "native-store-unverified");
  for (const fact of facts) {
    if (fact === create || fact.portable) continue;
    if (
      fact.state === "settled" &&
      fact.source === cliDatabaseIdentity &&
      (fact.businessCompleted || (ordinary === "send" && currentBoot(fact)))
    )
      continue;
    if (fact.state === "settled" && fact.candidate.evidence?.operation === "settings") continue;
    if (fact.state === "zero-write" && fact.exactOrigin) continue;
    return commandBlocker(fact.candidate, binding, "old-outcome-unconfirmed");
  }
  return null;
}

export function assertAntigravityUpgradeAdmission(
  host: Host,
  binding: ManagedBinding,
  activeControl?: ActiveControl,
  database?: DatabaseSync,
): void {
  const started = performance.now();
  const blocker = antigravityUpgradeBlocker(host, binding, activeControl, database);
  if (!blocker) return;
  traceAntigravityRecoveryBlocker(
    { stage: "upgrade-admission", result: blocker.reason },
    blocker,
    started,
  );
  throw new AcpUndispatchedError("control-outcome-unconfirmed");
}

export function assertAntigravityIdleControl(
  host: Host,
  sessionId: string,
  binding: ManagedBinding | undefined,
  active?: ActiveControl,
  database?: DatabaseSync,
) {
  if (binding?.storageScope === "shared-slot")
    assertAntigravityUpgradeAdmission(host, binding, active, database);
  else if (
    active
      ? active.sessionId !== sessionId ||
        !canContinueAntigravityDefaultControl(host.dataDir, active, database)
      : managedSessionHasUnknownCommands(host.dataDir, sessionId)
  )
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
}

export function assertAntigravityControlAttachment(
  host: Host,
  request: Pick<AntigravityControl, "requestId" | "sessionId">,
  target: AntigravityTarget,
  hasRunner: boolean,
): void {
  assertAntigravityIdleControl(host, request.sessionId, target.binding);
  // A queued send has a prompt permit. Opening a cold shared slot requires its own admission.
  if (!hasRunner && target.binding?.storageScope === "shared-slot") {
    if (scheduledControlAuthority(request.requestId))
      throw new AcpUndispatchedError("control-outcome-unconfirmed");
  }
}
