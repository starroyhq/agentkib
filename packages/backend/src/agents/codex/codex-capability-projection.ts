import { REMOTE_CAPABILITIES } from "@agentkib/runtime-protocol";
import { codexGoalCapabilities } from "./codex-goal-capabilities";
import type { ManagedRecord } from "./managed-records";

export const OWNER_WAIT_REASON = "codex-waiting-for-owner";

type Feature = { available: boolean; reason?: string };
type LiveFacts = Readonly<Record<string, unknown>>;
type ProtocolEvidence = Readonly<{
  sessionId: string;
  controls: boolean;
  live: LiveFacts;
  archived: boolean;
  native: boolean;
  unknown: boolean;
  refusal?: string;
}>;
type ColdInputs = ProtocolEvidence &
  Readonly<{
    runtimeBootId: string;
    executable: boolean;
    preflightReason: string | null;
    retiring: boolean;
    unknownNonDelete: boolean;
    waiting?: Readonly<{
      worker: boolean;
      paused: boolean;
      delivering: boolean;
    }>;
    waitBound: boolean;
    personalWait?: Readonly<{ delivering: boolean; bootId?: string }>;
  }>;
export type CodexCapabilityInputs =
  | (ColdInputs &
      Readonly<{
        kind: "inactive";
        handoff: boolean;
        hostedQueue: Readonly<Record<string, unknown>>;
      }>)
  | (ColdInputs &
      Readonly<{
        kind: "follower";
        settings: Feature;
        settingsStaged: boolean;
      }>)
  | (ProtocolEvidence &
      Readonly<{
        kind: "resident";
        verified: boolean;
        released: boolean;
        goal: ManagedRecord["goal"];
        queueMissing: boolean;
        hostedQueue: Readonly<Record<string, unknown>>;
        limit: readonly [boolean, boolean];
        credentialReason?: string;
      }>);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function codexCanSetNextTurn(status: unknown): boolean {
  return (
    status === "idle" ||
    status === "running" ||
    status === "awaiting-approval" ||
    status === "waiting-input"
  );
}

export function codexOwnerWaitAvailable(live: LiveFacts, controls: boolean): boolean {
  return (
    controls &&
    live.ownerWaitAvailable === true &&
    (live.reason === "codex-owner-busy" || isDesktopUnavailable(live.reason))
  );
}

export function usesResidentCredentials(
  live: LiveFacts,
  {
    controls,
    verified,
    unknown,
    archived,
  }: Pick<
    Extract<CodexCapabilityInputs, { kind: "resident" }>,
    "controls" | "verified" | "unknown" | "archived"
  >,
): boolean {
  return (
    live.reason === null &&
    controls &&
    verified &&
    live.activity !== "compacting" &&
    !unknown &&
    !archived &&
    codexCanSetNextTurn(live.status)
  );
}

export function isDesktopUnavailable(reason: unknown): boolean {
  return (
    typeof reason === "string" &&
    [
      "codex-desktop-owner-missing",
      "codex-desktop-owner-unavailable",
      "codex-desktop-ipc-unavailable",
      "codex-desktop-ipc-incompatible",
      "codex-desktop-thread-open-failed",
      "platform-unsupported",
    ].includes(reason)
  );
}

const coldOperations = [
  "send",
  "stop",
  "approve",
  "answer",
  "resume",
  "steer",
  "queue-list",
  "queue-add",
  "queue-update",
  "queue-delete",
  "queue-reorder",
  "queue-start",
  "rename",
  "archive",
  "unarchive",
  "fork",
  "settings",
  "settings-state",
  "goal",
  "goal-set",
  "goal-pause",
  "goal-resume",
  "goal-clear",
  "usage-limit-cancel",
  "usage-limit-continue",
  "resources",
  "attachments",
  "worktree-create",
  "branch-switch",
  "usage",
  "terminals-clean",
];

type Features = Record<string, { available: boolean; reason?: string }>;

function coldCodexFeatures(reason: string): Features {
  return Object.fromEntries(
    coldOperations.map((operation) => [operation, { available: false, reason }]),
  );
}

const queueDependentCapabilities = [
  "queue",
  "queue-list",
  "queue-add",
  "queue-update",
  "queue-delete",
  "queue-reorder",
  "queue-start",
  "queue-pause",
  "queue-resume",
  "queue-steer",
  REMOTE_CAPABILITIES.session.stopPausesQueue,
];

