import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { controlRequestFingerprint } from "../../control-delivery-trace";
import { recordLocalRuntimeTrace } from "../../local-runtime-activity";
import type {
  ClaudeQuitValidationCheck,
  ClaudeQuitValidationStage,
  NoteClaudeQuitValidation,
} from "../../sessions/claude-quit-validation-trace";
import { stableJson } from "../../sessions/control-admission";
import {
  quitWorkBlocked,
  quitWorkReason,
  type NoteQuitWorkReason,
} from "../../sessions/quit-work-result";
import type { ClaudeHostState } from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeManagedRunnerProcess } from "./claude-managed-runner";
import type { QuitEvidence, QuitIdentity } from "./claude-quit-evidence";
import {
  checkClaudeQuitTranscript,
  checkClaudeQuitTranscriptVersion,
} from "./claude-quit-transcript";
import { ClaudeUndispatchedError } from "./claude-runner-errors";

export function claudeQuitValidation(
  stage: ClaudeQuitValidationStage,
  requestId?: string,
): NoteClaudeQuitValidation {
  return (check, outcome = "refused") => {
    try {
      recordLocalRuntimeTrace({
        kind: "claude-quit-validation",
        stage,
        check,
        outcome,
        requestFingerprint: controlRequestFingerprint(requestId),
      });
    } catch {
      // Diagnostics must never change whether the continuation can reach Claude.
    }
  };
}

type Sources = {
  load: () => ClaudeRecord | null;
  stopping: () => boolean;
  bridged: (record: ClaudeRecord) => boolean;
  validate: (record: ClaudeRecord) => void;
  host: () => Pick<ClaudeHostState, "reason" | "settings"> | null;
  verifyOwner: (nativeId: string, pid?: number | null) => Promise<void>;
  runner: () => ClaudeManagedRunnerProcess | undefined;
  ownerLeaseHeld: () => boolean;
  pendingOwnership: () => boolean;
  transcript: (record: ClaudeRecord) => string;
  fingerprint: (record: ClaudeRecord) => string;
};

function identityMismatch(record: ClaudeRecord, evidence: QuitIdentity) {
  if (record.released) return "session-released";
  if (record.fresh) return "session-fresh";
  if (record.nativeId !== evidence.nativeId) return "native-session";
  if (record.workspaceId !== evidence.workspaceId) return "workspace-id";
  if (record.createdAt !== evidence.createdAt) return "session-generation";
}

export function findClaudeQuitRecord(
  sources: Sources,
  evidence: QuitIdentity,
  note: NoteClaudeQuitValidation,
): ClaudeRecord | undefined {
  let record;
  try {
    record = sources.load();
  } catch (error) {
    note("session-record", "unavailable");
    throw error;
  }
  if (sources.stopping()) {
    note("host-shutdown");
    return;
  }
  if (!record) {
    note("session-record");
    return;
  }
  const mismatch = identityMismatch(record, evidence);
  if (mismatch) {
    note(mismatch);
    return;
  }
  try {
    if (sources.bridged(record)) {
      note("terminal-bridge");
      return;
    }
  } catch (error) {
    note("terminal-bridge", "unavailable");
    throw error;
  }
  try {
    sources.validate(record);
  } catch (error) {
    const reason = error instanceof Error ? error.message : undefined;
    if (reason === "session-workspace-mismatch") note("workspace-path");
    else if (reason === "claude-home-changed") note("config-home");
    else note("location", "unavailable");
    throw error;
  }
  return record;
}

export function findMatchingClaudeQuitRecord(
  sources: Sources,
  evidence: QuitEvidence,
  note: NoteClaudeQuitValidation,
) {
  try {
    const host = sources.host();
    if (host?.reason === "usage-limit") {
      note("usage-hold");
      return;
    }
    if (stableJson(host?.settings ?? {}) !== evidence.settingsKey) {
      note("host-settings");
      return;
    }
  } catch (error) {
    note("host-settings", "unavailable");
    throw error;
  }
  return findClaudeQuitRecord(sources, evidence, note);
}

function noteOwnerRefusal(error: unknown, note: NoteClaudeQuitValidation) {
  const reason = quitWorkReason(error);
  if (reason === codes.claudeBackgroundSessionRunning) note("background-owner");
  else note("external-owner", reason === codes.claudeOwnerBusy ? "refused" : "unavailable");
}

