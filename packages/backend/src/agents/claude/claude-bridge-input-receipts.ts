import { lstatSync } from "node:fs";
import type { ServerResponse } from "node:http";
import {
  REMOTE_ERROR_CODES,
  type ClaudeBridgeCommand,
  type ClaudeBridgeIdentity,
  type ClaudeBridgeSnapshot,
} from "@agentkib/runtime-protocol";
import { acceptNativeControlReceipt, isPendingNativeReceipt } from "../../control-receipt";
import { readPreferences } from "../../preferences";
import type { SessionReaders } from "../../session-readers";
import {
  annotateManagedInputMessage,
  beginManagedLedgerWrite,
  notifyManagedCommandResolution,
  openManagedLedger,
  readPendingManagedCommands,
  readUnknownManagedCommands,
  withManagedLedgerReader,
} from "../../managed-ledger";
import {
  captureClaudeTranscriptMark,
  claudeInputReadBytesAvailable,
  claudeTerminalInputHash,
  createClaudeInputReadBudget,
  readClaudeInputDelivery,
} from "./claude-input-delivery";
import { sameClaudeTranscript } from "./claude-transcript-proof";
import { precedesTerminalIdleSnapshot } from "./claude-bridge-input-readiness";
import type {
  ClaudeBridge,
  ClaudeBridgeTarget,
  ClaudeTerminalExitSource,
  ClaudeTerminalHandoverSource,
} from "./claude-bridge";
import type { ClaudeManagedReadOwner } from "./claude-managed-read";
import type { Connection } from "./claude-bridge-connection";
import { traceClaudeBridgeDelivery } from "./claude-control-trace";
import { ClaudeUndispatchedError } from "./claude-runner-errors";
import { canWriteClaudeWorkerTask } from "./claude-worker-delegation";
import type { admitControlReceipt } from "../../sessions/control-receipts";
import type { EffectClock, EffectSourceCheck } from "../../managed/effect-permission";
import { createEffectPort, EffectNotEntered } from "../../managed/effect-port";

const commandOffers = new WeakMap<
  PendingBridgeCommand,
  { entered: boolean; source?: EffectSourceCheck }
>();

export type PendingBridgeCommand = {
  command: ClaudeBridgeCommand;
  requestId: string;
  deviceId: string;
  receipt: Pick<ReturnType<typeof admitControlReceipt>, "dispatch" | "finish">;
  readonly delivered: boolean;
  workerTask?: boolean;
  readonly beforeDispatch?: EffectSourceCheck;
  resolve(value: Record<string, unknown>): void;
  timer: ReturnType<typeof setTimeout>;
};

export function pendingClaudeBridgeCommand(
  command: Omit<PendingBridgeCommand, "delivered">,
): PendingBridgeCommand {
  const offer = { entered: false, source: command.beforeDispatch };
  const pending = {
    ...command,
    get delivered() {
      return offer.entered;
    },
  };
  commandOffers.set(pending, offer);
  return pending;
}

export function claudeBridgeTranscriptValidator(
  dataDir: string,
  owner: Pick<ClaudeManagedReadOwner, "validateNativeBridgeTarget">,
  readers: SessionReaders,
): ConstructorParameters<typeof ClaudeBridge>[0]["validate"] {
  return (target, forControl, bindingId, acquiring) => {
    if (readPreferences(dataDir).session_index_enabled === false)
      throw new Error("session-index-disabled");
    const verified = owner.validateNativeBridgeTarget(target, forControl, bindingId, acquiring);
    if (forControl) return verified;
    const { nativeId, registeredWorkspace, workspace } = target;
    const source = readers.claudeControlWorkspace(nativeId, registeredWorkspace);
    return readers.verifiedClaudeBridgeTranscript(nativeId, source, workspace);
  };
}

export function canOfferClaudeBridgeCommand(
  dataDir: string,
  sessionId: string,
  pending: PendingBridgeCommand,
): boolean {
  return (
    !pending.workerTask ||
    canWriteClaudeWorkerTask(
      dataDir,
      sessionId,
      pending.requestId,
      pending.deviceId,
      pending.command.kind === "send",
    )
  );
}

