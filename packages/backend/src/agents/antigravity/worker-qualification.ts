import { within } from "../../files";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import type { ManagedBinding } from "../../sessions/managed-binding-record";
import type { AntigravityTarget } from "./session-target";
import type { AntigravityTrajectoryVersion } from "./antigravity-local-store";
import { ANTIGRAVITY_ACP_DISABLED } from "./acp-enabled";
import type { AntigravityTargets } from "./session-target";

export type AntigravityWorkerQualificationFacts = {
  sessionId: string;
  nativeId: string;
  workspaceId: string;
  registeredWorkspace: string;
  nativeCwd: string;
  cliDatabaseIdentity: string;
  runtimeBootId: string;
  launchRevision: number;
  bindingCreatedAt: number;
  writerOwnership: "agentkib-managed";
  controlState: "idle" | "running" | "waiting-approval";
  /** Filled by assignWorkers from the durable Lane and request device. */
  deviceId?: string;
  laneId?: string;
  assignmentGeneration?: string;
};

type QualificationInput = {
  sessionId: string;
  nativeId: string;
  workspaceId: string;
  registeredWorkspace: string;
  nativeCwd: string;
  cliDatabaseIdentity: string | null | undefined;
  runtimeBootId: string | undefined;
  launchRevision: number | undefined;
  binding: ManagedBinding | undefined;
  writerRefused: string | null | undefined;
  live: Record<string, unknown> | undefined;
};

export type AntigravityWorkerQualification =
  | { facts: AntigravityWorkerQualificationFacts; failureFields: [] }
  | { facts: undefined; failureFields: string[] };

export function qualifyAntigravityAssignment(
  target: AntigravityTarget,
  trajectory: AntigravityTrajectoryVersion,
  live: Record<string, unknown> | undefined,
  writerRefused: string | null | undefined,
  host: { runtimeBootId: string; launchRevision?(): number | undefined },
) {
  return qualifyAntigravityWorker({
    sessionId: target.binding?.sessionId ?? "",
    nativeId: target.nativeId,
    workspaceId: target.workspaceId,
    registeredWorkspace: target.registeredWorkspace,
    nativeCwd: target.workspace,
    cliDatabaseIdentity: trajectory.cliDatabaseIdentity,
    runtimeBootId: host.runtimeBootId,
    launchRevision: host.launchRevision?.(),
    binding: target.binding,
    writerRefused,
    live,
  });
}

export function antigravityWorkerAssignmentProbe(
  targets: AntigravityTargets,
  id: string,
  enabled: boolean,
  readLive: (
    sessionId: string,
    supervision: boolean,
    attachments: boolean,
    capture: (target: AntigravityTarget) => void,
  ) => Promise<Record<string, unknown>>,
  writer: (fresh: boolean, shared: boolean, check: "eligibility") => Promise<string | null>,
) {
  if (!enabled)
    return Promise.resolve({ reason: ANTIGRAVITY_ACP_DISABLED, failureFields: ["acp"] });
  return targets.workerAssignment(id, async (capture) => {
    const live = await readLive(id, false, false, capture);
    let writerRefused: string | null | undefined;
    const reason = await targets.workerRefusal(id, live, async (shared) => {
      writerRefused = await writer(false, shared, "eligibility");
      return writerRefused;
    });
    return { reason, live, writerRefused };
  });
}

export async function antigravityWorkerRefusalProbe(
  targets: AntigravityTargets,
  id: string,
  snapshot: Record<string, unknown> | undefined,
  enabled: boolean,
  readLive: () => Promise<Record<string, unknown>>,
  writer: (shared: boolean) => Promise<string | null>,
) {
  if (!enabled) return Promise.resolve(ANTIGRAVITY_ACP_DISABLED);
  return targets.workerRefusal(id, snapshot ?? (await readLive()), writer);
}

/**
 * M2's joint identity is deliberately derived from the same assignment probe.
 * Fields absent from the durable binding are reported to M3 instead of guessed here.
 */
export function qualifyAntigravityWorker(
  input: QualificationInput,
): AntigravityWorkerQualification {
  const failureFields: string[] = [];
  const addMissing = (field: string, value: unknown) => {
    if (typeof value !== "string" || value.length === 0) failureFields.push(field);
  };

  addMissing("sessionId", input.sessionId);
  addMissing("nativeId", input.nativeId);
  addMissing("workspaceId", input.workspaceId);
  addMissing("registeredWorkspace", input.registeredWorkspace);
  addMissing("nativeCwd", input.nativeCwd);
  addMissing("cliDatabaseIdentity", input.cliDatabaseIdentity);
  addMissing("runtimeBootId", input.runtimeBootId);
  if (!Number.isSafeInteger(input.launchRevision)) failureFields.push("launchRevision");
  if (!input.binding) failureFields.push("managedBinding");
  else {
    if (input.binding.sessionId !== input.sessionId) failureFields.push("binding.sessionId");
    if (input.binding.nativeId !== input.nativeId) failureFields.push("binding.nativeId");
    if (input.binding.workspaceId !== input.workspaceId) failureFields.push("binding.workspaceId");
    if (input.binding.ownershipMode !== "agentkib-managed")
      failureFields.push("binding.ownershipMode");
    if (!Number.isSafeInteger(input.binding.createdAt)) failureFields.push("binding.createdAt");
  }
  if (input.writerRefused !== null) failureFields.push("writerOwnership");

  const status = input.live?.status;
  const unknown =
    status === "outcome-unknown" ||
    input.live?.reason === "control-outcome-unconfirmed" ||
    input.live?.preservationState === "unknown-unproven" ||
    input.live?.settlementState === "withheld";
  if (unknown) failureFields.push("controlState");
  if (status !== "idle" && status !== "running" && status !== "waiting-approval")
    failureFields.push("controlState");

  try {
    const registered = canonicalize(input.registeredWorkspace);
    const cwd = canonicalize(input.nativeCwd);
    if (
      lexicalPathIdentity(registered) !== lexicalPathIdentity(input.registeredWorkspace) ||
      !within(cwd, registered)
    )
      failureFields.push("workspaceRoot");
  } catch {
    failureFields.push("workspaceRoot");
  }

  if (failureFields.length) return { facts: undefined, failureFields };
  return {
    failureFields: [],
    facts: {
      sessionId: input.sessionId,
      nativeId: input.nativeId,
      workspaceId: input.workspaceId,
      registeredWorkspace: canonicalize(input.registeredWorkspace),
      nativeCwd: canonicalize(input.nativeCwd),
      cliDatabaseIdentity: input.cliDatabaseIdentity as string,
      runtimeBootId: input.runtimeBootId as string,
      launchRevision: input.launchRevision as number,
      bindingCreatedAt: input.binding!.createdAt,
      writerOwnership: "agentkib-managed",
      controlState: status as "idle" | "running" | "waiting-approval",
    },
  };
}
