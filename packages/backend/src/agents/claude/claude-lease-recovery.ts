import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  beginManagedLedgerWrite,
  notifyManagedCommandResolution,
  openManagedLedger,
  readPendingManagedCommands,
  type UnknownManagedCommands,
} from "../../managed-ledger";
import type { ClaudeBridge, ClaudeTerminalHandoverSource } from "./claude-bridge";
import { isClaudeTerminalInputReceipt } from "./claude-bridge-input-receipts";
import type { ClaudeRecord } from "./claude-managed-record";
import { claudeOwnedWriterUnconfirmed } from "./claude-writer-cleanup";
import type { ClaudeSessionOwnerProbe } from "./claude-session-owner";
import { assertNewClaudeForeground } from "./claude-terminal-handback";
import {
  retireWorkerRestartLease,
  type WorkerRestartLease,
} from "../../orchestration-worker-restart-recovery";

type ClaudeLeaseEvidence = Record<string, unknown> & {
  operation: "adopt-terminal" | "handover-terminal" | "release";
};

export type ClaudeTerminalHandoverCallbacks = {
  source: ClaudeBridge["terminalHandoverSource"];
  finish: ClaudeBridge["finishTerminalHandover"];
  reportOwner: (id: string) => string | undefined;
  recoverReports?: ClaudeBridge["reconcileManagedReports"];
  recoverInputs?: ClaudeBridge["reconcileExitedTerminalInputs"];
  hasInflightInput?: ClaudeBridge["hasTerminalInputInflight"];
  inflightInputSessions?: () => Iterable<string>;
};

export function claudeTerminalHandoverCallbacks(
  bridge: () => ClaudeBridge | null | undefined,
  reportOwner: ClaudeTerminalHandoverCallbacks["reportOwner"],
): ClaudeTerminalHandoverCallbacks {
  return {
    source: (id) => bridge()?.terminalHandoverSource(id),
    finish: (source) => bridge()?.finishTerminalHandover(source),
    reportOwner,
    recoverReports: (...args) => bridge()?.reconcileManagedReports(...args),
    recoverInputs: async (id, verify, finalize) =>
      (await bridge()?.reconcileExitedTerminalInputs(id, verify, finalize)) ?? false,
    hasInflightInput: (id) => bridge()?.hasTerminalInputInflight(id) ?? false,
    inflightInputSessions: () => bridge()?.terminalInputReceiptSessions() ?? [],
  };
}

export function isClaudeLeaseReceipt(
  evidence: Record<string, unknown> | null,
): evidence is ClaudeLeaseEvidence {
  return evidence?.operation === "handover-terminal"
    ? evidence.executionMode === "claude-follower"
    : (evidence?.operation === "adopt-terminal" || evidence?.operation === "release") &&
        evidence.executionMode === "claude-managed";
}

export function hasClaudeLeaseReceipts(dataDir: string, id: string): boolean {
  return readPendingManagedCommands(dataDir, id).some(({ evidence }) =>
    isClaudeLeaseReceipt(evidence),
  );
}

export function isClaudeOwnershipRecoveryReceipt(evidence: Record<string, unknown> | null) {
  return isClaudeLeaseReceipt(evidence) || isClaudeTerminalInputReceipt(evidence);
}

export function hasClaudeOwnershipRecoveryReceipts(
  dataDir: string,
  id: string,
  commands: UnknownManagedCommands = readPendingManagedCommands(dataDir, id),
) {
  return commands.some(({ evidence }) => isClaudeOwnershipRecoveryReceipt(evidence));
}

export type ClaudeLeaseTarget = {
  nativeId: string;
  workspaceId: string;
  workspace: string;
  record?: ClaudeRecord | null;
  terminal?: ClaudeTerminalHandoverSource;
};

/** A verified sole interactive owner excludes another managed writer. */
export async function verifyPreviousManagedWriterExited(
  probe: ClaudeSessionOwnerProbe,
  record: Pick<ClaudeRecord, "nativeId" | "workspace">,
  requireIdle = false,
): Promise<void> {
  const share = {};
  const owner = await probe.check(record.nativeId, null, share);
  if (owner.kind === "idle") return;
  if (requireIdle && owner.kind === "background")
    throw new Error(REMOTE_ERROR_CODES.claudeBackgroundSessionRunning);
  if (
    !requireIdle &&
    owner.kind === "interactive" &&
    (await probe.foregroundProcess(record.nativeId, share, null, record.workspace))
  )
    return;
  throw new Error("claude-owner-busy");
}

export async function reconcileClaudeWorkerRestart(
  dataDir: string,
  lease: WorkerRestartLease,
  probe: ClaudeSessionOwnerProbe,
  current: () => ClaudeRecord | null,
): Promise<boolean> {
  const before = current();
  if (!before || before.workspaceId !== lease.workspaceId || claudeOwnedWriterUnconfirmed(before))
    return false;
  await verifyPreviousManagedWriterExited(probe, before);
  const after = current();
  return (
    after !== null &&
    JSON.stringify(before) === JSON.stringify(after) &&
    retireWorkerRestartLease(dataDir, lease)
  );
}