type PollWrite =
  | { commands: "empty"; value: object; handedOff(): void }
  | { commands: "pending"; pending: PendingBridgeCommand; value: object; handedOff(): void };

function writeClaudePoll(
  response: ServerResponse,
  output: PollWrite,
  current: (clock?: EffectClock) => boolean,
): void {
  const pending = output.commands === "pending" ? output.pending : undefined;
  const offer = pending && commandOffers.get(pending);
  if (output.commands !== "empty" && (!offer || offer.entered))
    throw new ClaudeUndispatchedError("not-dispatched");
  const body = JSON.stringify({ ...output.value, commands: pending ? [pending.command] : [] });
  if (response.destroyed || response.writableEnded)
    throw new ClaudeUndispatchedError("not-dispatched");
  response.statusCode = 200;
  response.setHeader("content-type", "application/json");
  response.setHeader("cache-control", "no-store");
  const target = (clock?: EffectClock) => {
    if (response.destroyed || response.writableEnded || offer?.entered)
      throw new ClaudeUndispatchedError("not-dispatched");
    if (!current(clock)) throw new ClaudeUndispatchedError("bridge-lease-expired");
  };
  const port = createEffectPort(
    (body: string) => body,
    (body) => {
      if (offer) offer.entered = true;
      try {
        response.end(body);
      } finally {
        output.handedOff();
      }
    },
  );
  const source = offer?.source;
  const ticket = port.seal(body, source ? [source, target] : [target]);
  try {
    port.enter(ticket);
  } catch (error) {
    throw error instanceof EffectNotEntered ? error.failure : error;
  }
}

export function replyClaudeBridgePoll(
  response: ServerResponse,
  current: (clock?: EffectClock) => boolean,
  reply: (status: number, value: unknown) => void,
) {
  let undoOffer: (() => void) | undefined;
  const send = (value: object) => {
    let entered = false;
    try {
      writeClaudePoll(
        response,
        { commands: "empty", value, handedOff: () => (entered = true) },
        current,
      );
    } catch (error) {
      if (entered || !(error instanceof ClaudeUndispatchedError)) throw error;
      undoOffer?.();
      reply(409, { error: "bridge-lease-expired" });
    }
  };
  return {
    send,
    provisional(undo: () => void) {
      undoOffer = undo;
    },
  };
}

export function offerClaudeBridgeCommand(
  pending: PendingBridgeCommand,
  connection: Pick<Connection, "pending" | "workerStarts">,
  response: ServerResponse,
  offered: object,
  current: (clock?: EffectClock) => boolean,
  refuse: (reason: string) => void,
  withheld: () => Record<string, unknown>,
): boolean {
  try {
    const source = commandOffers.get(pending)?.source;
    pending.receipt.dispatch(source);
    writeClaudePoll(
      response,
      {
        commands: "pending",
        pending,
        value: offered,
        handedOff() {
          traceClaudeBridgeDelivery(pending, "offered");
          connection.workerStarts.remember(pending.command);
        },
      },
      (clock) => connection.pending === pending && !pending.delivered && current(clock),
    );
    return true;
  } catch (error) {
    if (pending.delivered) throw error;
    if (error instanceof ClaudeUndispatchedError) refuse(error.message);
    else if (
      error instanceof Error &&
      error.message === REMOTE_ERROR_CODES.controlOutcomeUnconfirmed
    ) {
      connection.pending = null;
      clearTimeout(pending.timer);
      traceClaudeBridgeDelivery(pending, "unknown");
      pending.resolve(withheld());
    } else throw error;
    return false;
  }
}

type Binding = {
  bindingId: string;
  revoked: boolean;
  target: { sessionId: string; nativeId: string };
};

type BoundInput = { requestId: string; commandId: string };
type ExitedBinding = Binding & { target: ClaudeBridgeTarget; inflight: BoundInput | null };
type TerminalInputEvidence = Record<string, unknown> & {
  bindingId: string;
  commandId: string;
  nativeId: string;
  workspaceId: string;
  operation: string;
  runtimeBootId: string;
};

const ordinaryOperations = new Set([
  "send",
  "steer",
  "queue-add",
  "queue-delete",
  "stop",
  "open-model-picker",
]);

