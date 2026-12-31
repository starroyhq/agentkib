import {
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CODES,
  type SessionAttachmentKinds,
  type SessionQueueItemActions,
} from "@agentkib/runtime-protocol";
import {
  isSerialQueueMode,
  serialQueueRequiresSend,
} from "@agentkib/backend/session-control-validation";
import type { WebDevice } from "./service";
import { snapshotField } from "./catalog-stream";

interface CapabilityProjectionAccess {
  supportsQueuedUploads?: boolean;
  lan: boolean;
  controlsEnabled: boolean;
  fullAccess: boolean;
  deleteRestricted?: boolean;
}

/** Absence of role evidence only permits deletion with both grants. */
export function sessionDeleteRequiresManage(
  catalog: unknown,
  sessionId: string,
  workspaceId: string,
) {
  const sessions = snapshotField(catalog, "sessions");
  if (!Array.isArray(sessions) || snapshotField(catalog, "orchestrationUnavailable") === true)
    return true;
  const row = sessions.find((item) => snapshotField(item, "id") === sessionId);
  if (snapshotField(row, "workspace_id") !== workspaceId) return true;
  if (snapshotField(row, "orchestrationDeleteProtected") === true) return true;
  const role = snapshotField(snapshotField(row, "orchestration"), "role");
  return role === "lead" || role === "worker";
}

export type QueueEntry = {
  id: string;
  status?: string;
  archived?: true;
  reason?: string;
  input?: { type: string; text?: string }[];
  ownerWait?: boolean;
  ownerWaitDeviceId?: string;
  ownerWaitWorkspaceId?: string;
  actions?: SessionQueueItemActions;
  hasAttachments?: boolean;
  queueSteerDeviceId?: string;
};

/** Publish only a registered pause reason from a paused host queue snapshot. */
export function publicQueuePauseReason(snapshot: unknown) {
  if (
    snapshotField(snapshot, "paused") !== true &&
    snapshotField(snapshot, "requiresResume") !== true
  )
    return;
  const reason = snapshotField(snapshot, "reason");
  switch (reason) {
    case "user-paused":
    case "cancelled":
    case "restart-confirmation-required":
    case "usage-limit":
    case "authorization-changed":
    case "authorization-revoked":
    case "authorization-ended":
    case "control-outcome-unconfirmed":
    case "scheduled-input-unconfirmed":
    case "scheduled-outcome-unknown":
      return reason;
  }
}

export function queueEntryHasAttachments(item: QueueEntry): boolean {
  return (
    item.hasAttachments === true ||
    (item.input ?? []).some(
      (input) =>
        input.type !== "text" ||
        input.text?.split("\n").some((line) => line.startsWith("User attached file ")),
    )
  );
}

export function queueEntryText(item: Pick<QueueEntry, "input">): string {
  return (item.input ?? [])
    .filter((input) => input.type === "text" && !input.text?.startsWith("User attached file "))
    .map((input) => input.text ?? "")
    .join("\n");
}

export const isCodexMode = (mode: unknown) => mode === "codex-managed" || mode === "codex-follower";

export function canDeleteOwnerWait(item: QueueEntry, deviceId: string) {
  return (
    item.actions?.delete?.available === true &&
    (item.ownerWaitDeviceId === deviceId ||
      (deviceId === "desktop-local" && item.status === "unknown"))
  );
}

export function codexPermission(
  operation: string,
): "send" | "approve" | "manage" | "attachments" | "advancedControl" | "organize" | "settings" {
  if (operation === "approve") return "approve";
  if (
    operation === "stop" ||
    operation === "answer" ||
    operation === "terminals-clean" ||
    // Stops AgentKib sending in the device's name after a usage limit; no more than sending.
    operation === "usage-limit-cancel" ||
    operation === "usage-limit-continue"
  )
    return "send";
  if (operation === "attachments") return "attachments";
  if (["resume", "fork"].includes(operation)) return "manage";
  if (["rename", "archive", "unarchive", "delete"].includes(operation)) return "organize";
  if (operation === "settings" || operation === "open-model-picker") return "settings";
  // Compaction is a turn the user starts, as a message is.
  return operation === "send" || operation === "inspect" || operation === "compact"
    ? "send"
    : "advancedControl";
}

