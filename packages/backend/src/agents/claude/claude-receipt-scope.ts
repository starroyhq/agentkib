import { readPendingManagedCommands, type UnknownManagedCommands } from "../../managed-ledger";

type CommandKind =
  | "send"
  | "steer"
  | "stop"
  | "settings"
  | "report"
  | "lease"
  | "interaction"
  | "other"
  | "unclassified";
const operations: Record<Exclude<CommandKind, "unclassified">, readonly string[]> = {
  send: ["create", "send", "resume", "compact", "usage-limit-continue"],
  steer: ["steer", "queue-steer"],
  stop: ["stop"],
  settings: ["settings", "open-model-picker"],
  report: ["orchestration-report", "report"],
  lease: ["adopt-terminal", "handover-terminal", "release", "worker-restart"],
  interaction: ["approve", "answer"],
  other: [
    "rename",
    "fork",
    "archive",
    "unarchive",
    "goal-set",
    "goal-pause",
    "goal-resume",
    "goal-clear",
    "queue-add",
    "queue-update",
    "queue-delete",
    "queue-reorder",
    "queue-pause",
    "queue-resume",
    "usage-limit-cancel",
    "reconcile",
  ],
};
const kindsByOperation = new Map(
  Object.entries(operations).flatMap(([kind, names]) =>
    names.map((name) => [name, kind as CommandKind] as const),
  ),
);

export function claudeCommandKind(evidence: Record<string, unknown> | null): CommandKind {
  const operation = evidence?.operation;
  if (typeof operation !== "string") return "unclassified";
  if (
    evidence?.executionMode === "claude-follower" &&
    (operation === "queue-add" || operation === "queue-delete")
  )
    return "steer";
  if (operation === "send" && evidence?.workKind === "report") return "report";
  return kindsByOperation.get(operation) ?? "unclassified";
}

/** Only unresolved execution ownership can prevent an independent command. */
export function claudeOwnershipPending(
  commands: UnknownManagedCommands,
  transferring = false,
): boolean {
  return commands.some(({ evidence }) => {
    const kind = claudeCommandKind(evidence);
    return kind === "lease" || (transferring && kind === "unclassified");
  });
}

export function claudeHasPendingOwnership(
  dataDir: string,
  sessionId: string,
  transferring = false,
): boolean {
  return claudeOwnershipPending(readPendingManagedCommands(dataDir, sessionId), transferring);
}
