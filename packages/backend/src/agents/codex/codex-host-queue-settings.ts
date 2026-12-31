import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { isCodexAccountModelRejection } from "./codex-account-model-access";
import type { CodexAppServerSession } from "./codex-app-server";
import { managedWritableRootsMatch } from "./codex-native-policy";
import { managedTurnSettings, verifyManagedPolicy } from "./managed-policy";
import type { ManagedRecord } from "./managed-records";
import { normalizeManagedTier } from "./native-control-input";

const CONFIRMATION_MS = 5_000;
type Session = Pick<CodexAppServerSession, "on" | "off" | "request">;

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function matchesMode(current: unknown, expected: unknown): boolean {
  if (!isObject(expected)) return true;
  if (!isObject(current) || current.mode !== expected.mode) return false;
  const observed = current.settings;
  const requested = expected.settings;
  // The CLI replaces null developer instructions with the mode's built-in preset.
  return (
    isObject(observed) &&
    isObject(requested) &&
    observed.model === requested.model &&
    observed.reasoning_effort === (requested.reasoning_effort ?? null)
  );
}

function matches(
  record: ManagedRecord,
  cwd: string,
  expected: Record<string, unknown>,
  current: unknown,
  observedCwd: unknown,
): boolean {
  if (
    !isObject(current) ||
    !managedWritableRootsMatch(cwd, observedCwd, []) ||
    typeof current.model !== "string" ||
    !current.model ||
    (expected.model !== undefined && current.model !== expected.model) ||
    current.effort !== (expected.effort ?? null) ||
    !(current.serviceTier === null || typeof current.serviceTier === "string") ||
    normalizeManagedTier(current.serviceTier) !== normalizeManagedTier(expected.serviceTier) ||
    !matchesMode(current.collaborationMode, expected.collaborationMode)
  )
    return false;
  try {
    verifyManagedPolicy(
      { ...record, cwd, service_tier: null },
      { ...current, cwd: observedCwd, sandbox: current.sandboxPolicy },
    );
    return true;
  } catch {
    return false;
  }
}

/** Only use native settings from the verified resident runner, whose resume already checked cwd. */
export function codexHostQueueSettingsMatch(record: ManagedRecord, cwd: string): boolean {
  const current = record.native_settings;
  const observedCwd = isObject(current) && Object.hasOwn(current, "cwd") ? current.cwd : record.cwd;
  return matches(record, cwd, managedTurnSettings(record, cwd), current, observedCwd);
}

/** Bring thread settings to the same managed policy as a direct send before exposing a queued item. */
export async function ensureCodexHostQueueSettings(
  session: Session,
  threadId: string,
  record: ManagedRecord,
  cwd: string,
  beforeWrite: () => void,
  onModelRejection?: () => void,
): Promise<boolean> {
  const unconfirmed = () => new Error(REMOTE_ERROR_CODES.nativePolicyUnconfirmed);
  if (record.native_id !== threadId) throw unconfirmed();
  if (codexHostQueueSettingsMatch(record, cwd)) return false;

  const selected = managedTurnSettings(record, cwd);
  const settings = {
    cwd,
    approvalPolicy: selected.approvalPolicy,
    approvalsReviewer: selected.approvalsReviewer,
    sandboxPolicy: selected.sandboxPolicy,
    model: selected.model,
    effort: selected.effort,
    serviceTier: normalizeManagedTier(selected.serviceTier),
    collaborationMode: selected.collaborationMode,
  };
  let settle!: (value: boolean) => void;
  const completed = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  let sent = false;
  let acknowledged = false;
  let confirmed = false;
  let failure: unknown;
  const onNotification = (event: unknown) => {
    if (
      !sent ||
      !isObject(event) ||
      event.method !== "thread/settings/updated" ||
      !isObject(event.params) ||
      event.params.threadId !== threadId
    )
      return;
    const current = event.params.threadSettings;
    confirmed = isObject(current) && matches(record, cwd, settings, current, current.cwd);
    if (acknowledged && confirmed) settle(true);
  };
  const stop = () => {
    confirmed = false;
    settle(false);
  };
  session.on("notification", onNotification);
  session.on("close", stop);
  const timer = setTimeout(stop, CONFIRMATION_MS);
  try {
    void session
      .request(
        "thread/settings/update",
        { threadId, ...settings },
        () => {
          beforeWrite();
          sent = true;
        },
        CONFIRMATION_MS,
      )
      .then(
        (response) => {
          if (!isObject(response) || Object.keys(response).length !== 0) return stop();
          acknowledged = true;
          if (confirmed) settle(true);
        },
        (error: unknown) => {
          if (sent && isCodexAccountModelRejection(error)) onModelRejection?.();
          failure = error;
          stop();
        },
      );
    if ((await completed) && confirmed) return true;
    if (!sent && failure !== undefined) throw failure;
    throw unconfirmed();
  } finally {
    clearTimeout(timer);
    session.off("notification", onNotification);
    session.off("close", stop);
  }
}
