import {
  readPendingManagedCommands,
  readUnknownManagedCommands,
  type UnknownManagedCommands,
} from "../../managed-ledger";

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
  stop: ["stop", "worker-restart"],
  settings: ["settings", "open-model-picker"],
  report: ["orchestration-report", "report"],
  lease: ["adopt-terminal", "handover-terminal", "release"],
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

const global = ["lease", "unclassified"] as const;
const fences = {
  send: ["send", "steer", ...global],
  steer: global,
  stop: ["stop", ...global],
  settings: ["settings", ...global],
  assign: ["send", "steer", ...global],
  takeover: ["send", "steer", "stop", "report", "interaction", ...global],
  handback: global,
  "terminal-resume": ["send", "steer", ...global],
  report: ["send", "report", ...global],
  interaction: ["interaction", ...global],
  other: global,
} satisfies Record<string, readonly CommandKind[]>;

export type ClaudeCommandFence = keyof typeof fences;
type FenceContext = { requestId?: string; activeTurn?: boolean };

export function claudeControlFence(operation: string): ClaudeCommandFence {
  const kind = kindsByOperation.get(operation);
  return kind === undefined || kind === "unclassified" || kind === "lease" ? "other" : kind;
}

export function claudeCommandFences(commands: UnknownManagedCommands) {
  return (target: ClaudeCommandFence, { requestId, activeTurn }: FenceContext = {}) =>
    commands.some((row) => {
      const kind = claudeCommandKind(row.evidence);
      if (target === "send" && activeTurn && kind === "steer") return false;
      if (target === "report" && kind === "report" && row.requestId !== requestId) return false;
      if (target !== "report" && requestId === row.requestId) return false;
      return (fences[target] as readonly CommandKind[]).includes(kind);
    });
}

export function claudeCommandUnconfirmed(
  dataDir: string,
  sessionId: string,
  target: ClaudeCommandFence,
  context?: FenceContext,
): boolean {
  const commands =
    target === "handback"
      ? readPendingManagedCommands(dataDir, sessionId)
      : readUnknownManagedCommands(dataDir, sessionId);
  return claudeCommandFences(commands)(target, context);
}