export async function verifyClaudeQuitStartupOwner(
  sources: Sources,
  nativeId: string,
  pid: number | null,
  requestId: string,
) {
  try {
    await sources.verifyOwner(nativeId, pid);
  } catch (error) {
    noteOwnerRefusal(error, claudeQuitValidation("startup-owner", requestId));
    throw new ClaudeUndispatchedError("quit-continuation-stale");
  }
}

function quitTranscriptMismatch<T>(
  sources: Sources,
  record: ClaudeRecord,
  evidence: QuitEvidence,
  check: (transcript: string, proof: NonNullable<QuitEvidence["transcript"]>) => T,
  note: NoteClaudeQuitValidation,
): T | "transcript-fingerprint" | undefined {
  try {
    if (evidence.transcript) return check(sources.transcript(record), evidence.transcript);
    if (sources.fingerprint(record) !== evidence.fingerprint) return "transcript-fingerprint";
  } catch (error) {
    note("transcript-read", "unavailable");
    throw error;
  }
}

function noteTranscriptMismatch(
  note: NoteClaudeQuitValidation,
  mismatch: ClaudeQuitValidationCheck,
) {
  note(mismatch, mismatch === "transcript-read" ? "unavailable" : "refused");
}

function hasPendingOwnership(sources: Sources, note: NoteClaudeQuitValidation) {
  try {
    return sources.pendingOwnership();
  } catch (error) {
    note("pending-ownership", "unavailable");
    throw error;
  }
}

export async function canResumeClaudeQuit(
  sources: Sources,
  evidence: QuitEvidence,
  noteReason?: NoteQuitWorkReason,
  requestId?: string,
  stage: "preflight" | "manual-check" = "preflight",
): Promise<boolean> {
  const note = claudeQuitValidation(stage, requestId);
  try {
    const record = findMatchingClaudeQuitRecord(sources, evidence, note);
    if (record) {
      try {
        await sources.verifyOwner(record.nativeId);
      } catch (error) {
        noteOwnerRefusal(error, claudeQuitValidation("preflight-owner", requestId));
        throw error;
      }
      const recheck = claudeQuitValidation("preflight-recheck", requestId);
      const current = findMatchingClaudeQuitRecord(sources, evidence, recheck);
      if (current) {
        if (sources.runner()) recheck("runner-present");
        else if (hasPendingOwnership(sources, recheck)) recheck("pending-ownership");
        else if (current.snapshot.status !== "idle") recheck("turn-status");
        else if (current.snapshot.lastOutcome !== "cancelled") recheck("turn-outcome");
        else if (current.snapshot.turnId !== evidence.turnId) recheck("turn-id");
        else {
          const mismatch = await quitTranscriptMismatch(
            sources,
            current,
            evidence,
            checkClaudeQuitTranscript,
            recheck,
          );
          if (!mismatch) return true;
          noteTranscriptMismatch(recheck, mismatch);
        }
      }
    }
  } catch (error) {
    return quitWorkBlocked(
      false,
      noteReason,
      quitWorkReason(error) ?? codes.quitWorkEvidenceChanged,
    );
  }
  return quitWorkBlocked(false, noteReason, codes.quitWorkEvidenceChanged);
}

export function assertClaudeQuitDispatch(
  sources: Sources,
  runner: ClaudeManagedRunnerProcess,
  evidence: QuitEvidence,
  requestId: string,
) {
  const note = claudeQuitValidation("before-write", requestId);
  try {
    const current = findMatchingClaudeQuitRecord(sources, evidence, note);
    if (current) {
      let options;
      try {
        options = runner.optionsSnapshot;
      } catch (error) {
        note("settings-ack", "unavailable");
        throw error;
      }
      if (sources.runner() !== runner) note("runner-changed");
      else if (!sources.ownerLeaseHeld()) note("owner-lease");
      else if (!options.settingsAcknowledged) note("settings-ack");
      else if (options.settings.model !== evidence.launch.model) note("model");
      else if (options.settings.permissionMode !== evidence.launch.permissionMode)
        note("permission-mode");
      else if ((options.settings.effort ?? undefined) !== evidence.launch.effort) note("effort");
      else {
        const mismatch = quitTranscriptMismatch(
          sources,
          current,
          evidence,
          checkClaudeQuitTranscriptVersion,
          note,
        );
        if (!mismatch) return;
        noteTranscriptMismatch(note, mismatch);
      }
    }
  } catch {
    // The normal send path records that the continuation did not reach the worker.
  }
  throw new ClaudeUndispatchedError("quit-continuation-stale");
}
