import { coldClaudeStatus } from "./claude-execution";
import { supportsClaudeVersion } from "./claude-version";
import {
  CLAUDE_CREATION_PERMISSION_MODES,
  claudeModelIdentity,
  REMOTE_CAPABILITIES,
  REMOTE_CONVERSATION_BLOCK_IDENTITY_CONTRACT,
  REMOTE_ERROR_CODES,
  claudeModelOption,
  isClaudePermissionMode,
} from "@agentkib/runtime-protocol";
import type { ConversationEventPage } from "../../session-events";
import { stableJson } from "../../sessions/control-admission";
import { carryHistoryDelivery } from "../../sessions/history-delivery";
import { displayNativeHandoverModel } from "./claude-handover-model-state";
import type { ClaudeRecord } from "./claude-managed-record";
import type {
  ClaudeManagedRunnerProcess,
  ClaudeObservedPermissionMode,
  ClaudeRunnerOptionsSnapshot,
} from "./claude-managed-runner";
import {
  canSteerClaudeQueueItem,
  validClaudeDeviceId,
  type ClaudeHostState,
  type ClaudeHostStateStore,
  type ClaudeSettings,
} from "./claude-host-state";

import { claudeEffortNeedsModel } from "./claude-runner-options";
import { claudeScheduleNeedsUser, claudeScheduleView } from "./claude-schedule-recovery";

/**
 * Which permission mode this session runs in, for display only. The CLI's own report wins;
 * a retired worker keeps showing its last report (marked `previous`); only a session whose
 * mode was never observed and that has no selection can carry the "possibly auto" hint.
 * Nothing here is inferred: an unknown mode stays `mode: null`. Every observation passing
 * through also becomes the session's last report.
 *
 * Total on purpose. The runner reports a failing snapshot callback as a session failure and
 * kills the process, and #streamLive runs inside that callback for every CLI frame, so this
 * returns undefined (no `permission` field) instead of ever throwing.
 */
export function projectClaudePermissionView(
  id: string,
  runner: ClaudeManagedRunnerProcess | undefined,
  lastPermission: Map<string, ClaudeObservedPermissionMode>,
  version: string | null,
  host: ClaudeHostState,
): { mode: ClaudeObservedPermissionMode | null; previous?: true; possiblyAuto?: true } | undefined {
  try {
    const mode = runner?.hasWorker ? runner.observedPermissionMode : null;
    if (mode != null) {
      lastPermission.set(id, mode);
      return { mode };
    }
    const previous = lastPermission.get(id) ?? host.lastConfirmedOptions?.permissionMode;
    if (previous != null) return { mode: previous, previous: true };
    // Organization policy can change the CLI's default. This hint never reports a known mode.
    return {
      mode: null,
      ...(host.settings.permissionMode === undefined &&
        supportsClaudeVersion(version ?? "", "2.1.285") && { possiblyAuto: true as const }),
    };
  } catch {
    return undefined;
  }
}

export function projectClaudeLiveOwnership(
  live: Record<string, unknown>,
  ownershipReason: string | null,
): void {
  if (ownershipReason) {
    live.sendEnabled = false;
    if (live.status !== "outcome-unknown") live.reason = ownershipReason;
    if (
      ["claude-owner-busy", "claude-background-session-running", "owner-opened-elsewhere"].includes(
        ownershipReason,
      )
    )
      live.executionLocation = "external";
  } else if (
    typeof live.reason === "string" &&
    [
      "claude-owner-busy",
      "claude-background-session-running",
      "owner-opened-elsewhere",
      "claude-owner-check-unavailable",
    ].includes(live.reason)
  )
    live.reason = null;
}

export function projectClaudeMissingHistory(live: Record<string, unknown>): void {
  Object.assign(live, {
    status: "outcome-unknown",
    reason: REMOTE_ERROR_CODES.claudeTranscriptMissing,
    sendEnabled: false,
    stopEnabled: false,
  });
}