export function restrictCodexQueueFeatures(
  features: Record<string, unknown>,
  reason: string,
  sendDependsOnWaiting = false,
): void {
  const unavailable = { available: false, reason };
  for (const operation of queueDependentCapabilities)
    if (operation in features) features[operation] = unavailable;
  if (sendDependsOnWaiting) features.send = unavailable;
}

const unavailableFollowerOperations = [
  "answer",
  "resume",
  "steer",
  "queue-list",
  "queue-add",
  "queue-update",
  "queue-delete",
  "queue-reorder",
  "queue-start",
  "archive",
  "unarchive",
  "goal-set",
  "goal-pause",
  "goal-resume",
  "goal-clear",
  "worktree-create",
  "branch-switch",
  "terminals-clean",
  "compact",
];

function followerUnavailableFeatures() {
  return unavailableFollowerOperations.map(
    (operation) =>
      [operation, { available: false, reason: "follower-operation-unverified" }] as const,
  );
}
function follower(input: Extract<CodexCapabilityInputs, { kind: "follower" }>) {
  const { live: f, controls, waiting, personalWait, unknown, refusal } = input;
  const forkable =
    controls &&
    !input.preflightReason &&
    !input.archived &&
    (f.reason === null || f.reason === "codex-owner-busy") &&
    !unknown &&
    input.native &&
    !input.retiring;
  const forkOrRenameReason =
    input.preflightReason ?? (typeof f.reason === "string" ? f.reason : "codex-owner-busy");
  const forkOrRename = forkable
    ? { available: true }
    : { available: false, reason: forkOrRenameReason };
  const deleteReason = !controls
    ? "control-disabled"
    : input.preflightReason && input.native
      ? input.preflightReason
      : input.unknownNonDelete
        ? "control-outcome-unconfirmed"
        : input.retiring
          ? "session-retiring"
          : "codex-owner-busy";
  const send =
    f.sendEnabled === true
      ? { available: true }
      : {
          available: false,
          reason:
            input.settingsStaged && !f.reason
              ? "codex-owner-busy"
              : typeof f.reason === "string"
                ? f.reason
                : f.activity === "compacting"
                  ? "session-compacting"
                  : !controls
                    ? "control-disabled"
                    : "session-busy",
        };
  const features = Object.fromEntries([
    ...followerUnavailableFeatures(),
    ["settings", input.settings],
    ["send", send],
    // Images go with the message that starts the owner's next turn; the owner reads
    // them by path, as AgentKib's own Codex runner does.
    ["attachments", send],
    [
      "stop",
      f.stopEnabled === true ? { available: true } : { available: false, reason: "no-active-turn" },
    ],
    [
      "approve",
      controls &&
      !unknown &&
      Array.isArray(f.approvals) &&
      f.approvals.some((item) => isObject(item) && item.supported === true)
        ? { available: true }
        : {
            available: false,
            reason: unknown ? "control-outcome-unconfirmed" : "no-supported-approval",
          },
    ],
    ["fork", forkOrRename],
    ["rename", forkOrRename],
    ["inspect", { available: !!input.executable, reason: input.preflightReason ?? undefined }],
    ...["settings-state", "goal", "resources"].map((operation) => [
      operation,
      input.preflightReason
        ? { available: false, reason: input.preflightReason }
        : { available: true },
    ]),
    [
      "usage",
      isObject(f.usage) && f.usage.available === true
        ? { available: true }
        : { available: false, reason: "usage-not-reported" },
    ],
    ["delete", { available: false, reason: deleteReason }],
  ]);
  if (personalWait) {
    features["queue-list"] = { available: true };
    features["queue-delete"] = {
      available:
        controls && (!personalWait.delivering || personalWait.bootId !== input.runtimeBootId),
    };
  }
  if (waiting && !waiting.worker)
    features.send = {
      available: controls && !!personalWait && waiting.paused && !waiting.delivering,
      reason: OWNER_WAIT_REASON,
    };
  if (refusal) restrictCodexQueueFeatures(features, refusal, input.waitBound);
  return {
    sessionId: input.sessionId,
    executionMode: "codex-follower",
    codexDesktopVersion: f.codexDesktopVersion,
    ...(personalWait && !refusal && { ownerWaitQueue: true }),
    runtimeBootId: input.runtimeBootId,
    status: f.status,
    reason: f.reason ?? refusal ?? null,
    executionLocation: "external",
    ownershipReason: null,
    features,
  };
}

