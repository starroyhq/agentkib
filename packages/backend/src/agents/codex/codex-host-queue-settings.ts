import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { requestCodexModelWrite } from "./codex-account-model-access";
import type { EffectSourceCheck } from "../../managed/effect-permission";
import { CodexAppServerWriteNotEntered, type CodexAppServerSession } from "./codex-app-server";
import { managedWritableRootsMatch } from "./codex-native-policy";
import { nativeModelSettings } from "./codex-model-settings";
import { managedTurnSettings, verifyManagedPolicy } from "./managed-policy";
import type { ManagedRecord } from "./managed-records";
import { normalizeManagedTier } from "./native-control-input";

const CONFIRMATION_MS = 5_000;
type Session = Pick<CodexAppServerSession, "on" | "off" | "request">;

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function matchesMode(current: unknown, expected: unknown): boolean {
  if (!isObject(expected)) return !isObject(current) || current.mode === "default";
  if (!isObject(current) || current.mode !== expected.mode) return false;
  const observed = current.settings;
  const requested = expected.settings;
  // The CLI replaces null developer instructions with the mode's built-in preset.
  // Compatibility: Some App Server versions report reasoningEffort.
  return (
    isObject(observed) &&
    isObject(requested) &&
    observed.model === requested.model &&
    (Object.hasOwn(observed, "reasoning_effort")
      ? observed.reasoning_effort
      : observed.reasoningEffort) === (requested.reasoning_effort ?? null)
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
    nativeModelSettings(current);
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
export function codexHostQueueSettingsMatch(
  record: ManagedRecord,
  cwd: string,
  current: unknown = record.native_settings,
): boolean {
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
  source: EffectSourceCheck,
  onModelRejection?: (step: string) => void,
  observation?: { current: unknown; confirm: () => void },
): Promise<boolean> {
  const unconfirmed = () => new Error(REMOTE_ERROR_CODES.nativePolicyUnconfirmed);
  if (record.native_id !== threadId) throw unconfirmed();
  if (codexHostQueueSettingsMatch(record, cwd, observation?.current)) return false;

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
  let superseded = false;
  let failure: unknown;
  const complete = (matches: boolean) => {
    if (superseded) return;
    if (!matches) {
      if (confirmed) {
        confirmed = false;
        superseded = true;
      }
      return;
    }
    // A second, identical notification does not renew the first confirmation.
    if (confirmed) return;
    try {
      observation?.confirm();
      confirmed = true;
      if (acknowledged) settle(true);
    } catch {
      superseded = true;
      if (acknowledged) settle(false);
    }
  };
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
    complete(isObject(current) && matches(record, cwd, settings, current, current.cwd));
  };
  const stop = () => {
    confirmed = false;
    settle(false);
  };
  session.on("notification", onNotification);
  session.on("close", stop);
  const timer = setTimeout(stop, CONFIRMATION_MS);
  try {
    void requestCodexModelWrite(
      session,
      "thread/settings/update",
      { threadId, ...settings },
      () => {
        beforeWrite();
        sent = true;
      },
      onModelRejection,
      CONFIRMATION_MS,
      undefined,
      source,
    ).then(
      (response) => {
        if (!isObject(response) || Object.keys(response).length !== 0) return stop();
        acknowledged = true;
        if (superseded) stop();
        else if (confirmed) settle(true);
      },
      (error: unknown) => {
        failure = error;
        stop();
      },
    );
    if ((await completed) && confirmed) return true;
    if (failure instanceof CodexAppServerWriteNotEntered || (!sent && failure !== undefined))
      throw failure;
    throw unconfirmed();
  } finally {
    clearTimeout(timer);
    session.off("notification", onNotification);
    session.off("close", stop);
  }
}
