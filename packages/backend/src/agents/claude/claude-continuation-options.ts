import type { ClaudePermissionMode } from "@agentkib/runtime-protocol";
import type { ClaudeBridge } from "./claude-bridge";
import type { Commands } from "../../commands";
import type { ClaudeTerminalHandoverCallbacks } from "./claude-lease-recovery";
import type { ClaudeTranscriptObservation } from "./claude-context-usage";

export type ClaudeContinuationOptions = {
  idleTimeoutMs?: number;
  maintenanceIntervalMs?: number;
  /** Ownership checks still need to run after the backend's ordinary commands are stopped. */
  quitCommands?: () => Commands;
  quitContinuationPending?: (sessionId: string) => boolean;
  /** Explicit user pause applies to scheduled work even outside an open conversation. */
  userDelegationPaused?: (sessionId: string) => boolean;
  /** Whether the person lets managed sessions do background work; read when a worker starts. */
  backgroundTasks?: () => boolean;
  /**
   * The `--mcp-config` content of a lead's delegation tools (see `orchestration-service.ts`),
   * or null when the session directs no lanes. Read when a worker starts.
   */
  leadTools?: (sessionId: string) => Promise<Record<string, unknown> | null>;
  /** The person sent a message to this session themselves, not a queued or automatic one. */
  userSent?: (sessionId: string) => void;
  /** The CLI started a turn by itself; false stops it (a Project Agent past its turn limit). */
  selfTurn?: (sessionId: string) => boolean;
  isSessionObserved?: (sessionId: string) => boolean;
  isSessionBridged?: (sessionId: string, ignoreManagedReceipts?: boolean) => boolean;
  reconcileTerminalReports?: ClaudeBridge["reconcileManagedReports"];
  terminalHandover?: ClaudeTerminalHandoverCallbacks;
  retainedTerminalUsage?: (
    sessionId: string,
    source: { nativeId: string; workspace: string; workspaceId: string },
    observation: ClaudeTranscriptObservation,
    readEarlier?: () => ClaudeTranscriptObservation,
  ) => ClaudeTranscriptObservation["usage"] | undefined;
  isCatalogObserved?: () => boolean;
  isProjectAgentMember?: (sessionId: string) => boolean;
};

export type TerminalHandoverBridge = Pick<
  ClaudeBridge,
  | "terminalHandoverSource"
  | "remoteTerminalExitSource"
  | "requestTerminalExit"
  | "confirmRemoteTerminalExit"
  | "finishTerminalHandover"
> &
  Partial<Pick<ClaudeBridge, "reconcileManagedReports">>;
export type StagedTerminalAdoption =
  | { bridge: NonNullable<ClaudeContinuationOptions["terminalHandover"]>; bindingId: string }
  | { version: string; permissionMode: ClaudePermissionMode };