export function isClaudeTerminalInputReceipt(
  evidence: Record<string, unknown> | null | undefined,
): evidence is TerminalInputEvidence {
  return (
    evidence?.executionMode === "claude-follower" &&
    typeof evidence.operation === "string" &&
    ordinaryOperations.has(evidence.operation) &&
    typeof evidence.bindingId === "string" &&
    typeof evidence.commandId === "string" &&
    typeof evidence.nativeId === "string" &&
    typeof evidence.workspaceId === "string" &&
    typeof evidence.runtimeBootId === "string" &&
    evidence.runtimeBootId.length > 0
  );
}

export function hasClaudeTerminalInputReceipts(dataDir: string, id: string): boolean {
  return readPendingManagedCommands(dataDir, id).some(({ evidence }) =>
    isClaudeTerminalInputReceipt(evidence),
  );
}

function terminalInputProof(
  file: string,
  requestId: string,
  evidence: TerminalInputEvidence,
  budget?: ReturnType<typeof createClaudeInputReadBudget>,
) {
  if (evidence.operation !== "send" && evidence.operation !== "steer") return;
  const messageId =
    typeof evidence.nativeMessageId === "string" ? evidence.nativeMessageId : undefined;
  const inputHash =
    typeof evidence.terminalInputHash === "string" ? evidence.terminalInputHash : undefined;
  if (!messageId && !inputHash) return;
  return readClaudeInputDelivery(
    file,
    evidence.nativeId,
    { requestId, kind: evidence.operation, terminal: { messageId, inputHash } },
    { mark: evidence.transcriptMark, budget },
  );
}

function terminalHandoverBlockReason(
  dataDir: string,
  row: ExitedBinding,
  handoverRequestId: string | undefined,
  leaseActive: boolean,
  reports: readonly { offered?: boolean }[],
) {
  if (
    row.inflight ||
    readUnknownManagedCommands(dataDir, row.target.sessionId).some(
      ({ requestId, evidence }) =>
        requestId !== handoverRequestId ||
        evidence?.operation !== "handover-terminal" ||
        evidence.bindingId !== row.bindingId,
    )
  )
    return "control-outcome-unconfirmed";
  if (leaseActive) return "claude-owner-busy";
  return reports.some((report) => report.offered) ? "claude-terminal-report-unconfirmed" : null;
}

export function projectTerminalHandoverSource(
  dataDir: string,
  row: ExitedBinding,
  handoverRequestId: string | undefined,
  leaseActive: boolean,
  reports: ClaudeTerminalHandoverSource["reports"],
  revision: number,
  last: { leaseId: string; instanceId: string } | undefined,
  model: string | null | undefined,
  reportCustody = false,
): ClaudeTerminalHandoverSource {
  return {
    bindingId: row.bindingId,
    ...(leaseActive && { leaseActive: true }),
    ...(last ? { lastLeaseId: last.leaseId, lastInstanceId: last.instanceId } : {}),
    target: row.target,
    reports,
    reason:
      terminalHandoverBlockReason(dataDir, row, handoverRequestId, leaseActive, reports) ??
      (reportCustody ? "claude-terminal-report-unconfirmed" : null),
    revision,
    ...(model ? { model } : {}),
  };
}

export function oldTerminalInflight(
  dataDir: string,
  row: ExitedBinding,
  bootId: string,
  idleRevision: number,
): string | undefined {
  const { inflight } = row;
  if (!inflight) return;
  try {
    return (
      withManagedLedgerReader(dataDir, (db) => {
        const claim = db
          .prepare(
            "SELECT evidence FROM managed_commands WHERE session_id=? AND request_id=? AND phase IN ('dispatched','resolved')",
          )
          .get(row.target.sessionId, inflight.requestId);
        if (typeof claim?.evidence !== "string") return;
        const evidence = JSON.parse(claim.evidence) as Record<string, unknown> | null;
        if (
          evidence?.operation === "send" &&
          evidence.commandId === inflight.commandId &&
          precedesTerminalIdleSnapshot(evidence, row, bootId, idleRevision)
        )
          return inflight.requestId;
      }) ?? undefined
    );
  } catch {
    // An unreadable claim gives no basis for discarding the binding's marker.
  }
}

