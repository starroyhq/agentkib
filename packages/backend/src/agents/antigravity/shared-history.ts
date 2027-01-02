import { ActiveTurnHistoryBusy } from "../../session-stream-reconciliation";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import path from "node:path";
import { userHome } from "../../mcp-config-read";
import type { SharedSlotLeaseHandle } from "../../sessions/shared-slot-leases";
import {
  failClosedManagedReplay,
  isProvenAgySendCompletion,
  isAgyManagedProfileEvidence,
  type ManagedCommandReplayRow,
} from "../../managed/submitted-intent-replay";
import { confirmedCreateReceipt, readUpgradeCommandRecord } from "./upgrade-command-candidates";
import { canonicalize } from "../../paths";
import type { SessionHistoryContext } from "../../sessions/history-provider";
import type { ManagedBinding } from "../../sessions/managed-bindings";
import { managedSessionHasUnprovenCommands } from "../../sessions/managed-ledger-unproven";
import { readSharedSlotLease } from "../../sessions/shared-slot-leases";
import { readOriginBindingFrom } from "./create-origin-binding";
import { assertNoPendingAntigravityRepair } from "./resident-repair";
import { readActiveAntigravitySlotBindings, sharedAntigravityStore } from "./shared-binding";
import { cliHistorySource } from "./shared-local-history";
import { projectAntigravityUpgradeBlockers } from "./upgrade-blocker-evidence";
import { withAntigravityUpgradeFacts } from "./upgrade-facts";

const unconfirmed = () => new Error("control-outcome-unconfirmed");

export type ObserveSharedTurn = (
  binding: ManagedBinding,
  lease: SharedSlotLeaseHandle,
  physical: string,
  bootId: string,
) => ActiveTurnHistoryBusy | undefined;

/** No resident owner is required. A read worker can prove an older
 * completed command from its original claim, never by assuming it belongs to this boot. */
