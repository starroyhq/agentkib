import {
  isSessionSettingsAction,
  managedAgentOf,
  type ManagedAgent,
  type SessionAction,
} from "@agentkib/web-client";
import { isInteractionOperation, type InteractionIdentity } from "../../interaction-outcomes";
/** Only command identity and timestamps are persisted; never prompts, answers or approval details. */
export type PendingControl = {
  requestId: string;
  agent?: ManagedAgent;
  sessionId?: string;
  workspaceId?: string;
  createdAt?: number;
  expectedRevision?: number;
  runtimeBootId?: string;
  interaction?: InteractionIdentity;
  kind:
    | "send"
    | "stop"
    | "approve"
    | "answer"
    | "create"
    | "adopt"
    | "release"
    | "reconcile"
    | SessionAction;
};

export function pendingSessionAction(
  kind: SessionAction,
  requestId: string,
  sessionId: string,
  live: { runtimeBootId?: string; workspaceId?: string | null },
): PendingControl {
  return {
    kind,
    requestId,
    sessionId,
    ...(kind === "queue-resume" && {
      runtimeBootId: live.runtimeBootId,
      workspaceId: live.workspaceId ?? undefined,
    }),
  };
}
export function hasUnconfirmedSettings(
  pending: readonly PendingControl[],
  id: string,
  awaitsReceiptResponse: (requestId: string) => boolean,
) {
  return pending.some(
    ({ sessionId, kind, requestId }) =>
      sessionId === id && isSessionSettingsAction(kind) && !awaitsReceiptResponse(requestId),
  );
}

