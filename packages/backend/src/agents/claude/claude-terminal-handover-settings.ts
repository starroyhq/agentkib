import { isClaudePermissionMode } from "@agentkib/runtime-protocol";
import type {
  ClaudeContinuationOptions,
  StagedTerminalAdoption,
} from "./claude-continuation-options";
import type { ClaudeSettings } from "./claude-host-state";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeTerminalHandoverSource } from "./claude-bridge";
import { readClaudeTranscriptObservation } from "./claude-context-usage";
import { readClaudeTerminalMainModel } from "./claude-terminal-turn-evidence";
import type { ClaudeTranscriptProofs } from "./claude-transcript-proof";

export type LiveHandover = { liveModel?: string };

export function readClaudeHandoverPermission(
  transcript: string,
  nativeId: string,
  defaultWhenUnknown?: "default",
) {
  const { permissionMode } = readClaudeTranscriptObservation(
    transcript,
    nativeId,
    "terminal-usage",
  );
  if (isClaudePermissionMode(permissionMode)) return permissionMode;
  if (defaultWhenUnknown) return defaultWhenUnknown;
  throw new Error("claude-terminal-handover-permission-unconfirmed");
}

export async function readClaudeHandoverSettings(
  transcript: string,
  nativeId: string,
  active?: LiveHandover,
  worker = false,
) {
  // A resolved transcript model does not prove the terminal's original selector.
  if (worker)
    return { permissionMode: readClaudeHandoverPermission(transcript, nativeId, "default") };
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
  if (current.reason) throw new Error(current.reason);
  return current;
}

export function stageUnboundClaudeWorkerSend(
  record: ClaudeRecord,
  proof: ReturnType<ClaudeTranscriptProofs["resume"]>,
) {
  return {
    record,
    terminalAdoption: {
      version: proof.version,
      permissionMode: readClaudeHandoverPermission(proof.transcript, record.nativeId, "default"),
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
    installUnbound: (settings: ClaudeSettings) => void;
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
      return () => host.installUnbound({ permissionMode: adoption.permissionMode });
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