export function projectClaudeManagedLiveSource(
  record: Pick<ClaudeRecord, "nativeId" | "workspaceId" | "released"> | null | undefined,
  bootId: string,
  blockScope: unknown,
) {
  return {
    sourceSessionId: record?.nativeId ?? null,
    workspaceId: record?.workspaceId ?? null,
    runtimeBootId: bootId,
    executionMode: "claude-managed",
    ...(record && !record.released && { sendAdmissionVersion: 1 }),
    ...(record &&
      !record.released &&
      typeof blockScope === "function" && {
        [REMOTE_CAPABILITIES.live.blockIdentityProjection]:
          REMOTE_CONVERSATION_BLOCK_IDENTITY_CONTRACT.projection.value,
      }),
  };
}

export function projectClaudeQueue(
  state: ClaudeHostState,
  released = false,
  publishedInputId?: string,
): Record<string, unknown> {
  const unconfirmedItemIds = state.work
    .filter((item) => item.kind === "queue" && item.outcomeUnconfirmed)
    .map((item) => item.id);
  const schedule = claudeScheduleView(state, released);
  const automationPaused =
    !released &&
    state.reason !== "released" &&
    claudeScheduleNeedsUser(state) &&
    state.work.some(
      ({ kind, status }) => status === "pending" && (kind === "report" || kind === "continue"),
    );
  return {
    available: true,
    ...(unconfirmedItemIds.length ? { unconfirmedItemIds } : {}),
    ...schedule,
    reason: schedule.reason ?? (automationPaused ? "turn-failed" : null),
    requiresResume: schedule.paused || automationPaused,
    data: state.work
      .filter(
        (item) =>
          item.kind === "queue" &&
          ["pending", "claimed", "dispatched", "unknown"].includes(item.status),
      )
      .map((item) => ({
        id: item.id,
        clientUserMessageId: item.originRequestId,
        requestId: item.requestId,
        deviceId: item.deviceId,
        input: typeof item.input === "string" ? [{ type: "text", text: item.input }] : item.input,
        // The ledger has to fence edits before writing to stdin. Readers can hide the
        // queue row only after the corresponding user row has been published.
        status:
          item.status === "dispatched" && item.requestId !== publishedInputId
            ? "claimed"
            : item.status,
        createdAt: item.createdAt,
        requiresAttachments: item.requiresAttachments,
        actions: { steer: { available: canSteerClaudeQueueItem(item) } },
        queueSteerDeviceId: item.deviceId,
      })),
    nextCursor: null,
  };
}

export function projectClaudeManagedHistory(
  runner: ClaudeManagedRunnerProcess | undefined,
  history: ConversationEventPage | null,
  count: number,
  streamSnapshot: boolean,
): Record<string, unknown> | ConversationEventPage {
  const firstTurn = runner?.firstTurnItems() ?? [];
  const native = history?.events ?? [];
  let events: Array<Record<string, unknown> | (typeof native)[number]> = native;
  let pendingFirstTurn = false;
  if (firstTurn.length && (!history || history.next_cursor === null)) {
    const ids = new Set(native.map((item) => item.id));
    const pending = firstTurn.filter((item) => !ids.has(String(item.id)));
    if (pending.length) {
      pendingFirstTurn = true;
      // The verified file may already have the prompt and still be waiting for its reply.
      events = [
        ...pending.filter((item) => item.kind === "user-message"),
        ...native,
        ...pending.filter((item) => item.kind === "agent-message"),
      ].slice(-count);
    } else runner?.forgetFirstTurnItems();
  }
  // A reader joining after the upsert can show the same user row while the transcript
  // catches up. Keep the native cursor and let a verified row with that UUID win.
  const input = streamSnapshot ? runner?.publishedUserInput : undefined;
  if (input && !events.some((item) => item.id === input.id)) {
    const turnStart = events.findIndex((item) => item.turn_id === input.id);
    const index = turnStart < 0 ? events.length : turnStart;
    events = [...events.slice(0, index), input, ...events.slice(index)];
  }
  if (history && !pendingFirstTurn) return carryHistoryDelivery(history, { ...history, events });
  // A first turn assembled from live items does not establish a native page boundary.
  return carryHistoryDelivery(history, {
    events,
    warnings: history?.warnings ?? [],
    ...(history?.block_source_scope && { block_source_scope: history.block_source_scope }),
  });
}

