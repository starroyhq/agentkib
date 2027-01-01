import {
  REMOTE_ERROR_CODES,
  isClaudePermissionMode,
  type ClaudePermissionMode,
} from "@agentkib/runtime-protocol";
import type { SessionReaders } from "../../session-readers";
import type {
  ClaudeContinuationOptions,
  StagedTerminalAdoption,
} from "./claude-continuation-options";
import {
  validClaudeDeviceId,
  type ClaudeHostStateStore,
  type ClaudeSettings,
} from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeBridge, ClaudeTerminalHandoverSource } from "./claude-bridge";
import { readClaudeTranscriptObservation } from "./claude-context-usage";
import { object } from "./claude-managed-io";
import { normalizeObservedPermissionMode } from "./claude-runner-options";
import {
  completeClaudeTail,
  readClaudeTerminalMainModel,
  readVerifiedClaudeTail,
  withClaudeModelReadDeadline,
} from "./claude-terminal-turn-evidence";
import { CONTROL_TRANSCRIPT_LIMIT, type ClaudeTranscriptProofs } from "./claude-transcript-proof";

export type LiveHandover = { liveModel?: string };

const permissionRank = { plan: 0, default: 1, acceptEdits: 2, auto: 3 } satisfies Record<
  ClaudePermissionMode,
  number
>;

/** The first delegated send may narrow the session's saved permission. */
export function applyUnboundWorkerPermission(
  settings: ClaudeSettings,
  terminal: ClaudePermissionMode,
): void {
  const saved = settings.permissionMode;
  const ceiling = isClaudePermissionMode(saved) ? saved : "default";
  settings.permissionMode =
    saved === undefined || permissionRank[terminal] < permissionRank[ceiling] ? terminal : ceiling;
}

export function observeClaudeHandover<T>(
  sessions: SessionReaders,
  { target: { nativeId, registeredWorkspace } }: ClaudeTerminalHandoverSource,
  read: (nativeId: string) => T,
): T {
  return sessions.observeClaudeWorkspaceLookup(nativeId, registeredWorkspace, () => read(nativeId));
}

export function readClaudeHandoverPermission(transcript: string, nativeId: string) {
  const { permissionMode } = readClaudeTranscriptObservation(
    transcript,
    nativeId,
    "terminal-usage",
  );
  if (isClaudePermissionMode(permissionMode)) return permissionMode;
  throw new Error("claude-terminal-handover-permission-unconfirmed");
}

async function readClaudeWorkerHandoverPermission(transcript: string, nativeId: string) {
  const permissionMode = await withClaudeModelReadDeadline((checkBudget) =>
    readVerifiedClaudeTail(
      transcript,
      async (log, version) => {
        const rows = completeClaudeTail(log, Number(version.size), {
          maxBytes: Number(CONTROL_TRANSCRIPT_LIMIT),
          maxLineBytes: 512 * 1024,
          checkBudget,
        });
        for await (const bytes of rows) {
          const line = bytes.toString("utf8").trim();
          if (!line) continue;
          const row: unknown = JSON.parse(line);
          if (!object(row)) return undefined;
          if (
            row.type !== "permission-mode" ||
            (row.sessionId ?? row.session_id) !== nativeId ||
            (row.sessionId !== undefined && row.sessionId !== nativeId) ||
            (row.session_id !== undefined && row.session_id !== nativeId) ||
            row.isSidechain === true ||
            row.parent_tool_use_id != null
          )
            continue;
          const mode = normalizeObservedPermissionMode(row.permissionMode);
          return isClaudePermissionMode(mode) ? mode : ("default" as const);
        }
        // Only reaching byte zero proves that the transcript lacks a permission row.
        return version.size <= CONTROL_TRANSCRIPT_LIMIT ? ("default" as const) : undefined;
      },
      checkBudget,
    ),
  );
  if (permissionMode === undefined)
    throw new Error("claude-terminal-handover-permission-unconfirmed");
  return permissionMode;
}

export async function readClaudeHandoverSettings(
  transcript: string,
  nativeId: string,
  active?: LiveHandover,
  worker = false,
) {
  // A resolved transcript model does not prove the terminal's original selector.
  if (worker)
    return { permissionMode: await readClaudeWorkerHandoverPermission(transcript, nativeId) };
  const model = active?.liveModel ?? (await readClaudeTerminalMainModel(transcript, nativeId));
  // A remote terminal exit immediately starts a continuation. A stopped terminal can
  // be adopted without starting Claude or relying on an unconfirmed model.
  if (!model && active) throw new Error("claude-terminal-handover-model-unconfirmed");
  return {
    ...(model ? { model } : {}),
    permissionMode: readClaudeHandoverPermission(transcript, nativeId),
  };
}

export async function proveClaudeHandoverSettings(
  resume: () => ReturnType<ClaudeTranscriptProofs["resume"]>,
  readSettings: () => ReturnType<typeof readClaudeHandoverSettings>,
) {
  const before = resume();
  const settings = await readSettings();
  return {
    settings,
    confirm: () => {
      const after = resume();
      if (after.version !== before.version) throw new Error("claude-session-fingerprint-changed");
      return { fingerprint: after.fingerprint, terminalHandoverTranscript: after.transcript };
    },
  };
}

/** Reports can be appended while the model is read. Use this snapshot for both writes. */
export function currentClaudeHandoverSource(
  source: ClaudeTerminalHandoverSource,
  current: ClaudeTerminalHandoverSource | undefined,
): ClaudeTerminalHandoverSource {
  assertCurrentClaudeHandoverBinding(source, current);
  if (current.reason) throw new Error(current.reason);
  return current;
}