export function lateTerminalClaim(
  dataDir: string,
  row: ExitedBinding,
  commandId: string,
  pending: ClaudeBridgeCommand | undefined,
) {
  if (pending?.commandId === commandId) return;
  return readUnknownManagedCommands(dataDir, row.target.sessionId).find(
    ({ evidence }) =>
      evidence?.commandId === commandId &&
      evidence.bindingId === row.bindingId &&
      evidence.nativeId === row.target.nativeId &&
      evidence.workspaceId === row.target.workspaceId &&
      evidence.executionMode === "claude-follower" &&
      (!pending || isClaudeTerminalInputReceipt(evidence)),
  );
}

type ExitConnection = {
  snapshot: ClaudeBridgeSnapshot | null;
  gap: boolean;
  pending: unknown;
  leaseId: string;
  revision: number;
};

export function terminalExitCommand(
  source: ClaudeTerminalExitSource,
  row: ExitedBinding | undefined,
  connection: ExitConnection | undefined,
  commandId: string,
): ClaudeBridgeCommand {
  if (
    row?.bindingId !== source.bindingId ||
    !connection?.snapshot ||
    connection.leaseId !== source.leaseId ||
    connection.revision !== source.revision ||
    connection.pending
  )
    throw new Error("stale-Claude-revision");
  return {
    kind: "handover-exit",
    commandId,
    expectedRevision: connection.snapshot.revision,
    ...(source.turnId ? { turnId: source.turnId } : {}),
  };
}

export function readRemoteTerminalExitSource(
  source: ClaudeTerminalHandoverSource | undefined,
  connection: ExitConnection | undefined,
  online: () => boolean,
  validate: (source: ClaudeTerminalHandoverSource) => void,
): ClaudeTerminalExitSource | undefined {
  if (source?.reason !== "claude-owner-busy" || source.reports.some((report) => report.offered))
    return;
  const snapshot = connection?.snapshot;
  if (
    !connection ||
    !snapshot ||
    !online() ||
    connection.gap ||
    connection.pending ||
    snapshot.capabilities.handover !== true ||
    snapshot.compacting ||
    snapshot.modelPickerOpen ||
    snapshot.outbox.length ||
    (!snapshot.currentTurnId && (snapshot.status !== "idle" || snapshot.waiting))
  )
    return;
  try {
    validate(source);
  } catch {
    return;
  }
  return {
    target: source.target,
    bindingId: source.bindingId,
    leaseId: connection.leaseId,
    revision: connection.revision,
    turnId: snapshot.currentTurnId,
  };
}

/** Settle without replay, under the caller's session lease after confirming native writer exit. */
export async function settleExitedClaudeTerminalInputs({
  dataDir,
  row,
  finalize,
  current,
  transcript,
  verifyNoOwner,
  publish,
}: {
  dataDir: string;
  row: ExitedBinding;
  finalize: boolean;
  current: () => boolean;
  transcript: () => string | void;
  verifyNoOwner: (nativeId: string) => Promise<void>;
  publish: (clearInflight: boolean) => void;
}): Promise<boolean> {
  if (!current()) return false;
  const {
    bindingId,
    target: { sessionId, nativeId, workspaceId },
    inflight,
  } = row;
  const pending = readPendingManagedCommands(dataDir, sessionId).flatMap((entry) => {
    const { evidence } = entry;
    return isClaudeTerminalInputReceipt(evidence) &&
      evidence.bindingId === bindingId &&
      evidence.nativeId === nativeId &&
      evidence.workspaceId === workspaceId
      ? [{ ...entry, evidence }]
      : [];
  });
  if (!inflight && !pending.length) return false;
  const writerExited = async () => {
    try {
      await verifyNoOwner(nativeId);
      return current();
    } catch {
      return false;
    }
  };
  if (!(await writerExited())) return false;
  const delivered = new Set<string>();
  let file: string | void = undefined;
  let version: ReturnType<typeof inputVersion> = undefined;
  try {
    file = transcript();
    version = typeof file === "string" ? inputVersion(file) : undefined;
    if (typeof file === "string" && version) {
      const budget = createClaudeInputReadBudget({ timeoutMs: 2_000 });
      for (const { requestId, evidence, phase } of pending) {
        if (!claudeInputReadBytesAvailable(budget)) break;
        if (phase !== "dispatched") continue;
        const proof = await terminalInputProof(file, requestId, evidence, budget);
        if (proof?.status === "delivered") delivered.add(requestId);
      }
    }
  } catch {
    delivered.clear();
  }
  if (!(await writerExited())) return false;
  if (
    delivered.size &&
    (!version || typeof file !== "string" || !matchesInputVersion(file, version, transcript))
  )
    delivered.clear();
  const settled = commitExitedInputs(dataDir, row, pending, delivered, finalize);
  if (!(settled.requests.length || settled.clearInflight)) return false;
  try {
    publish(settled.clearInflight);
  } finally {
    for (const requestId of settled.requests) notifyManagedCommandResolution(dataDir, requestId);
  }
  return true;
}