// Keep persisted identities exhaustive when native actions are added.
const pendingKinds = {
  send: true,
  stop: true,
  approve: true,
  answer: true,
  create: true,
  adopt: true,
  "adopt-terminal": true,
  "handover-terminal": true,
  release: true,
  reconcile: true,
  resume: true,
  inspect: true,
  steer: true,
  "queue-add": true,
  "queue-update": true,
  "queue-delete": true,
  "queue-steer": true,
  "queue-reorder": true,
  "queue-start": true,
  "queue-pause": true,
  "queue-resume": true,
  rename: true,
  archive: true,
  unarchive: true,
  delete: true,
  fork: true,
  settings: true,
  "open-model-picker": true,
  "goal-set": true,
  "goal-pause": true,
  "goal-resume": true,
  "goal-clear": true,
  compact: true,
  "terminals-clean": true,
  "usage-limit-cancel": true,
  "usage-limit-continue": true,
} satisfies Record<PendingControl["kind"], true>;
const sessionPendingStoragePrefix = "agentkib:codex-pending:v1:";
const pendingLimit = 100;
const abandonedLimit = 100;
export const ABANDONED_PENDING_TTL_MS = 24 * 60 * 60 * 1000;
type StoredPendingControl = PendingControl & { createdAt: number; abandonedAt?: number };
export type PendingInteractionSettlement = {
  scope: string;
  entry: PendingControl;
  outcome: "accepted" | undefined;
};
type PendingListener = (settlement?: PendingInteractionSettlement) => void;
const listeners = new Set<PendingListener>();
export function subscribePending(listener: PendingListener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function changed(settlement?: PendingInteractionSettlement) {
  for (const listener of listeners) listener(settlement);
}
export function pendingScope(origin: string, deviceId: string): string {
  return `${sessionPendingStoragePrefix}${JSON.stringify([origin || window.location.origin, deviceId])}`;
}
function writeStored(scope: string, entries: StoredPendingControl[]): void {
  if (entries.length) sessionStorage.setItem(scope, JSON.stringify(entries));
  else sessionStorage.removeItem(scope);
}

function invalidTimestamp(value: unknown): boolean {
  return (
    value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
  );
}

// Compatibility with pending attempts recorded without a card identity.
function interactionIdentity(kind: string, value: unknown): InteractionIdentity | undefined {
  if (!isInteractionOperation(kind) || !value || typeof value !== "object") return;
  const { requestId, turnId } = value as Partial<InteractionIdentity>;
  if (
    (typeof requestId === "string" ||
      (typeof requestId === "number" && Number.isFinite(requestId))) &&
    typeof turnId === "string" &&
    turnId.length
  )
    return { requestId, turnId };
}

function readStored(scope: string): StoredPendingControl[] {
  const raw = sessionStorage.getItem(scope);
  if (raw === null) return [];
  const entries: unknown = JSON.parse(raw);
  if (
    !Array.isArray(entries) ||
    entries.length > pendingLimit + abandonedLimit ||
    entries.some(
      (value) =>
        !value ||
        typeof value !== "object" ||
        typeof value.requestId !== "string" ||
        !/^[a-f0-9-]{36}$/i.test(value.requestId) ||
        (value.sessionId !== undefined &&
          (typeof value.sessionId !== "string" ||
            !value.sessionId ||
            value.sessionId.length > 256)) ||
        (value.workspaceId !== undefined &&
          (typeof value.workspaceId !== "string" ||
            !value.workspaceId ||
            value.workspaceId.length > 256)) ||
        (value.agent !== undefined &&
          // Every managed Agent a control can name; one missing here would make every later
          // read of the store throw and block all controls in this browser.
          !managedAgentOf(value.agent)) ||
        invalidTimestamp(value.createdAt) ||
        invalidTimestamp(value.abandonedAt) ||
        invalidTimestamp(value.expectedRevision) ||
        (value.runtimeBootId !== undefined &&
          (typeof value.runtimeBootId !== "string" || value.runtimeBootId.length > 256)) ||
        typeof value.kind !== "string" ||
        !Object.hasOwn(pendingKinds, value.kind),
    )
  )
    throw new Error("pending_control_storage_invalid");
  const now = Date.now();
  const retained: StoredPendingControl[] = [];
  let migrated = false;
  for (const {
    requestId,
    sessionId,
    workspaceId,
    kind,
    agent,
    createdAt,
    abandonedAt,
    expectedRevision,
    runtimeBootId,
    interaction,
  } of entries) {
    // A workspace-scoped creation only gets a session ID in its receipt. Other
    // identities without a session cannot fence or recover a specific operation.
    if (!sessionId && !(kind === "create" && workspaceId)) continue;
    if (abandonedAt !== undefined && now - abandonedAt >= ABANDONED_PENDING_TTL_MS) continue;
    migrated ||= createdAt === undefined;
    const card = interactionIdentity(kind, interaction);
    retained.push({
      requestId,
      sessionId,
      workspaceId,
      kind,
      ...(agent ? { agent } : {}),
      createdAt: createdAt ?? now,
      expectedRevision,
      runtimeBootId,
      ...(card ? { interaction: card } : {}),
      ...(abandonedAt !== undefined ? { abandonedAt } : {}),
    });
  }
  if (migrated || retained.length !== entries.length) writeStored(scope, retained);
  return retained;
}

export function readPending(scope: string): PendingControl[] {
  return readStored(scope).filter((entry) => entry.abandonedAt === undefined);
}
export function pendingCreateMatches(
  pending: PendingControl,
  agent: ManagedAgent,
  workspaceId: string,
): boolean {
  // The original Codex-only creator saved a workspace but no Agent.
  return (
    pending.kind === "create" &&
    pending.workspaceId === workspaceId &&
    (pending.agent ?? "codex") === agent
  );
}

export function isSessionInputControl(kind: PendingControl["kind"]): boolean {
  return kind === "send" || kind === "steer" || kind === "queue-add";
}

export function newestPendingInputIds(entries: readonly PendingControl[]): Map<string, string> {
  const newest = new Map<string, string>();
  for (const entry of entries)
    if (entry.sessionId && isSessionInputControl(entry.kind))
      newest.set(entry.sessionId, entry.requestId);
  return newest;
}

export function rememberPending(scope: string, pending: PendingControl): void {
  const entries = readStored(scope);
  const active = entries.filter((entry) => entry.abandonedAt === undefined);
  const {
    requestId,
    sessionId,
    workspaceId,
    kind,
    agent,
    expectedRevision,
    runtimeBootId,
    interaction,
  } = pending;
  if (!sessionId && !(kind === "create" && workspaceId))
    throw new Error("pending_control_storage_invalid");
  // U118: Existing sessions never lock subsequent controls behind an unconfirmed receipt, so a new
  // requestId for the same session/kind may be stored alongside the earlier receipt while keeping
  // identical requestIds (and duplicate workspace creations) rejected.
  if (
    entries.some((entry) => entry.requestId === requestId) ||
    (!sessionId &&
      active.some((entry) => pendingCreateMatches(entry, agent ?? "codex", workspaceId!)))
  )
    throw new Error("control_outcome_unconfirmed");
  if (active.length >= pendingLimit) throw new Error("pending_control_capacity");
  writeStored(scope, [
    ...entries,
    {
      requestId,
      sessionId,
      workspaceId,
      kind,
      ...(agent ? { agent } : {}),
      createdAt: Date.now(),
      expectedRevision,
      runtimeBootId,
      ...(interaction ? { interaction } : {}),
    },
  ]);
  changed();
}

export function forgetPending(
  scope: string,
  requestId: string,
  status?: "accepted" | "not-dispatched",
): void {
  const entries = readStored(scope);
  const entry = entries.find(
    (item) => item.requestId === requestId && item.abandonedAt === undefined,
  );
  if (!entry) return;
  writeStored(
    scope,
    entries.filter((item) => item !== entry),
  );
  // Publish the proof with the storage change, whoever completes the read first.
  changed(
    entry.interaction && status
      ? { scope, entry, outcome: status === "accepted" ? "accepted" : undefined }
      : undefined,
  );
}

export function abandonPending(scope: string, requestId: string): boolean {
  const entries = readStored(scope);
  const index = entries.findIndex(
    (entry) => entry.requestId === requestId && entry.abandonedAt === undefined,
  );
  const entry = entries[index];
  if (!entry) return false;
  entries.splice(index, 1);
  if (entries.filter((entry) => entry.abandonedAt !== undefined).length >= abandonedLimit) {
    const oldest = entries.findIndex((entry) => entry.abandonedAt !== undefined);
    entries.splice(oldest, 1);
  }
  entries.push({ ...entry, abandonedAt: Date.now() });
  writeStored(scope, entries);
  changed();
  return true;
}