function inactive(input: Extract<CodexCapabilityInputs, { kind: "inactive" }>) {
  const { live, controls, waiting, personalWait, refusal } = input;
  const unavailableReason = typeof live.reason === "string" ? live.reason : "session-not-running";
  const allowed = controls && live.reason === null;
  const forkAllowed =
    controls &&
    !input.preflightReason &&
    !input.archived &&
    (live.reason === null || live.reason === "codex-owner-busy") &&
    !input.unknown &&
    input.native &&
    !input.retiring;
  const features = coldCodexFeatures(unavailableReason);
  const send =
    allowed && typeof live.sendDisabledReason !== "string"
      ? { available: true }
      : {
          available: false,
          reason:
            allowed && typeof live.sendDisabledReason === "string"
              ? live.sendDisabledReason
              : unavailableReason === "session-not-running"
                ? "control-disabled"
                : unavailableReason,
        };
  features.send = send;
  features.fork = forkAllowed
    ? { available: true }
    : {
        available: false,
        reason:
          unavailableReason === "session-not-running" ? "control-disabled" : unavailableReason,
      };
  features.inspect = { available: !!input.executable, reason: input.preflightReason ?? undefined };
  for (const operation of ["settings-state", "goal", "resources"])
    features[operation] = input.preflightReason
      ? { available: false, reason: input.preflightReason }
      : { available: true };
  features.unarchive =
    controls && !input.preflightReason && input.archived && !input.unknown
      ? { available: true }
      : { available: false, reason: input.preflightReason ?? "session-not-archived" };
  // Deleting starts no runner and includes archived conversations, as Codex's own does.
  // Only another process holding the thread blocks it; an unconfirmed earlier delete
  // is retried by the next one.
  const deleteReason = !controls
    ? "control-disabled"
    : input.preflightReason && input.native
      ? input.preflightReason
      : input.unknownNonDelete
        ? "control-outcome-unconfirmed"
        : input.retiring
          ? "session-retiring"
          : live.ownershipReason === "codex-owner-busy"
            ? "codex-owner-busy"
            : null;
  features.delete = deleteReason ? { available: false, reason: deleteReason } : { available: true };
  // Model choices can be saved before the first turn. Execution obtains its own writer.
  for (const operation of ["settings", "rename", "archive", "attachments", "compact"])
    features[operation] = allowed ? { available: true } : send;
  // The Codex app holds the thread with no window answering for it: a message (with its
  // attachments, as a follower sends them) asks the app to take it (desktop handoff).
  if (input.handoff) {
    features.send = { available: true };
    features.attachments = { available: true };
  }
  if (personalWait) {
    features["queue-list"] = { available: true };
    features["queue-delete"] =
      controls && (!personalWait.delivering || personalWait.bootId !== input.runtimeBootId)
        ? { available: true }
        : { available: false, reason: OWNER_WAIT_REASON };
  }
  if (waiting) {
    features.send =
      controls &&
      (waiting.worker || personalWait) &&
      waiting.paused &&
      !waiting.delivering &&
      (live.reason === null || codexOwnerWaitAvailable(live, controls))
        ? { available: true }
        : { available: false, reason: OWNER_WAIT_REASON };
  } else if (codexOwnerWaitAvailable(live, controls)) {
    features.send = { available: true };
    features.attachments = { available: true };
  }
  if (!waiting) Object.assign(features, input.hostedQueue);
  if (refusal) restrictCodexQueueFeatures(features, refusal, input.waitBound);
  return {
    sessionId: input.sessionId,
    executionMode: "codex-managed",
    ...(personalWait && !refusal && { ownerWaitQueue: true }),
    runtimeBootId: input.runtimeBootId,
    status: live.status,
    reason: live.reason ?? refusal ?? null,
    executionLocation: live.executionLocation,
    ownershipReason: live.ownershipReason,
    features,
  };
}