export function serialQueueAttachmentKinds(
  features?: Record<string, { available: boolean; attachmentKinds?: SessionAttachmentKinds }>,
): SessionAttachmentKinds | undefined {
  const add = features?.["queue-add"];
  const attachments = features?.attachments;
  if (add?.available !== true || attachments?.available !== true) return;
  const queue = add.attachmentKinds;
  const upload = attachments.attachmentKinds;
  if (
    typeof queue?.image !== "boolean" ||
    typeof queue.files !== "boolean" ||
    typeof upload?.image !== "boolean" ||
    typeof upload.files !== "boolean"
  )
    return;
  const image = queue.image && upload.image;
  const files = queue.files && upload.files;
  if (image || files) return { image, files };
}

/** Also projects a connected DeepSeek Harness, whose features follow the same device roles. */
export function projectClaudeCapabilities(
  result: unknown,
  device: WebDevice,
  access: CapabilityProjectionAccess,
  verified: boolean,
) {
  const data = result as {
    executionMode?: unknown;
    features?: Record<
      string,
      { available: boolean; reason?: string; attachmentKinds?: SessionAttachmentKinds }
    >;
    commands?: unknown;
  };
  const roles: Record<string, keyof WebDevice> = {
    send: "send",
    stop: "send",
    [REMOTE_CAPABILITIES.session.stopPausesQueue]: "send",
    answer: "send",
    // Stops AgentKib sending in the device's name after a usage limit; no more than sending.
    "usage-limit-cancel": "send",
    "usage-limit-continue": "send",
    approve: "approve",
    release: "manage",
    reconcile: "manage",
    inspect: "manage",
    files: "files",
    attachments: "attachments",
    usage: "advancedControl",
    "settings-state": "advancedControl",
    settings: "settings",
    "open-model-picker": "settings",
    "adopt-terminal": "advancedControl",
    "handover-terminal": "advancedControl",
    context: "advancedControl",
    resources: "advancedControl",
    goal: "advancedControl",
    "goal-draft": "advancedControl",
    "goal-set": "advancedControl",
    "goal-pause": "advancedControl",
    "goal-resume": "advancedControl",
    "goal-clear": "advancedControl",
    "queue-list": "advancedControl",
    "queue-add": "advancedControl",
    "queue-update": "advancedControl",
    "queue-delete": "advancedControl",
    "queue-steer": "advancedControl",
    "queue-reorder": "advancedControl",
    "queue-pause": "advancedControl",
    "queue-resume": "advancedControl",
    steer: "advancedControl",
    fork: "manage",
    "recovery-fork": "manage",
    "end-process": "manage",
    rename: "organize",
    archive: "organize",
    unarchive: "organize",
    delete: "organize",
    // As for Codex: a compaction is a turn the user starts, as a message is.
    compact: "send",
  };
  // The command catalog serves composing messages; clients filter it per device.
  const { commands, ...rest } = data;
  return {
    ...rest,
    ...(device.send === true && Array.isArray(commands) ? { commands } : {}),
    features: Object.fromEntries(
      Object.entries(data.features ?? {}).map(([operation, feature]) => {
        // Readers already passed session scope. The hint only describes the host's write lock.
        if (
          operation === "writer-cleanup-restart" &&
          data.executionMode === "claude-managed" &&
          access.controlsEnabled
        )
          return [operation, feature];
        const permission = roles[operation];
        const advanced = ![
          "send",
          "stop",
          "answer",
          "approve",
          "release",
          "reconcile",
          "end-process",
          "inspect",
        ].includes(operation);
        const transport = !access.lan || !advanced;
        const execution =
          [
            "files",
            "inspect",
            "usage",
            "settings-state",
            "goal",
            "queue-list",
            "context",
            "resources",
          ].includes(operation) ||
          ((verified || (operation === "reconcile" && data.executionMode === "claude-managed")) &&
            access.controlsEnabled);
        const allowed =
          permission &&
          device[permission] === true &&
          (operation !== "delete" || !access.deleteRestricted) &&
          (!isSerialQueueMode(data.executionMode) ||
            !serialQueueRequiresSend(operation) ||
            device.send === true) &&
          ((!["usage", "settings-state", "goal", "context", "resources"].includes(operation) &&
            !operation.startsWith("goal-")) ||
            access.fullAccess) &&
          (!["fork", "recovery-fork"].includes(operation) || device.organize === true) &&
          transport &&
          execution &&
          (operation !== "open-model-picker" || data.executionMode === "claude-follower") &&
          (operation !== "adopt-terminal" || device.id === "desktop-local") &&
          (operation !== "handover-terminal" || device.send === true) &&
          (!["attachments", "queue-steer"].includes(operation) || device.send === true) &&
          (!(operation === "queue-delete" && data.executionMode === "claude-managed") ||
            device.send === true) &&
          (operation !== "goal-draft" ||
            (data.executionMode === "claude-managed" && device.send === true));
        if (
          allowed &&
          operation === "queue-add" &&
          isSerialQueueMode(data.executionMode) &&
          feature.attachmentKinds
        ) {
          const { attachmentKinds: _kinds, ...textQueue } = feature;
          const kinds =
            access.supportsQueuedUploads &&
            device.attachments === true &&
            serialQueueAttachmentKinds(data.features);
          return [operation, kinds ? { ...textQueue, attachmentKinds: kinds } : textQueue];
        }
        return [
          operation,
          allowed
            ? feature
            : {
                available: false,
                reason: transport ? REMOTE_ERROR_CODES.permissionDenied : "same_origin_required",
              },
        ];
      }),
    ),
  };
}
export function projectCodexCapabilities(
  result: unknown,
  device: WebDevice,
  access: CapabilityProjectionAccess,
  workspaceAllowed: boolean,
  lanOwnerWait?: QueueEntry,
) {
  const { ownerWaitQueue: _ownerWaitQueue, ...data } = result as {
    features?: Record<string, { available: boolean; reason?: string }>;
    [key: string]: unknown;
  };
  const projected = Object.fromEntries(
    Object.entries(data.features ?? {}).map(([operation, feature]) => {
      const fullOnly =
        ["context", "resources", "settings-state", "usage", "goal"].includes(operation) ||
        operation.startsWith("goal-");
      const lanWaitFeature =
        access.lan &&
        lanOwnerWait !== undefined &&
        (operation === "queue-list" ||
          (operation === "queue-delete" && canDeleteOwnerWait(lanOwnerWait, device.id)));
      const permission =
        lanWaitFeature || operation === REMOTE_CAPABILITIES.session.stopPausesQueue
          ? "send"
          : codexPermission(operation);
      const allowed =
        isCodexMode(data.executionMode) &&
        (operation === "usage" || access.controlsEnabled) &&
        device[permission] === true &&
        (operation !== "delete" || !access.deleteRestricted) &&
        (!fullOnly || access.fullAccess) &&
        (operation !== "fork" || device.organize === true) &&
        (!access.lan || operation === "send" || lanWaitFeature) &&
        workspaceAllowed;
      return [
        operation,
        allowed ? feature : { available: false, reason: REMOTE_ERROR_CODES.permissionDenied },
      ];
    }),
  );
  return {
    ...data,
    features: {
      ...projected,
      ...(projected.resources && !projected.context ? { context: projected.resources } : {}),
    },
  };
}
