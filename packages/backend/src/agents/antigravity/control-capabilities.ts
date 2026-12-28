import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  acpAttachmentFeature,
  type AcpPromptAttachmentSupport,
} from "../../acp-prompt-attachments";
import type { SessionQuery } from "../../session-provider";
import type { AntigravityManagedRunner } from "./antigravity-managed-runner";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function antigravityLiveState(
  current: AntigravityManagedRunner | undefined,
  read: {
    inactiveRevision(): number;
    supervision: boolean;
    unknown: boolean;
    currentLaunch: boolean;
  },
) {
  const snapshot = current?.snapshot() ?? {
    executionMode: "acp-managed",
    status: "idle",
    revision: read.inactiveRevision(),
    turnId: null,
    sendEnabled: true,
    stopEnabled: false,
    approvals: [],
    reason: null,
  };
  if (read.unknown)
    return {
      canAttach: false,
      snapshot: {
        ...snapshot,
        status: "outcome-unknown",
        preservationState: "unknown-unproven",
        recheckAvailable: true,
        explicitNewIntentAvailable: true,
        sendEnabled: false,
        stopEnabled: false,
        reason: "control-outcome-unconfirmed",
      },
    };
  const runningDraft =
    (current?.running || snapshot.status === "waiting-approval") &&
    read.currentLaunch &&
    !snapshot.cancelling &&
    snapshot.activity !== "compacting";
  return {
    canAttach: snapshot.sendEnabled === true || runningDraft,
    snapshot: { ...snapshot, ...(read.supervision && current?.workerObservation()) },
  };
}

export function projectAntigravityQuery(
  request: SessionQuery,
  live: Record<string, unknown> & { promptAttachments?: AcpPromptAttachmentSupport },
  acpEnabled: boolean,
  runtimeBootId: string,
  deleteFeature?: { available: boolean; reason?: string },
  shallowSupport = false,
) {
  const experimental = request.experimentalEnabled === true;
  if (live.status === "unsupported") {
    if (request.operation !== "capabilities") return live;
    const operations = [
      "send",
      "stop",
      "approve",
      "answer",
      "inspect",
      "resume",
      "usage",
      "attachments",
    ];
    if (acpEnabled && live.reason === REMOTE_ERROR_CODES.antigravityAcpList)
      operations.push("settings-state", "settings");
    if (!acpEnabled)
      operations.push(
        "settings-state",
        "settings",
        "fork",
        "queue",
        "queue-list",
        "queue-add",
        "queue-update",
        "queue-delete",
        "queue-reorder",
        "queue-pause",
        "queue-resume",
        "queue-steer",
      );
    return {
      ...live,
      features: {
        ...(deleteFeature && { delete: deleteFeature }),
        ...Object.fromEntries(
          operations.map((operation) => [operation, { available: false, reason: live.reason }]),
        ),
        ...(!acpEnabled && typeof live.workspaceId === "string"
          ? { inspect: { available: true }, "queue-list": { available: true } }
          : {}),
      },
    };
  }
  const approvals = Array.isArray(live.approvals) ? live.approvals : [];
  const reason = experimental ? live.reason : "control-disabled";
  const canSend = experimental && live.status === "idle" && live.sendEnabled === true;
  const canDraft =
    experimental && (live.status === "running" || live.status === "waiting-approval");
  const features = {
    ...(deleteFeature && { delete: deleteFeature }),
    send: canSend
      ? { available: true }
      : {
          available: false,
          reason:
            live.activity === "compacting" ? "session-compacting" : (reason ?? "session-busy"),
        },
    stop:
      experimental && live.stopEnabled === true
        ? { available: true }
        : { available: false, reason: reason ?? "session-not-running" },
    approve:
      experimental && approvals.some((item) => isObject(item) && item.supported === true)
        ? { available: true }
        : { available: false, reason: reason ?? "no-supported-approval" },
    answer: { available: false, reason: "unsupported-operation" },
    attachments:
      canSend || (canDraft && live.promptAttachments)
        ? acpAttachmentFeature(live.promptAttachments)
        : { available: false, reason: reason ?? "session-busy" },
    "settings-state": { available: true },
    settings:
      experimental && live.status === "idle" && live.turnId === null
        ? { available: true }
        : { available: false, reason: reason ?? "session-busy" },
    inspect: { available: true },
    resume: { available: false, reason: "unsupported-operation" },
    usage:
      isObject(live.usage) && live.usage.available === true
        ? { available: true }
        : { available: false, reason: "usage-not-reported" },
  };
  if (shallowSupport) {
    for (const operation of ["stop", "approve", "attachments", "settings", "resume"] as const)
      features[operation] = { available: false, reason: "shallow-support-operation-disabled" };
  }
  if (request.operation === "capabilities")
    return {
      sessionId: request.sessionId,
      executionMode: "acp-managed",
      runtimeBootId,
      ...(shallowSupport ? { supportTier: "shallow" } : {}),
      status: live.status,
      reason: live.reason,
      features,
    };
  return {
    sessionId: request.sessionId,
    executionMode: "acp-managed",
    runtimeBootId,
    status: live.status,
    revision: live.revision,
    turnId: live.turnId,
    approvals,
    reason: live.reason,
  };
}

/** Catalog projection of the current managed transport, when it has attached. */
export function antigravityContinuation<T extends { id: string }>(
  session: T,
  live: Record<string, unknown> | undefined,
): T {
  if (!live) return session;
  const status =
    live.status === "running"
      ? "running"
      : live.status === "waiting-approval"
        ? "awaiting-approval"
        : live.status === "outcome-unknown"
          ? "outcome-unknown"
          : "idle";
  return {
    ...session,
    continuation: {
      status,
      executionLocation: "agentkib",
      ownershipReason: null,
      reason:
        status === "outcome-unknown"
          ? "control-outcome-unconfirmed"
          : typeof live.reason === "string"
            ? live.reason
            : null,
    },
  };
}