function resident(input: Extract<CodexCapabilityInputs, { kind: "resident" }>) {
  const { live, controls, unknown, verified, refusal } = input;
  const healthy = live.reason === null && controls;
  const idle = live.status === "idle";
  const running = live.status === "running";
  const compacting = live.activity === "compacting";
  const features: Record<string, Record<string, unknown>> = {};
  const set = (operation: string, available: boolean, reason = "session-state-unavailable") => {
    features[operation] = available ? { available: true } : { available: false, reason };
  };
  const hasNative = input.native;
  const runnerConnected = true;
  const controlReason = !verified
    ? "unsupported-codex-cli-version"
    : !controls
      ? "control-disabled"
      : unknown
        ? "control-outcome-unconfirmed"
        : typeof live.reason === "string"
          ? live.reason
          : input.archived
            ? "session-archived"
            : compacting
              ? "session-compacting"
              : "session-busy";
  set("inspect", verified, "unsupported-codex-cli-version");
  set(
    "resume",
    Boolean(
      controls &&
      verified &&
      !unknown &&
      hasNative &&
      input.released &&
      !input.archived &&
      !runnerConnected,
    ),
    unknown
      ? "control-outcome-unconfirmed"
      : !hasNative
        ? "native-session-unconfirmed"
        : input.archived
          ? "session-archived"
          : "session-already-managed",
  );
  for (const operation of ["settings-state", "goal", "resources"])
    set(operation, verified, "unsupported-codex-cli-version");
  set("usage", true);
  const controlsReady = verified && healthy && !compacting && !unknown && !input.archived;
  const idleControls = controlsReady && idle;
  for (const operation of ["send", "rename", "archive", "fork", "compact", "delete"])
    set(operation, idleControls, controlReason);
  set(
    "settings",
    controlsReady && runnerConnected && codexCanSetNextTurn(live.status),
    controlReason,
  );
  Object.assign(
    features,
    codexGoalCapabilities({
      goal: input.goal,
      healthy: verified && healthy && !compacting && !unknown,
      idle: idleControls,
      settingsConfirmed: live.settingsConfirmed === true,
      reason: controlReason,
    }),
  );
  set("unarchive", verified && controls && live.status === "archived", "session-not-archived");
  set(
    "steer",
    verified && healthy && running && !compacting && !unknown,
    compacting ? "session-compacting" : "session-requires-running-turn",
  );
  set("stop", live.stopEnabled === true, "no-active-turn");
  // false once this runner's CLI declined thread/queue/list; null before it was asked.
  const queueMissing = input.queueMissing;
  const queueReason = queueMissing ? "unsupported-codex-cli-version" : controlReason;
  set("queue-list", verified && healthy && runnerConnected && !queueMissing, queueReason);
  set(
    "queue-add",
    verified && healthy && running && !unknown && !queueMissing,
    queueMissing ? queueReason : "session-requires-running-turn",
  );
  for (const operation of ["queue-update", "queue-delete", "queue-reorder"])
    set(
      operation,
      verified && healthy && runnerConnected && !unknown && !queueMissing,
      queueReason,
    );
  for (const operation of ["queue-start", "worktree-create", "branch-switch"])
    set(operation, false, "native-operation-not-integrated");
  Object.assign(features, input.hostedQueue);
  const [canCancelLimit, canContinueLimit] = input.limit;
  set("usage-limit-cancel", canCancelLimit, "usage-limit-continue-unavailable");
  set("usage-limit-continue", canContinueLimit, "usage-limit-continue-unavailable");
  set("approve", verified && healthy && runnerConnected && !unknown, controlReason);
  // Background terminals end with the runner's process, so only a running one has any.
  set("terminals-clean", verified && healthy && runnerConnected && !unknown, controlReason);
  set("answer", verified && healthy && runnerConnected && !unknown, controlReason);
  // Uploads go with send, steer or queue-add, which each check their own state again.
  // Images become native localImage input; other files a path the turn may read.
  set(
    "attachments",
    verified && healthy && runnerConnected && !unknown && !input.archived,
    controlReason,
  );
  if (refusal) restrictCodexQueueFeatures(features, refusal);
  if (input.credentialReason)
    for (const operation of ["send", "settings"])
      if (features[operation]?.available === true) set(operation, false, input.credentialReason);
  return {
    sessionId: input.sessionId,
    executionMode: "codex-managed",
    status: live.status,
    reason: live.reason ?? refusal ?? null,
    features,
  };
}

export function projectCodexCapability(input: CodexCapabilityInputs) {
  const result =
    input.kind === "follower"
      ? follower(input)
      : input.kind === "inactive"
        ? inactive(input)
        : resident(input);
  for (const feature of Object.values(result.features))
    if (feature && typeof feature === "object") Object.freeze(feature);
  Object.freeze(result.features);
  return Object.freeze(result);
}