export function readClaudeSettingsInput(
  value: Record<string, unknown>,
  previous: ClaudeSettings = {},
): ClaudeSettings {
  if (value.resetDefaults === true) return {};
  const result = { ...previous };
  if (value.model !== undefined) {
    if (typeof value.model !== "string" || !value.model.trim() || value.model.length > 256)
      throw new Error("invalid-model");
    result.model = value.model;
  }
  if (value.effort !== undefined) {
    if (value.effort === null) delete result.effort;
    else if (!["low", "medium", "high", "xhigh", "max"].includes(String(value.effort)))
      throw new Error("unsupported-effort");
    else result.effort = value.effort as ClaudeSettings["effort"];
  }
  if (value.permissionMode !== undefined) {
    if (!isClaudePermissionMode(value.permissionMode))
      throw new Error("unsupported-permission-mode");
    result.permissionMode = value.permissionMode;
  }
  return result;
}

export function prepareClaudeSettingsRevision(value: Record<string, unknown>, bootId: string) {
  const allowed = new Set([
    "operation",
    "sessionId",
    "deviceId",
    "runtimeBootId",
    "expectedRevision",
    "experimentalEnabled",
  ]);
  if (
    !validClaudeDeviceId(value.deviceId) ||
    value.runtimeBootId !== bootId ||
    value.experimentalEnabled !== true ||
    typeof value.expectedRevision !== "number" ||
    !Number.isSafeInteger(value.expectedRevision) ||
    value.expectedRevision < 0 ||
    Object.keys(value).some((key) => !allowed.has(key))
  )
    throw new Error("invalid-managed-settings-prepare");
  return value.expectedRevision;
}

/** Validate writes against the same native catalog the user saw. */
export function verifyClaudeCatalogSelection(
  settings: ClaudeSettings,
  catalog: Pick<ClaudeRunnerOptionsSnapshot, "models" | "settings">,
): ClaudeSettings {
  const name = settings.model ?? catalog.settings.model;
  const option = name ? claudeModelOption(catalog.models, name) : undefined;
  if (settings.model && !option) throw new Error("unsupported-model");
  if (settings.effort && !option?.supportedEffortLevels?.includes(settings.effort))
    throw new Error("unsupported-effort");
  return settings.model && option ? { ...settings, model: option.value } : settings;
}

export function shouldStageClaudeNativeSelection(
  input: Record<string, unknown>,
  host: ClaudeHostState,
  runner: ClaudeManagedRunnerProcess | undefined,
  pendingSelection: boolean,
  hasGoalEndpoint: boolean,
): boolean {
  if (
    input.operation !== "settings" ||
    !host.nativeHandoverModel ||
    input.resetDefaults === true ||
    input.permissionMode !== undefined ||
    (input.model === undefined && typeof input.effort !== "string") ||
    hasGoalEndpoint ||
    !runner?.canStageIdleSettings()
  )
    return false;
  const model = host.settings.model;
  // Only a confirmed, explicit selection already active on this runner can
  // take an effort-only change without altering the next launch selection.
  if (pendingSelection || !model || input.model !== undefined) return true;
  const option = claudeModelOption(runner.optionsSnapshot.models, model);
  return !option?.supportedEffortLevels?.some((level) => level === input.effort);
}

function handoverEffortNeedsModel(host: ClaudeHostState) {
  // Transcript and CLI observations omit selectors such as [1m], opusplan, and default.
  // Even matching effective models cannot prove the selector for the next launch.
  return claudeEffortNeedsModel(host.nativeHandoverModel !== undefined, host.settings.model);
}

export function readClaudeHostSettingsInput(value: Record<string, unknown>, host: ClaudeHostState) {
  if (value.effort !== undefined && value.model === undefined && handoverEffortNeedsModel(host))
    throw new Error(REMOTE_ERROR_CODES.nativeModelUnconfirmed);
  return readClaudeSettingsInput(value, host.settings);
}

export function projectClaudeWritableEffort(
  mutable: boolean,
  models: ClaudeRunnerOptionsSnapshot["models"],
  host: ClaudeHostState,
) {
  if (mutable && handoverEffortNeedsModel(host))
    return { available: false, reason: REMOTE_ERROR_CODES.nativeModelUnconfirmed };
  return { available: mutable && models.some((model) => model.supportedEffortLevels?.length) };
}

