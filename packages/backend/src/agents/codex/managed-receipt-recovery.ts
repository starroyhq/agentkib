import { REMOTE_CONTROL_OUTCOMES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { acquireManagedSessionLease, existingFileLeaseBusy } from "../../managed-session-lock";
import {
  beginManagedLedgerWrite,
  notifyManagedCommandResolution,
  openManagedLedger,
  readManagedRecord,
  readUnknownManagedCommands,
  readUnknownManagedCommandsBySession,
} from "../../managed-ledger";
import { codexPromptEvidence, codexStopRecorded } from "../../native-control-evidence";
import { canonicalize, pathIdentity } from "../../paths";
import type { SessionReaders } from "../../session-readers";
import { codexWriterLockPath } from "./owner-wait";
import {
  retireWorkerRestartLease,
  type WorkerRestartLease,
} from "../../orchestration-worker-restart-recovery";
import { managedRecordSchema } from "./managed-session-catalog";
import type { ManagedRecord } from "./managed-records";
import { queueReadFactsChanged } from "../../sessions/queue-read-world";
import { commitReadDeliveryFacts } from "../../sessions/read-delivery-write";
import { findCodexHistoryDelivery } from "./codex-turn-history-match";

type Context = {
  dataDir: string;
  runtimeBootId: string;
  transcript: (record: ManagedRecord) => string | undefined;
  restart?: WorkerRestartLease;
};

export function verifiedCodexRecoveryTranscript(
  record: ManagedRecord,
  sessions: SessionReaders,
  active: boolean,
  cwd: () => string,
  home: () => string,
): string | undefined {
  const nativeId = record.native_id;
  if (!nativeId || active) return;
  const native = sessions.verifiedCodexControlDirectory(nativeId);
  if (
    native?.id !== nativeId.toLowerCase() ||
    pathIdentity(canonicalize(native.cwd)) !== pathIdentity(cwd())
  )
    return;
  const file = sessions.verifiedCodexReadTranscript(nativeId, record.workspace);
  if (file && !existingFileLeaseBusy(codexWriterLockPath(home(), nativeId, file))) return file;
}

export function unconfirmedCodexFollowerRename(receipt: {
  sessionId: string;
  requestId: string;
  runtimeBootId: string;
}) {
  return {
    ...receipt,
    accepted: false,
    completed: false,
    controlOutcome: REMOTE_CONTROL_OUTCOMES.unknown,
    reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
  };
}

function settleDispatchedCodexReceipts(
  dataDir: string,
  outcomes: readonly (Record<string, unknown> & { sessionId: string; requestId: string })[],
): boolean {
  const database = openManagedLedger(dataDir);
  if (!database) return false;
  const resolved: string[] = [];
  try {
    beginManagedLedgerWrite(database);
    const update = database.prepare(
      "UPDATE managed_commands SET phase='resolved',result=? WHERE session_id=? AND request_id=? AND phase='dispatched' AND result IS NULL",
    );
    for (const outcome of outcomes)
      if (update.run(JSON.stringify(outcome), outcome.sessionId, outcome.requestId).changes > 0)
        resolved.push(outcome.requestId);
    commitReadDeliveryFacts(database, dataDir, () => {
      if (resolved.length) queueReadFactsChanged(dataDir, "ledger");
    });
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
  for (const requestId of resolved) notifyManagedCommandResolution(dataDir, requestId);
  return resolved.length > 0;
}

/** The previous runtime's metadata app-server loses stdin. Its rename is never replayed. */
export function retirePreviousCodexFollowerRenames(
  dataDir: string,
  runtimeBootId: string,
  sessionId?: string,
): boolean {
  try {
    const bySession =
      sessionId === undefined
        ? readUnknownManagedCommandsBySession(dataDir)
        : new Map([[sessionId, readUnknownManagedCommands(dataDir, sessionId)]]);
    if (!bySession) throw new Error("managed receipt ledger unavailable");
    const outcomes = [];
    for (const [id, commands] of bySession) {
      for (const { requestId, evidence } of commands) {
        const previousBoot = evidence?.runtimeBootId;
        if (
          evidence?.operation === "rename" &&
          evidence.executionMode === "codex-follower" &&
          typeof previousBoot === "string" &&
          previousBoot.length > 0 &&
          previousBoot !== runtimeBootId
        )
          outcomes.push(
            unconfirmedCodexFollowerRename({
              sessionId: id,
              requestId,
              runtimeBootId: previousBoot,
            }),
          );
      }
    }
    return outcomes.length > 0 && settleDispatchedCodexReceipts(dataDir, outcomes);
  } catch {
    console.warn("AgentKib could not settle previous follower rename receipts");
    return false;
  }
}

export function retireClosedCodexReceipts(record: ManagedRecord, context: Context): boolean {
  const { dataDir, runtimeBootId, restart } = context;
  // Worker restart recovery only settles its own lease on the native execution writer.
  // Follower renames use a separate metadata process and are settled at Provider startup or read.
  const retiredRename =
    !restart && retirePreviousCodexFollowerRenames(dataDir, runtimeBootId, record.id);
  return retireClosedCodexExecutionReceipts(record, context) || retiredRename;
}

/** Retire previous-runtime execution fences only after verifying the native writer has gone. */
function retireClosedCodexExecutionReceipts(record: ManagedRecord, context: Context): boolean {
  const { dataDir, runtimeBootId, transcript, restart } = context;
  const nativeId = record.native_id;
  if (!nativeId || record.released || record.archived) return false;
  const eligible = () =>
    readUnknownManagedCommands(dataDir, record.id).filter(
      ({ evidence }) =>
        evidence?.executionMode === "codex-managed" &&
        evidence.workspaceId === record.workspace_id &&
        typeof evidence.runtimeBootId === "string" &&
        evidence.runtimeBootId.length > 0 &&
        evidence.runtimeBootId !== runtimeBootId &&
        (evidence.operation === "send" ||
          ((evidence.operation === "steer" || evidence.operation === "stop") &&
            typeof evidence.turnId === "string" &&
            evidence.turnId.length > 0)),
    );
  if (restart) {
    const evidence = JSON.parse(restart.evidence) as Record<string, unknown>;
    if (
      restart.workspaceId !== record.workspace_id ||
      (evidence.nativeId !== undefined && evidence.nativeId !== nativeId)
    )
      return false;
  } else if (eligible().length === 0) return false;
  let release: (() => void) | undefined;
  try {
    release = acquireManagedSessionLease(dataDir, record.id);
    const latest = managedRecordSchema.safeParse(readManagedRecord(dataDir, record.id)).data;
    if (
      !latest ||
      latest.released ||
      latest.archived ||
      latest.native_id !== nativeId ||
      latest.workspace_id !== record.workspace_id ||
      latest.home !== record.home ||
      latest.workspace !== record.workspace ||
      latest.snapshot?.revision !== record.snapshot?.revision
    )
      return false;

    const file = transcript(latest);
    if (!file?.endsWith(".jsonl")) return false;
    if (restart) return retireWorkerRestartLease(dataDir, restart);
    const outcomes = eligible().flatMap(({ requestId, evidence }) => {
      const stop = evidence?.operation === "stop";
      const turnId = typeof evidence?.turnId === "string" ? evidence.turnId : undefined;
      const prompt =
        stop || evidence?.attachmentOnly === true
          ? undefined
          : codexPromptEvidence(
              file,
              nativeId,
              requestId,
              evidence?.operation === "steer" ? turnId : undefined,
            );
      // The retired-writer absence rule cannot settle an explicitly conflicting delivery.
      if (prompt === "conflict") return [];
      const proven = stop ? !!turnId && codexStopRecorded(file, turnId) : prompt === "matched";
      return [
        {
          requestId,
          sessionId: record.id,
          runtimeBootId: evidence?.runtimeBootId,
          accepted: proven,
          completed: proven && stop,
          controlOutcome: proven ? "accepted" : REMOTE_CONTROL_OUTCOMES.unknown,
          ...(proven
            ? { reconciled: true, ...(stop ? { turnId, completionObserved: true } : {}) }
            : { reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed }),
        },
      ];
    });
    if (outcomes.length === 0 || transcript(latest) !== file) return false;

    return settleDispatchedCodexReceipts(dataDir, outcomes);
  } catch {
    // Missing or changing evidence leaves the dispatch fence intact.
    return false;
  } finally {
    release?.();
  }
}

export function managedCommandReconciles(
  requestId: string,
  evidence: Record<string, unknown> | null,
  thread: Record<string, unknown>,
): boolean {
  if (!evidence || evidence.attachmentOnly === true) return false;
  if (["create", "adopt", "resume"].includes(String(evidence.operation)))
    return typeof thread.id === "string";
  const turns = Array.isArray(thread.turns) ? thread.turns.filter(isObject) : [];
  if (["send", "steer", "queue-add", "queue-start"].includes(String(evidence.operation))) {
    const expectedTurn = evidence.operation === "steer" ? evidence.turnId : undefined;
    if (evidence.operation === "steer" && typeof expectedTurn !== "string") return false;
    return (
      findCodexHistoryDelivery(
        turns,
        requestId,
        typeof expectedTurn === "string" ? expectedTurn : undefined,
      ).kind === "matched"
    );
  }
  if (evidence.operation === "stop")
    return turns.some(
      (turn) =>
        turn.id === evidence.turnId &&
        ["completed", "interrupted", "failed"].includes(String(turn.status)),
    );
  return false;
}

export function managedSettingsEvidenceMatches(
  evidence: Record<string, unknown> | null,
  record: ManagedRecord,
): boolean {
  if (
    evidence?.operation !== "settings" ||
    evidence.executionMode === "codex-follower" ||
    !isObject(evidence.settings)
  )
    return false;
  const settings = evidence.settings;
  const same =
    settings.model === (record.model ?? null) &&
    settings.effort === (record.effort ?? null) &&
    settings.serviceTier === (record.service_tier ?? null) &&
    settings.policyId === (record.policy_id ?? "workspace-write-on-request") &&
    (settings.mode === (record.mode ?? null) ||
      (settings.mode === undefined && record.mode == null));
  return same;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