export function sharedHistorySource(
  host: NonNullable<SessionHistoryContext["providerEnvironment"]>,
  binding: ManagedBinding,
  observe?: ObserveSharedTurn,
) {
  const { dataDir, environment } = host;
  const authBase = canonicalize(path.join(userHome(environment), ".gemini"));
  const lease = readSharedSlotLease(dataDir, authBase);
  if (
    !binding.slotId ||
    !lease ||
    lease.state === "intent" ||
    lease.slotId !== binding.slotId ||
    lease.bindingHostId !== binding.hostId
  )
    throw unconfirmed();
  for (const neighbor of readActiveAntigravitySlotBindings(dataDir, binding))
    assertNoPendingAntigravityRepair(dataDir, neighbor.sessionId);
  const local = sharedAntigravityStore(environment, dataDir, binding.slotId);
  const version = local.proveHistoryWorkspace(binding.nativeId, binding.verifiedCwd);
  const runtimeBootId = host.runtimeBootId?.();
  const proof = withAntigravityUpgradeFacts({ dataDir, runtimeBootId }, binding, (snapshot) => {
    const { facts, database } = snapshot;
    // The live turn is a state-only projection, never a completed history page.
    // Keep approvals and observation available even if the initial ACK is pending.
    if (lease.state === "active" && runtimeBootId && version.cliDatabaseIdentity) {
      const busy = observe?.(binding, lease, version.cliDatabaseIdentity, runtimeBootId);
      if (busy) return busy;
    }
    const origin = readOriginBindingFrom(database, binding.sessionId, { sharedBinding: binding });
    const create = facts.find(
      (f) => f.candidate.linkedCreate && f.candidate.row.request_id === origin?.createRequestId,
    );
    // Compatibility: a released receipt can omit controlOutcome only with a proven
    // explicit completion. A missing or contradictory claim stays unconfirmed.
    const explicitCompletion =
      !!origin &&
      create?.state === "settled" &&
      !create.candidate.conflict &&
      create.candidate.result?.controlOutcome === undefined &&
      confirmedCreateReceipt(
        create.candidate.row,
        create.candidate.evidence,
        create.candidate.result,
        binding.sessionId,
      ) &&
      create.candidate.result?.completionObserved === true &&
      isProvenAgySendCompletion(
        // Only this read-side check accepts the old shape. All
        // target, receipt and submitted intent fields must independently match.
        { ...create.candidate.result, controlOutcome: "accepted" },
        create.candidate.evidence,
        readUpgradeCommandRecord(
          database
            .prepare(
              "SELECT submitted_intent_snapshot AS intent FROM managed_commands WHERE request_id=?",
            )
            .get(origin.createRequestId)?.intent as string | null,
        ),
        undefined,
        {
          requestId: origin.createRequestId,
          sessionId: origin.claimId,
          deviceId: origin.deviceId,
          fingerprint: origin.requestFingerprint,
          operation: "create",
          workspaceId: binding.workspaceId,
          runtimeBootId: origin.runtimeBootId,
        },
      );
    if (
      runtimeBootId &&
      facts.some(
        ({ candidate }) =>
          candidate.evidence?.operation === "worker-restart" &&
          candidate.row.phase === "dispatched" &&
          candidate.evidence.runtimeBootId === runtimeBootId &&
          candidate.row.session_id === binding.sessionId,
      )
    )
      return "restarting";
    const blockers = projectAntigravityUpgradeBlockers(snapshot, binding, {});
    if (
      !origin ||
      !create ||
      !origin.runtimeBootId ||
      !origin.deviceId ||
      !origin.requestFingerprint ||
      origin.nativeId !== binding.nativeId ||
      origin.workspaceId !== binding.workspaceId ||
      origin.cliDatabaseIdentity !== version.cliDatabaseIdentity ||
      origin.claimFailureFields.some(
        (key) => !explicitCompletion || (key !== "controlOutcome" && key !== "claimReceipt"),
      )
    )
      return "unconfirmed";
    if (blockers.status !== "readable" || blockers.blockers.length > 0) {
      const pending = create?.candidate.result;
      if (
        runtimeBootId &&
        pending?.runtimeBootId === runtimeBootId &&
        pending.accepted === true &&
        pending.completed === false &&
        pending.controlOutcome === "accepted"
      )
        return "busy";
      return "unconfirmed";
    }
    if (facts.some((f) => f.state === "resident")) return "unconfirmed";
    const completed = new Set<string>();
    for (const {
      candidate,
      state,
      exactOrigin,
      exactReceipt,
      parentTerminal,
      businessCompleted,
      source,
    } of facts) {
      const { row, evidence, result } = candidate;
      if (
        state !== "settled" ||
        !exactReceipt ||
        !exactOrigin ||
        !businessCompleted ||
        result?.completionObserved !== true ||
        !evidence ||
        evidence.workspaceId !== binding.workspaceId ||
        result.workspaceId !== binding.workspaceId ||
        result.deviceId !== row.device_id ||
        row.session_id !== binding.sessionId ||
        source !== origin.cliDatabaseIdentity
      )
        continue;
      // The control producer takes a SHA-256 request fingerprint before admission.
      // A placeholder or a partial attempt is not a submitted control.
      if (!/^[a-f0-9]{64}$/.test(row.fingerprint) || evidence.fingerprint !== row.fingerprint)
        continue;
      const operation = evidence.operation;
      if (operation === "worker-restart" && evidence.runtimeBootId === runtimeBootId)
        completed.add(row.request_id);
      if (operation !== "settings" && (operation !== "send" || !parentTerminal)) continue;
      const claim = database
        .prepare("SELECT * FROM managed_commands WHERE request_id=?")
        .get(row.request_id) as ManagedCommandReplayRow | undefined;
      if (
        claim &&
        isAgyManagedProfileEvidence(evidence) &&
        !failClosedManagedReplay(claim, row.request_id)
      )
        completed.add(row.request_id);
    }
    if (managedSessionHasUnprovenCommands(database, binding.sessionId, completed))
      return "unconfirmed";
    return { requestId: origin.createRequestId, boot: origin.runtimeBootId };
  });
  if (proof instanceof ActiveTurnHistoryBusy) throw proof;
  if (proof === "restarting") throw new Error(REMOTE_ERROR_CODES.operationBusy);
  if (proof === "busy") throw new Error(REMOTE_ERROR_CODES.sessionBusy);
  if (proof === "unconfirmed" || "reason" in proof) throw unconfirmed();
  return cliHistorySource(local, binding.nativeId, version, [binding, proof, lease.leaseEpoch]);
}