export function projectClaudeModelOptions(models: ClaudeRunnerOptionsSnapshot["models"]) {
  return models.map(({ value, displayName, resolvedModel, supportedEffortLevels }) => ({
    id: value,
    name: displayName,
    ...(resolvedModel !== undefined ? { resolvedModel } : {}),
    efforts: supportedEffortLevels ?? [],
  }));
}

export function projectClaudeCatalogDefaults(
  models: ClaudeRunnerOptionsSnapshot["models"],
  settings?: ClaudeRunnerOptionsSnapshot["settings"],
) {
  const model = settings?.model ? claudeModelOption(models, settings.model) : undefined;
  const effort = settings?.effort;
  return {
    model: model?.value ?? null,
    effort: effort && model?.supportedEffortLevels?.includes(effort) ? effort : null,
    permissionMode: null,
  };
}

/** Native initialization can report a default before any resumed turn actually uses a model. */
export function projectClaudeCurrentSettings(
  host: ClaudeHostState,
  observed?: ClaudeRunnerOptionsSnapshot["settings"],
): ClaudeRunnerOptionsSnapshot["settings"] {
  const current = observed ?? { model: null, effort: null, permissionMode: null };
  const nativeModel = displayNativeHandoverModel(host);
  if (nativeModel === undefined) return current;
  const catalog = host.lastConfirmedOptions?.options.models ?? [];
  const sameModel =
    nativeModel &&
    current.model &&
    claudeModelIdentity(catalog, nativeModel) === claudeModelIdentity(catalog, current.model);
  return { ...current, model: nativeModel, effort: sameModel ? current.effort : null };
}

export function rememberClaudeConfirmedOptions(
  store: ClaudeHostStateStore,
  id: string,
  runner:
    | Pick<ClaudeManagedRunnerProcess, "hasWorker" | "observedPermissionMode" | "optionsSnapshot">
    | undefined,
  selection?: ClaudeSettings,
): void {
  if (!runner?.hasWorker) return;
  const native = runner.optionsSnapshot;
  if (!native.settingsAcknowledged) return;
  const host = store.read(id);
  const { settingsAcknowledged: _acknowledged, ...options } = native;
  let permissionMode: ClaudeObservedPermissionMode | null;
  try {
    permissionMode = runner.observedPermissionMode;
  } catch {
    // Permission is a display-only observation; a broken view cannot fail a turn.
    permissionMode = host.lastConfirmedOptions?.permissionMode ?? null;
  }
  const confirmed = { options, selection: selection ?? host.settings, permissionMode };
  // Repeated native frames must not turn a settings read into repeated host state changes.
  if (stableJson(host.lastConfirmedOptions) === stableJson(confirmed)) return;
  store.update(id, (state) => {
    state.lastConfirmedOptions = structuredClone(confirmed);
  });
}

export function projectManagedClaudeSettings(
  host: ClaudeHostState,
  status: unknown,
  runner: Pick<ClaudeManagedRunnerProcess, "hasWorker" | "optionsSnapshot"> | undefined,
) {
  const observed = runner?.optionsSnapshot;
  const options = observed?.settingsAcknowledged ? observed : host.lastConfirmedOptions?.options;
  const confirmed =
    displayNativeHandoverModel(host) !== null &&
    status !== "outcome-unknown" &&
    (!runner?.hasWorker || observed?.settingsAcknowledged) &&
    options !== undefined &&
    stableJson(host.lastConfirmedOptions?.selection) === stableJson(host.settings);
  return {
    current: projectClaudeCurrentSettings(host, options?.settings),
    selected: host.settings,
    applicationStatus: confirmed ? "confirmed" : "pending",
  };
}

export function captureClaudeSettings(
  host: ClaudeHostState,
  status: unknown,
  record: ClaudeRecord | null,
  runner: ClaudeManagedRunnerProcess | undefined,
  blocked: boolean,
) {
  const options = runner?.optionsSnapshot;
  return {
    host,
    record,
    runner,
    blocked,
    hasWorker: runner?.hasWorker === true,
    native: options?.settingsAcknowledged ? options : host.lastConfirmedOptions?.options,
    settings: projectManagedClaudeSettings(host, status, runner),
  };
}

