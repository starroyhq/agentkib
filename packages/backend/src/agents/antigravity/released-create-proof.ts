import { z } from "zod";
import { withinIdentity } from "../../files";
import { submittedIntentSnapshotIsProven } from "../../managed/submitted-intent-replay";
import { controlReceiptFingerprint, stableJson } from "../../sessions/control-fingerprint";
import { ANTIGRAVITY_NATIVE_ID_PATTERN } from "./antigravity-local-store";
import { isRecord } from "./antigravity-frame-value";
import { antigravityCreateSchema } from "./create-schema";
import { ANTIGRAVITY_EXECUTION_MODE } from "./recovery-ledger";
import type { UpgradeCommandRow } from "./upgrade-command-candidates";

type PendingCommand = UpgradeCommandRow & {
  ledger_row_state: string | null;
  preservation_state: string | null;
  settlement_state: string | null;
};

export type DefaultTrajectory = { workspace: string; physicalIdentity: string };

export type ReleasedCreateContext = {
  runtimeBootId: string;
  workspaceRoot(workspaceId: string): string | null;
  trajectory(nativeId: string): DefaultTrajectory | null;
};

const fingerprint = /^[a-f0-9]{64}$/;
const uuid = z.uuid();
const claimEvidence = z.strictObject({
  operation: z.literal("create"),
  executionMode: z.literal(ANTIGRAVITY_EXECUTION_MODE),
  fingerprint: z.string().regex(fingerprint),
  workspaceId: z.string().min(1),
  runtimeBootId: z.string().min(1),
  claimedAt: z.number().int().nonnegative(),
  nativeId: z.string().regex(ANTIGRAVITY_NATIVE_ID_PATTERN).optional(),
});

function matchesFrozenCreate(
  row: PendingCommand,
  evidence: z.infer<typeof claimEvidence>,
  intent: Record<string, unknown> | undefined,
) {
  if (!intent || !submittedIntentSnapshotIsProven(intent)) return false;
  const identity = intent.targetIdentity;
  const options = intent.options;
  if (!isRecord(identity) || !isRecord(options)) return false;
  const request = antigravityCreateSchema.safeParse({
    operation: "antigravity-create",
    requestId: row.request_id,
    deviceId: row.device_id,
    workspaceId: evidence.workspaceId,
    prompt: intent.text,
    model: options.model ?? undefined,
    effort: options.effort ?? undefined,
    permissionMode: options.permissionMode ?? undefined,
  });
  return (
    request.success &&
    // The release snapshot does not retain the optional true-only permission flag.
    [request.data, { ...request.data, requireInteractivePermission: true }].some(
      (value) => controlReceiptFingerprint(stableJson(value)) === row.fingerprint,
    ) &&
    intent.operation === "create" &&
    intent.source === "antigravity-managed-create" &&
    intent.productionEntry === "session-provider.create" &&
    intent.requestId === row.request_id &&
    intent.intentId === row.request_id &&
    intent.attemptId === row.request_id &&
    intent.fingerprint === row.fingerprint &&
    intent.sessionId === row.session_id &&
    intent.deviceId === row.device_id &&
    intent.workspaceId === evidence.workspaceId &&
    intent.runtimeBootId === evidence.runtimeBootId &&
    identity.sessionId === row.session_id &&
    identity.deviceId === row.device_id &&
    identity.workspaceId === evidence.workspaceId &&
    identity.runtimeBootId === evidence.runtimeBootId &&
    identity.nativeId === null &&
    identity.physicalLibraryIdentity === null &&
    identity.leaseGeneration === null &&
    intent.input === null &&
    intent.historyReferences === null &&
    Number.isSafeInteger(intent.observedAt) &&
    Number(intent.observedAt) >= evidence.claimedAt
  );
}

export function releasedPendingCreate(
  row: PendingCommand,
  evidence: Record<string, unknown> | undefined,
  intent: Record<string, unknown> | undefined,
  runtimeBootId: string,
) {
  // Compatibility: Released default-library pending creates can lack their fs identity.
  const parsed = claimEvidence.safeParse(evidence);
  if (
    !parsed.success ||
    row.claim_version !== 1 ||
    !uuid.safeParse(row.request_id).success ||
    row.session_id !== `antigravity-create:${row.request_id}` ||
    row.fingerprint !== parsed.data.fingerprint ||
    row.result !== null ||
    row.ledger_row_state !== row.phase ||
    row.preservation_state !== "not-applicable" ||
    row.settlement_state !== "pending" ||
    (row.phase === "prepared"
      ? parsed.data.nativeId !== undefined
      : row.phase !== "dispatched" || parsed.data.nativeId === undefined) ||
    parsed.data.runtimeBootId === runtimeBootId ||
    !matchesFrozenCreate(row, parsed.data, intent)
  )
    return;
  return parsed.data;
}

export function provesReleasedCreateIndependent(
  candidate: NonNullable<ReturnType<typeof releasedPendingCreate>>,
  target: { nativeId: string; workspaceId: string },
  physicalIdentity: string | null,
  context: ReleasedCreateContext,
) {
  // Both registrations must still exist and name disjoint workspace roots.
  // A freshly discovered session can be new to the catalog but its trajectory
  // must independently tie it to the target workspace.
  const sourceRoot = context.workspaceRoot(candidate.workspaceId);
  const targetRoot = context.workspaceRoot(target.workspaceId);
  if (
    !sourceRoot ||
    !targetRoot ||
    withinIdentity(sourceRoot, targetRoot) ||
    withinIdentity(targetRoot, sourceRoot)
  )
    return false;
  const current = context.trajectory(target.nativeId);
  if (
    !current ||
    current.physicalIdentity !== physicalIdentity ||
    !withinIdentity(current.workspace, targetRoot)
  )
    return false;
  if (!candidate.nativeId) return true;

  // A dispatch without a saved file identity still has an authentic native
  // association. Corroborate it on disk, including both workspace and file.
  const previousNative = candidate.nativeId;
  if (previousNative.toLowerCase() === target.nativeId.toLowerCase()) return false;
  const previous = context.trajectory(previousNative);
  return !!(
    previous &&
    withinIdentity(previous.workspace, sourceRoot) &&
    previous.physicalIdentity !== current.physicalIdentity
  );
}