export async function recoverClaudeLeaseReceipts(
  dataDir: string,
  id: string,
  finalize: boolean,
  readers: {
    record: () => ClaudeRecord | null;
    terminal?: ClaudeTerminalHandoverCallbacks;
    validate: (record: ClaudeRecord | null, terminal?: ClaudeTerminalHandoverSource) => void;
    verifyNoOwner: (nativeId: string) => Promise<void>;
    verifyReleasedOwner: (record: ClaudeRecord) => Promise<void>;
  },
) {
  const terminalSettled = await readers.terminal
    ?.recoverInputs?.(id, readers.verifyNoOwner, finalize)
    .catch(() => false);
  if (!hasClaudeLeaseReceipts(dataDir, id)) return terminalSettled ?? false;
  const released = readers.record();
  if (
    released?.released &&
    released.terminalHandover &&
    !claudeOwnedWriterUnconfirmed(released) &&
    readPendingManagedCommands(dataDir, id).some(
      ({ evidence, phase }) =>
        phase === "dispatched" &&
        isClaudeLeaseReceipt(evidence) &&
        evidence.operation === "release",
    )
  ) {
    readers.validate(released);
    await readers.verifyReleasedOwner(released);
    if (
      JSON.stringify(released) === JSON.stringify(readers.record()) &&
      settleClaudeLeaseReceipts(dataDir, id, { ...released, record: released }, true)
    )
      return true;
  }
  const read = (): ClaudeLeaseTarget | undefined => {
    const record = readers.record();
    const terminal = readers.terminal?.source(id);
    if (
      claudeOwnedWriterUnconfirmed(record) ||
      terminal?.leaseActive ||
      terminal?.reason === "claude-owner-busy"
    )
      return;
    const source = record ?? terminal?.target;
    if (!source) return;
    if (
      terminal &&
      (source.nativeId !== terminal.target.nativeId ||
        source.workspaceId !== terminal.target.workspaceId ||
        source.workspace !== terminal.target.workspace)
    )
      return;
    readers.validate(record, terminal);
    return {
      nativeId: source.nativeId,
      workspaceId: source.workspaceId,
      workspace: source.workspace,
      record,
      terminal,
    };
  };
  const before = read();
  if (!before) return terminalSettled ?? false;
  await readers.verifyNoOwner(before.nativeId);
  const after = read();
  const identity = (target: ClaudeLeaseTarget) =>
    JSON.stringify([
      target.nativeId,
      target.workspaceId,
      target.workspace,
      target.record?.createdAt,
      target.record?.released,
      target.record?.terminalHandover,
      target.record?.terminalHandoverAt,
      target.terminal?.bindingId,
      target.terminal?.lastLeaseId,
      target.terminal?.lastInstanceId,
    ]);
  return (
    (!!after &&
      identity(before) === identity(after) &&
      settleClaudeLeaseReceipts(dataDir, id, after)) ||
    terminalSettled === true
  );
}

/** For a committed release, the caller has proved that the previous managed writer is gone. */
function settleClaudeLeaseReceipts(
  dataDir: string,
  id: string,
  target: ClaudeLeaseTarget,
  committedRelease = false,
) {
  const rows = readPendingManagedCommands(dataDir, id).filter(
    ({ evidence, phase }) =>
      isClaudeLeaseReceipt(evidence) &&
      (!committedRelease || (phase === "dispatched" && evidence.operation === "release")) &&
      evidence.workspaceId === target.workspaceId &&
      (evidence.nativeId === undefined || evidence.nativeId === target.nativeId) &&
      (evidence.operation !== "handover-terminal" ||
        (evidence.nativeId === target.nativeId &&
          evidence.bindingId === target.terminal?.bindingId)),
  );
  if (!rows.length) return false;
  const database = openManagedLedger(dataDir);
  if (!database) return false;
  const changed: string[] = [];
  try {
    beginManagedLedgerWrite(database);
    const update = database.prepare(`UPDATE managed_commands SET phase='resolved',result=?
      WHERE session_id=? AND request_id=? AND phase=? AND result IS NULL
        AND json_extract(evidence,'$.operation')=? AND json_extract(evidence,'$.workspaceId')=?`);
    for (const { requestId, phase, evidence } of rows) {
      const operation = String(evidence?.operation);
      const accepted =
        phase === "dispatched" &&
        (operation === "release"
          ? target.record?.released === true
          : target.record?.terminalHandover === true && !target.record.released);
      const result = {
        accepted,
        completed: accepted,
        requestId,
        sessionId: id,
        ...(typeof evidence?.runtimeBootId === "string" && {
          runtimeBootId: evidence.runtimeBootId,
        }),
        controlOutcome: accepted
          ? "accepted"
          : phase === "prepared"
            ? REMOTE_CONTROL_OUTCOMES.notDispatched
            : REMOTE_CONTROL_OUTCOMES.unknown,
        ...(!accepted && {
          reason:
            phase === "prepared"
              ? REMOTE_ERROR_CODES.requestInterrupted
              : REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
        }),
      };
      if (
        update.run(JSON.stringify(result), id, requestId, phase, operation, target.workspaceId)
          .changes
      )
        changed.push(requestId);
    }
    database.exec("COMMIT");
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
  for (const requestId of changed) notifyManagedCommandResolution(dataDir, requestId);
  return changed.length !== 0;
}

export async function verifyCommittedClaudeRelease(
  probe: ClaudeSessionOwnerProbe,
  record: ClaudeRecord,
  claim?: { instanceId: string; assertAuthorized(): void },
) {
  const share = {};
  if (!claim && (await probe.check(record.nativeId, null, share)).kind === "idle") return;
  const foreground = await probe.foregroundProcess(record.nativeId, share, null, record.workspace);
  assertNewClaudeForeground(record, foreground, claim?.instanceId);
  claim?.assertAuthorized();
}