export function projectClaudeSettingsMenu(
  live: Record<string, unknown>,
  snapshot: ReturnType<typeof captureClaudeSettings>,
  models: ClaudeRunnerOptionsSnapshot["models"],
  selected: ClaudeRunnerOptionsSnapshot["settings"],
  defaults: ClaudeRunnerOptionsSnapshot["settings"] | undefined,
  historicalModel: string | undefined,
  writable: { mutable: boolean; auto: boolean; restoreDefaults: boolean },
) {
  return {
    available: true,
    executionMode: "claude-managed",
    revision: live.revision,
    tokenUsage: live.tokenUsage ?? null,
    current: snapshot.settings.current,
    selected,
    ...(historicalModel ? { historicalSettings: { model: historicalModel } } : {}),
    settings: selected,
    defaults: projectClaudeCatalogDefaults(models, defaults),
    applicationStatus: snapshot.settings.applicationStatus,
    models: projectClaudeModelOptions(models),
    permissionModes: [
      ...CLAUDE_CREATION_PERMISSION_MODES.map((id) => ({ id, name: id })),
      { id: "auto", name: "auto", available: writable.auto },
    ],
    writable: {
      model: { available: writable.mutable && models.length > 0 },
      effort: projectClaudeWritableEffort(writable.mutable, models, snapshot.host),
      permissionMode: { available: writable.mutable },
      restoreDefaults: { available: writable.restoreDefaults },
    },
    skills: [],
    plugins: [],
    apps: [],
    contextReferences: { supportedTypes: ["file", "directory", "skill"] },
  };
}

export function projectClaudeCatalogContinuation({
  persisted,
  unconfirmed,
  missingHistory,
  runner,
  ownership,
  starting,
  supported,
  installationMissing,
}: {
  persisted?: Record<string, unknown>;
  unconfirmed: boolean;
  missingHistory: boolean;
  runner?: ClaudeManagedRunnerProcess;
  ownership?: { at: number; reason: string | null };
  starting: boolean;
  supported: boolean;
  installationMissing?: string;
}): Record<string, unknown> | undefined {
  const runnerStatus =
    unconfirmed && !runner?.hasWorker
      ? "outcome-unknown"
      : (runner?.status ?? (persisted && coldClaudeStatus(persisted)));
  if (missingHistory)
    return {
      status: "outcome-unknown",
      executionLocation: null,
      reason: REMOTE_ERROR_CODES.claudeTranscriptMissing,
    };
  const status = runnerStatus === "waiting-approval" ? "awaiting-approval" : runnerStatus;
  // A cached external owner cannot turn an unresolved outcome into a fork choice.
  if (status === "outcome-unknown")
    return {
      status,
      executionLocation: runner?.hasWorker ? "agentkib" : null,
      ownershipReason: null,
      reason: "control-outcome-unconfirmed",
    };
  if (runner?.isRetiring)
    return {
      status: status ?? "idle",
      executionLocation: "agentkib",
      ownershipReason: null,
      reason: "session-retiring",
    };
  const reason = ownership && Date.now() - ownership.at < 5000 ? ownership.reason : null;
  if (runner?.hasWorker || starting)
    return {
      status: starting ? "starting" : (status ?? "idle"),
      executionLocation: "agentkib",
      ownershipReason: reason,
      ...(runner?.backgroundTaskCount ? { backgroundTasks: runner.backgroundTaskCount } : {}),
    };
  if (reason)
    return {
      status: "idle",
      executionLocation: [
        "claude-owner-busy",
        "claude-background-session-running",
        "owner-opened-elsewhere",
      ].includes(reason)
        ? "external"
        : null,
      ownershipReason: reason,
      reason,
    };
  if (!supported)
    return { status: "unsupported", executionLocation: null, reason: "platform-unsupported" };
  if (installationMissing)
    return {
      status: "unsupported",
      executionLocation: null,
      reason: installationMissing,
    };
  return undefined;
}