function assertCurrentClaudeHandoverBinding(
  source: ClaudeTerminalHandoverSource,
  current: ClaudeTerminalHandoverSource | undefined,
): asserts current is ClaudeTerminalHandoverSource {
  if (
    !current ||
    current.bindingId !== source.bindingId ||
    current.lastLeaseId !== source.lastLeaseId ||
    current.lastInstanceId !== source.lastInstanceId ||
    current.target.nativeId !== source.target.nativeId ||
    current.target.workspaceId !== source.target.workspaceId ||
    current.target.workspace !== source.target.workspace ||
    current.target.registeredWorkspace !== source.target.registeredWorkspace
  )
    throw new Error("unverified-session-identity");
}

export async function settleClaudeHandoverReports(
  source: ClaudeTerminalHandoverSource,
  read: () => ClaudeTerminalHandoverSource | undefined,
  verifyNoOwner: () => Promise<void>,
  reconcile?: ClaudeBridge["reconcileManagedReports"],
): Promise<ClaudeTerminalHandoverSource> {
  const current = read();
  if (current?.reason !== REMOTE_ERROR_CODES.claudeTerminalReportUnconfirmed || !reconcile)
    return currentClaudeHandoverSource(source, current);
  const verify = async () => {
    await verifyNoOwner();
    assertCurrentClaudeHandoverBinding(source, read());
  };
  await verify();
  await reconcile(source.target.sessionId, verify, true);
  return currentClaudeHandoverSource(source, read());
}

export function claudeHandoverResult(sessionId: string, requestId: string, runtimeBootId: string) {
  return (controlOutcome: "accepted" | "not-dispatched" | "unknown", reason?: string) => ({
    accepted: controlOutcome === "accepted",
    completed: controlOutcome === "accepted",
    controlOutcome,
    sessionId,
    requestId,
    runtimeBootId,
    ...(reason ? { reason } : {}),
  });
}

export function prepareClaudeHandoverCommit(
  record: ClaudeRecord,
  source: ClaudeTerminalHandoverSource,
  reportDeviceId: string | undefined,
  settings: ClaudeSettings,
  host: ClaudeHostStateStore,
  commit: () => void,
  finish: ClaudeBridge["finishTerminalHandover"],
) {
  const id = record.id;
  if (source.reports.length && !validClaudeDeviceId(reportDeviceId))
    throw new Error("claude-terminal-report-owner-unavailable");
  return (continuation?: { id: string; deviceId: string; text: string }) => {
    record.terminalHandover = true;
    if (source.lastLeaseId) record.terminalHandoverLeaseId = source.lastLeaseId;
    record.terminalHandoverInstanceId = source.lastInstanceId;
    record.terminalHandoverAt = new Date().toISOString();
    host.importTerminalHandover(id, settings, source.reports, reportDeviceId, continuation);
    commit();
    finish(source);
  };
}

export async function stageUnboundClaudeWorkerSend(
  record: ClaudeRecord,
  proof: ReturnType<ClaudeTranscriptProofs["resume"]>,
  sessions: SessionReaders,
) {
  return {
    record,
    terminalAdoption: {
      version: proof.version,
      permissionMode: await sessions.observeClaudeNativeLookup(
        record.nativeId,
        record.workspace,
        () => readClaudeWorkerHandoverPermission(proof.transcript, record.nativeId),
      ),
    },
  };
}

/** Prepare the ownership and permission writes, then commit only after send admission. */
export async function prepareClaudeTerminalSend(
  record: Pick<ClaudeRecord, "id" | "nativeId" | "workspace">,
  adoption: StagedTerminalAdoption,
  worker: boolean,
  host: {
    verifyNoOwner: () => Promise<void>;
    resume: () => ReturnType<ClaudeTranscriptProofs["resume"]>;
    source: () => ClaudeTerminalHandoverSource | undefined;
    settingsProof: (
      source: ClaudeTerminalHandoverSource,
      worker: boolean,
    ) => ReturnType<typeof proveClaudeHandoverSettings>;
    installUnbound: (permissionMode: ClaudePermissionMode) => void;
    prepareBound: (
      source: ClaudeTerminalHandoverSource,
      settings: ClaudeSettings,
      bridge: NonNullable<ClaudeContinuationOptions["terminalHandover"]>,
    ) => () => void;
  },
): Promise<() => () => void> {
  if (!("bridge" in adoption)) {
    await host.verifyNoOwner();
    return () => {
      if (host.source()) throw new Error("claude-terminal-handover-unavailable");
      if (host.resume().version !== adoption.version)
        throw new Error("claude-session-fingerprint-changed");
      return () => host.installUnbound(adoption.permissionMode);
    };
  }
  const { bridge, bindingId } = adoption;
  const source = bridge.source(record.id);
  if (
    !source ||
    source.bindingId !== bindingId ||
    source.target.nativeId !== record.nativeId ||
    source.target.workspace !== record.workspace
  )
    throw new Error("claude-terminal-handover-unavailable");
  if (source.reason) throw new Error(source.reason);
  const settingsProof = await host.settingsProof(source, worker);
  await host.verifyNoOwner();
  return () => {
    const current = currentClaudeHandoverSource(source, bridge.source(record.id));
    Object.assign(record, settingsProof.confirm());
    return host.prepareBound(current, settingsProof.settings, bridge);
  };
}
