import {
  CodexAppServerError,
  codexThreadMissing,
  codexWriterBusy,
  type CodexAppServerReader,
  type CodexAppServerSession,
} from "./codex-app-server";
import { CodexControlError, codexControlRefusal } from "./control-reasons";
import type { CodexModelTurnObservation, CodexModelTurns } from "./codex-model-turn-observation";
import {
  acknowledgeDispatchedManagedCommand,
  claimManagedCommand,
  dispatchManagedCommand,
  managedSessionHasUnknownCommands,
  readManagedRecord,
  readUnknownManagedCommands,
  saveManagedRecord,
} from "../../managed-ledger";
import type { EffectSourceCheck } from "../../managed/effect-permission";
import { stageEffectPermission } from "../../managed/managed-write-epoch";
import { LeadCallerAbandonedError } from "../../orchestration/lead-caller-abandoned";
import { updateCommandEvidencePreservingQueue } from "../../sessions/queue-private-evidence";
import type { ManagedCodexState } from "./managed-codex-state";
import { codexWriterLockPath } from "./owner-wait";
import type { CodexOccupancyPage } from "./codex-turn-occupancy";
import { canonicalize } from "../../paths";
import { within } from "../../files";
import { codexCommandEvidence } from "./native-control-input";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";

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
): CodexOccupancyPage {
  const page = isObject(response.initialTurnsPage) ? response.initialTurnsPage : undefined;
  return {
    status: thread.status,
    turns: page ? page.data : (thread.turns ?? (opening ? [] : undefined)),
    complete: page
      ? page.nextCursor === null
      : (opening || Array.isArray(thread.turns)) &&
        thread.nextCursor == null &&
        response.nextCursor == null &&
        response.turnsBackwardsCursor == null,
    resident: true,
  };
}

export function captureCodexHistory(
  runner:
    | {
        state: { revision: number };
        modelTurns: {
          captureHistory(): (page: CodexOccupancyPage) => unknown;
        };
      }
    | undefined,
) {
  return [runner?.state.revision, runner?.modelTurns.captureHistory()] as const;
}

type HistoryRunner = {
  leaseReleased?: boolean;
  retiring?: boolean;
  session: { connected: boolean };
  state: { nativeId: string | null };
};

export function assertCodexHistoryRunner<T extends HistoryRunner>(
  runner: T,
  current: T | undefined,
  nativeId: string,
) {
  if (
    current !== runner ||
    runner.retiring ||
    runner.leaseReleased ||
    !runner.session.connected ||
    runner.state.nativeId !== nativeId
  )
    throw new Error("session-unavailable");
}

export function requireCodexHistoryReader(executable: string | undefined | null) {
  if (!executable) throw new Error("codex-cli-unavailable");
  return executable;
}

export async function readCodexHistoryPage(
  source:
    | CodexAppServerSession
    | { reader: CodexAppServerReader; executable: string | null; cwd: string; home: string },
  nativeId: string,
  workspace: string,
  reconcile = false,
) {
  const params = { threadId: nativeId, includeTurns: true };
  const response =
    "reader" in source
      ? await source.reader.request(
          requireCodexHistoryReader(source.executable),
          source.cwd,
          source.home,
          "thread/read",
          params,
        )
      : await source.request("thread/read", params);
  const thread = isObject(response) ? response.thread : null;
  if (!isObject(response) || !isObject(thread) || thread.id !== nativeId)
    throw new Error("thread-identity-mismatch");
  if (typeof thread.cwd !== "string" && reconcile) throw new Error("codex-context-unavailable");
  if (typeof thread.cwd !== "string" || !within(canonicalize(thread.cwd), workspace))
    throw new Error("codex-context-outside-workspace");
  return { response, thread };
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

  get hasWritePrefix() {
    return this.unconfirmed || this.#phase === "confirmed";
  }

  pendingReceipt(request: { sessionId: string; requestId: string }, bootId: string) {
    return codexControlRefusal(request, bootId, "control-outcome-unconfirmed", "unknown");
  }

  claimResume(
    request: Parameters<typeof codexCommandEvidence>[0],
    fingerprint: string,
    workspaceId: string,
  ) {
    const evidence = codexCommandEvidence(request, workspaceId);
    const prior = claimManagedCommand(
      this.dataDir,
      this.requestId,
      request.sessionId,
      fingerprint,
      request.deviceId ?? null,
      evidence,
    );
    if (prior) throw new CodexControlError(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
    this.dispatched(evidence);
  }

  /* write-port: codex-attachment-evidence */
  dispatched(evidence: Record<string, unknown>, source?: EffectSourceCheck) {
    dispatchManagedCommand(this.dataDir, this.requestId, source, (database) => {
      if (source) stageEffectPermission(database, source);
      const changed = updateCommandEvidencePreservingQueue(
        database,
        this.requestId,
        { ...evidence, attachmentOnly: true },
        "prepared",
      );
      if (changed !== 1) throw new Error("control-ledger-not-prepared");
    });
    this.#phase = "awaiting-confirmation";
  }

  rejected(error: unknown, accountRestricted: boolean) {
    if (
      this.unconfirmed &&
      (error instanceof LeadCallerAbandonedError ||
        (error instanceof CodexAppServerError &&
          (accountRestricted ||
            codexWriterBusy(error) ||
            codexThreadMissing(error) ||
            error.code === -32601 ||
            error.code === -32602)))
    )
      this.#phase = "refused";
  }

  confirmed() {
    this.#phase = "confirmed";
  }

  businessDispatch(evidence: Record<string, unknown>, source?: EffectSourceCheck) {
    if (this.#phase !== "unwritten")
      acknowledgeDispatchedManagedCommand(this.dataDir, this.requestId, evidence, source);
    else dispatchManagedCommand(this.dataDir, this.requestId, source);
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
