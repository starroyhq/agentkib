import { isClaudePermissionMode } from "@agentkib/runtime-protocol";
import { openManagedLedger } from "../../managed-ledger";
import type { ClaudeSettings } from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";
import {
  parseClaudeQuitTranscriptProof,
  type ClaudeQuitTranscriptProof,
} from "./claude-quit-transcript";

export const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type QuitIdentity = {
  turnId: string;
  nativeId: string;
  workspaceId: string;
  createdAt: string;
};

export type QuitEvidence = QuitIdentity & {
  settingsKey: string;
  resumeQueue: boolean;
  launch: ClaudeSettings & {
    model: string;
    permissionMode: NonNullable<ClaudeSettings["permissionMode"]>;
  };
} & (
    | { fingerprint: string; transcript?: never }
    | { transcript: ClaudeQuitTranscriptProof; fingerprint?: never }
  );

function quitIdentity(value: Record<string, unknown>): QuitIdentity | undefined {
  const { turnId, nativeId, workspaceId, createdAt } = value;
  if (
    typeof turnId === "string" &&
    uuidPattern.test(turnId) &&
    typeof nativeId === "string" &&
    uuidPattern.test(nativeId) &&
    typeof workspaceId === "string" &&
    typeof createdAt === "string"
  )
    return { turnId, nativeId, workspaceId, createdAt };
}

export function manualClaudeQuitIdentity(value: Record<string, unknown>): QuitIdentity | undefined {
  if (value.manualOnly === true) return quitIdentity(value);
}

export function matchesClaudeQuitIdentity(
  record: ClaudeRecord | null,
  evidence: QuitIdentity,
): record is ClaudeRecord {
  return (
    !!record &&
    !record.released &&
    !record.fresh &&
    record.nativeId === evidence.nativeId &&
    record.workspaceId === evidence.workspaceId &&
    record.createdAt === evidence.createdAt
  );
}

export function quitEvidence(value: Record<string, unknown>): QuitEvidence | undefined {
  const identity = quitIdentity(value);
  if (!identity || value.manualOnly === true) return;
  const { fingerprint, settingsKey, resumeQueue, launch: rawLaunch } = value;
  const transcript = parseClaudeQuitTranscriptProof(value.transcript);
  const history =
    "transcript" in value
      ? transcript && { transcript }
      : typeof fingerprint === "string" && /^[0-9a-f]{64}$/.test(fingerprint)
        ? { fingerprint }
        : undefined;
  const launch =
    rawLaunch && typeof rawLaunch === "object" && !Array.isArray(rawLaunch)
      ? (rawLaunch as Record<string, unknown>)
      : undefined;
  const effort = (["low", "medium", "high", "xhigh", "max"] as const).find(
    (item) => item === launch?.effort,
  );
  if (
    !history ||
    typeof settingsKey !== "string" ||
    typeof resumeQueue !== "boolean" ||
    !launch ||
    typeof launch.model !== "string" ||
    !launch.model ||
    Buffer.byteLength(launch.model) > 256 ||
    !isClaudePermissionMode(launch.permissionMode) ||
    (launch.effort !== undefined && !effort)
  )
    return;
  return {
    ...identity,
    ...history,
    settingsKey,
    resumeQueue,
    launch: {
      model: launch.model,
      permissionMode: launch.permissionMode,
      ...(effort ? { effort } : {}),
    },
  };
}

export function readClaudeQuitTranscriptMark(
  dataDir: string,
  record: ClaudeRecord,
  bootId: string,
  turnId: string,
): unknown {
  const database = openManagedLedger(dataDir);
  if (!database) return;
  try {
    // A successful send's receipt can be resolved while the native turn is still running.
    const row = database
      .prepare(
        "SELECT phase, evidence, result FROM managed_commands WHERE session_id = ? AND request_id = ?",
      )
      .get(record.id, turnId);
    if (typeof row?.evidence !== "string") return;
    if (
      row.phase !== "dispatched" &&
      (row.phase !== "resolved" ||
        typeof row.result !== "string" ||
        JSON.parse(row.result)?.accepted !== true)
    )
      return;
    const evidence = JSON.parse(row.evidence);
    if (
      evidence?.operation === "send" &&
      evidence.executionMode === "claude-managed" &&
      evidence.workspaceId === record.workspaceId &&
      evidence.runtimeBootId === bootId
    )
      return evidence.transcriptMark;
  } catch {
    // The session can still require manual continuation without a provable input mark.
  } finally {
    database.close();
  }
}