function inputVersion(file: string) {
  return lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function matchesInputVersion(
  file: string,
  version: NonNullable<ReturnType<typeof inputVersion>>,
  transcript: () => string | void,
) {
  try {
    const current = inputVersion(file);
    return !!current && file === transcript() && sameClaudeTranscript(version, current);
  } catch {
    return false;
  }
}

function commitExitedInputs(
  dataDir: string,
  row: ExitedBinding,
  pending: ReadonlyArray<{
    requestId: string;
    phase: "prepared" | "dispatched";
    evidence: TerminalInputEvidence;
  }>,
  delivered: ReadonlySet<string>,
  finalize: boolean,
) {
  const requests: string[] = [];
  let clearInflight = false;
  const database = openManagedLedger(dataDir);
  if (!database) return { requests, clearInflight };
  const { target, bindingId, inflight } = row;
  try {
    beginManagedLedgerWrite(database);
    const scoped = `session_id=? AND json_valid(evidence) AND json_extract(evidence,'$.executionMode')='claude-follower'
      AND json_extract(evidence,'$.bindingId')=? AND json_extract(evidence,'$.nativeId')=? AND json_extract(evidence,'$.workspaceId')=?`;
    const scope = [target.sessionId, bindingId, target.nativeId, target.workspaceId] as const;
    const update =
      database.prepare(`UPDATE managed_commands SET phase='resolved',result=? WHERE ${scoped}
      AND request_id=? AND phase=? AND result IS NULL AND json_extract(evidence,'$.operation')=?`);
    for (const { requestId, evidence, phase } of pending) {
      const accepted = delivered.has(requestId);
      if (!accepted && phase === "dispatched" && !finalize) continue;
      const outcome = accepted ? "accepted" : phase === "prepared" ? "not-dispatched" : "unknown";
      const result = {
        ...terminalControlResult(target.sessionId, requestId, evidence.runtimeBootId, outcome),
        ...(accepted ? { reconciled: true } : { recovery: "orphaned-claude-command" }),
        ...(outcome === "not-dispatched" && { reason: REMOTE_ERROR_CODES.requestInterrupted }),
      };
      if (
        update.run(JSON.stringify(result), ...scope, requestId, phase, evidence.operation).changes
      )
        requests.push(requestId);
    }
    if (inflight)
      clearInflight = !!database
        .prepare(`SELECT 1 FROM managed_commands WHERE ${scoped}
      AND request_id=? AND phase='resolved' AND result IS NOT NULL AND json_extract(evidence,'$.operation')='send'
      AND json_extract(evidence,'$.commandId')=?`)
        .get(...scope, inflight.requestId, inflight.commandId);
    database.exec("COMMIT");
    return { requests, clearInflight };
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
}

// Keep the existing terminal wire fingerprint order for durable replay.
export function stableTerminalValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableTerminalValue).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableTerminalValue(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export function terminalInputClaim(
  command: ClaudeBridgeCommand,
  transcript: string | void,
  nativeId: string,
) {
  if (command.kind !== "send" && command.kind !== "steer") return {};
  const transcriptMark =
    typeof transcript === "string" ? captureClaudeTranscriptMark(transcript, nativeId) : undefined;
  return {
    terminalInputHash: claudeTerminalInputHash(command.text),
    transcriptMark,
    claimedAt: Date.now(),
  };
}

export function persistTerminalInputIdentity(
  dataDir: string,
  identity: ClaudeBridgeIdentity,
  row: Binding,
  input: {
    commandId: string;
    inputRequestId?: string;
    messageId?: string;
    status: string;
    turnId?: string;
  },
): void {
  if (
    !input.inputRequestId ||
    !input.messageId ||
    !identity.clientFeatures?.includes("input-message-ids") ||
    (input.status !== "accepted" && input.status !== "unknown")
  )
    return;
  annotateManagedInputMessage(dataDir, {
    requestId: input.inputRequestId,
    commandId: input.commandId,
    bindingId: row.bindingId,
    sessionId: row.target.sessionId,
    nativeId: row.target.nativeId,
    messageId: input.messageId,
    turnId: input.turnId,
  });
}

export function projectTerminalBridgeReceipt(value: unknown): unknown {
  if (
    !value ||
    typeof value !== "object" ||
    !("executionMode" in value) ||
    value.executionMode !== "claude-follower"
  )
    return value;
  const receipt = value as Record<string, unknown>;
  return {
    ...receipt,
    completionObserved: (receipt.ack as { completed?: boolean } | undefined)?.completed === true,
  };
}

export function terminalControlResult(
  sessionId: string,
  requestId: string,
  runtimeBootId: string,
  outcome: string,
  completed = false,
  live?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    accepted: outcome === "accepted",
    completed,
    requestId,
    sessionId,
    runtimeBootId,
    controlOutcome: outcome,
    ...(outcome === "unknown" ? { reason: "control-outcome-unconfirmed" } : {}),
    ...(live ? { live } : {}),
  };
}

export async function readTerminalBridgeReceipt<Row extends Binding>(
  value: unknown,
  deviceId: string,
  {
    dataDir,
    binding,
    transcript,
    delivered,
  }: {
    dataDir: string;
    binding: (sessionId: string, requestId: string) => Row | undefined;
    transcript: (row: Row) => string | void;
    delivered: (row: Row, requestId: string) => void;
  },
): Promise<unknown> {
  const original = projectTerminalBridgeReceipt(value);
  if (!isPendingNativeReceipt(value) || value.executionMode !== "claude-follower") return original;
  const { requestId, sessionId } = value;
  const row = binding(sessionId, requestId);
  if (!row || row.revoked) return original;
  try {
    const evidence = readUnknownManagedCommands(dataDir, sessionId).find(
      (item) => item.requestId === requestId,
    )?.evidence;
    if (
      !isClaudeTerminalInputReceipt(evidence) ||
      evidence.bindingId !== row.bindingId ||
      evidence.nativeId !== row.target.nativeId ||
      evidence.workspaceId !== value.workspaceId ||
      evidence.operation !== value.operation ||
      (evidence.operation !== "send" && evidence.operation !== "steer")
    )
      return original;
    const file = transcript(row);
    if (typeof file !== "string") return original;
    const result = await terminalInputProof(file, requestId, evidence);
    if (
      result?.status !== "delivered" ||
      binding(sessionId, requestId) !== row ||
      row.revoked ||
      transcript(row) !== file
    )
      return original;
    const settled = acceptNativeControlReceipt(dataDir, deviceId, value);
    if ("status" in settled && settled.status === "accepted") delivered(row, requestId);
    return projectTerminalBridgeReceipt(settled);
  } catch {
    return original;
  }
}
/** Complete a bridge command that never left the host, without changing the old plugin contract. */
export function refuseUnsentBridgeCommand(
  connection: { pending: PendingBridgeCommand | null; wake?: () => void },
  binding: { inflight: { commandId: string } | null },
  pending: PendingBridgeCommand,
  save: () => void,
  result: () => Record<string, unknown>,
): void {
  connection.pending = null;
  clearTimeout(pending.timer);
  if (binding.inflight?.commandId === pending.command.commandId) binding.inflight = null;
  save();
  const refused = result();
  pending.receipt.finish(refused);
  pending.resolve(refused);
  connection.wake?.();
}
