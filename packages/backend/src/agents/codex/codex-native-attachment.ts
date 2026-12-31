import { CodexAppServerError, codexThreadMissing, codexWriterBusy } from "./codex-app-server";
import { codexControlRefusal } from "./control-reasons";
import type { CodexModelTurnObservation, CodexModelTurns } from "./codex-model-turn-observation";
import {
  acknowledgeDispatchedManagedCommand,
  annotateManagedCommand,
  dispatchManagedCommand,
  managedSessionHasUnknownCommands,
  readManagedRecord,
  readUnknownManagedCommands,
  saveManagedRecord,
} from "../../managed-ledger";
import type { ManagedCodexState } from "./managed-codex-state";
import { codexWriterLockPath } from "./owner-wait";

export function attachmentWriterLock(
  home: string,
  nativeId: string,
  lookup: () => { transcript: string },
) {
  let transcript: string | undefined;
  try {
    transcript = lookup().transcript;
  } catch {
    // An unpublished native thread can only prove the unaliased key.
  }
  return codexWriterLockPath(home, nativeId, transcript);
}

export function checkpointUnwrittenCodexThread(
  dataDir: string,
  id: string,
  { written, state }: { written?: boolean; state: ManagedCodexState },
) {
  if (written !== false || state.turnsStarted !== 0 || !state.nativeId) return;
  const record = readManagedRecord(dataDir, id);
  if (
    record?.adopted !== false ||
    record.archived === true ||
    record.source_session_id ||
    record.workspace_id !== state.record.workspace_id ||
    record.home !== state.record.home ||
    record.native_id !== state.nativeId ||
    !isObject(record.snapshot) ||
    record.snapshot.revision !== state.revision ||
    managedSessionHasUnknownCommands(dataDir, id)
  )
    return;
  // thread/start allocates an ID. The first turn writes the native record.
  record.snapshot = { ...record.snapshot, unwrittenNativeThread: true };
  saveManagedRecord(dataDir, record);
}

/** Only the exact native thread identified by the request can confirm a resume. */
export function codexAttachedThread(response: unknown, expected: string | null | undefined) {
  if (!isObject(response) || !isObject(response.thread))
    throw new Error("native-session-unconfirmed");
  const thread = response.thread;
  const id = thread.id;
  if (typeof id !== "string" || !id || (expected && expected !== id))
    throw new Error("native-session-unconfirmed");
  return { response, thread, id };
}

export function attachedCodexTurnPage(
  response: Record<string, unknown>,
  thread: Record<string, unknown>,
  opening = false,
) {
  const page = isObject(response.initialTurnsPage) ? response.initialTurnsPage : undefined;
  return {
    status: thread.status,
    turns: page ? page.data : (thread.turns ?? (opening ? [] : undefined)),
    complete: page
      ? page.nextCursor === null
      : (opening || Array.isArray(thread.turns)) && thread.nextCursor == null,
  };
}

export function captureCodexHistory(
  runner:
    | {
        state: { revision: number };
        modelTurns: {
          captureHistory(): (page: ReturnType<typeof attachedCodexTurnPage>) => unknown;
        };
      }
    | undefined,
) {
  return [runner?.state.revision, runner?.modelTurns.captureHistory()] as const;
}

export function assertLocalCodexEnvironments(environments: unknown) {
  if (
    Array.isArray(environments) &&
    environments.some(
      (environment: unknown) =>
        (isObject(environment) ? (environment.id ?? environment.environmentId) : null) !== "local",
    )
  )
    throw new Error("remote-environment-not-supported");
}

export function codexOpeningReply(
  turns: CodexModelTurns,
  observation: CodexModelTurnObservation | undefined,
) {
  return (value: unknown) => {
    if (isObject(value) && isObject(value.turn) && value.turn.status === "inProgress")
      turns.observeReply(observation, value);
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An implicit native write belongs to the same request as its following control. */
export class CodexNativeAttachment {
  #phase: "unwritten" | "awaiting-confirmation" | "refused" | "confirmed" = "unwritten";

  constructor(
    private readonly dataDir: string,
    private readonly requestId: string,
  ) {}

  get unconfirmed() {
    return this.#phase === "awaiting-confirmation";
  }

  get refused() {
    return this.#phase === "refused";
  }

  pendingReceipt(request: { sessionId: string; requestId: string }, bootId: string) {
    return codexControlRefusal(request, bootId, "control-outcome-unconfirmed", "unknown");
  }

  dispatched(evidence: Record<string, unknown>) {
    annotateManagedCommand(this.dataDir, this.requestId, { ...evidence, attachmentOnly: true });
    dispatchManagedCommand(this.dataDir, this.requestId);
    this.#phase = "awaiting-confirmation";
  }

  rejected(error: unknown, accountRestricted: boolean) {
    if (
      this.unconfirmed &&
      error instanceof CodexAppServerError &&
      (accountRestricted ||
        codexWriterBusy(error) ||
        codexThreadMissing(error) ||
        error.code === -32601 ||
        error.code === -32602)
    )
      this.#phase = "refused";
  }

  confirmed() {
    this.#phase = "confirmed";
  }

  businessDispatch(evidence: Record<string, unknown>) {
    if (this.#phase !== "unwritten")
      acknowledgeDispatchedManagedCommand(this.dataDir, this.requestId, evidence);
    else dispatchManagedCommand(this.dataDir, this.requestId);
  }

  unresolved(sessionId: string, ignoreOwn: boolean, onlyOwn = false) {
    return readUnknownManagedCommands(this.dataDir, sessionId).some(({ requestId, evidence }) =>
      requestId === this.requestId
        ? !ignoreOwn &&
          (evidence?.attachmentOnly !== true || (this.#phase !== "confirmed" && !this.refused))
        : !onlyOwn,
    );
  }
}
