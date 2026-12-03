import { stableTerminalValue as stable } from "./claude-bridge-input-receipts";
import type {
  ClaudeBridgeEvent,
  ClaudeBridgeIdentity,
  ClaudeBridgeSnapshot,
  ClaudeBridgeTool,
} from "@agentkib/runtime-protocol";
import type { PendingBridgeCommand as Pending } from "./claude-bridge-input-receipts";
import type { ClaudeLeadToolsRegistration } from "./claude-bridge-lead-tools";
import type { ClaudeBridgeWorkerStarts } from "./claude-bridge-worker-starts";
import type {
  QueuedReport,
  ReturnedTerminalReport,
  StoreReturnedTerminalReports,
} from "./claude-bridge-reports";
import type { ClaudeBridgeTarget } from "./claude-bridge-files";
import type { VerifyClaudeTerminalLead } from "./claude-terminal-lead";

export type Connection = {
  identity: ClaudeBridgeIdentity;
  leaseId: string;
  instanceId: string;
  lastSeen: number;
  seq: number;
  revision: number;
  snapshot: ClaudeBridgeSnapshot | null;
  terminalSubagentsObserved: boolean;
  gap: boolean;
  pending: Pending | null;
  wake?: () => void;
  pollActive: boolean;
  completed: Map<string, boolean>;
  workerStarts: ClaudeBridgeWorkerStarts;
  turnTools: Map<string, ClaudeBridgeTool>;
  publishedTools: Map<string, ClaudeBridgeTool>;
  /** The plugin can register a Project Agent's tools (feature `lead-tools`). */
  leadTools?: boolean;
  leadToolsRegistration?: ClaudeLeadToolsRegistration;
  leadOptionalTools?: readonly string[];
  leadReportsPaused?: boolean;
  leadReportsRecovery?: Promise<void>;
  nativeReportOffers?: Map<string, number>;
  returnedReports?: boolean;
  leadOnly?: VerifyClaudeTerminalLead;
};
/** A Project Agent in a terminal (docs/agents/project-agent.md); `orchestration-service.ts`. */
export interface BridgeLead {
  /** Its worker tools, or null when the session directs none. */
  tools(sessionId: string): Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }> | null;
  call(
    sessionId: string,
    name: string,
    input: Record<string, unknown>,
    hostResources?: boolean,
  ): Promise<{ text: string; isError?: boolean }>;
  /** The person wrote to it, in the terminal or from AgentKib. */
  userSpoke(sessionId: string): void;
  /**
   * Its CLI began a turn by itself (background work woke it). Past the Project Agent's automatic
   * turns it names the device to stop that turn as; null lets it run.
   */
  selfTurn?(sessionId: string): { stopAs: string } | null;
  /** Why its delegation is paused, or null; the terminal tells the person. */
  paused?(sessionId: string): string | null;
  reportPauseChanged?(sessionId: string, paused: boolean): void | Promise<void>;
  ownedReportIds?(sessionId: string): ReadonlySet<string>;
  drainReturnedReports?(
    sessionId: string,
    save: StoreReturnedTerminalReports,
    toolsOnly: boolean,
  ): boolean;
  restoreManagedReports?(
    target: ClaudeBridgeTarget,
    reports: readonly ReturnedTerminalReport[],
  ): boolean;
  canAttachBound?(target: ClaudeBridgeTarget): boolean;
  endpointAttached?(sessionId: string): void;
}

export function assertBridgeSnapshot(
  target: ClaudeBridgeTarget,
  connection: Connection,
  snapshot: ClaudeBridgeSnapshot,
): void {
  if (
    snapshot.nativeId !== target.nativeId ||
    snapshot.cwd !== target.workspace ||
    snapshot.instanceId !== connection.instanceId ||
    snapshot.cliVersion !== connection.identity.cliVersion ||
    snapshot.pluginVersion !== connection.identity.pluginVersion ||
    stable(snapshot.nativeCapabilities) !== stable(connection.identity.nativeCapabilities)
  )
    throw new Error("bridge-identity-mismatch");
  if (connection.snapshot && snapshot.revision < connection.snapshot.revision)
    throw new Error("stale-bridge-snapshot");
}

export function observeToolsOnlyEvent(
  connection: Connection,
  event: ClaudeBridgeEvent,
  observeTurn: (origin: string | undefined) => void,
): void {
  if (event.type === "snapshot") connection.snapshot = event.snapshot;
  connection.gap = event.type !== "snapshot";
  if (event.type === "turn-start") observeTurn(event.origin);
}

export async function verifyToolsOnlyLease(
  connection: Connection,
  assertCurrent: () => void,
  upgrade: boolean,
  publish: () => void,
  disconnect: () => void,
): Promise<void> {
  try {
    assertCurrent();
    const promoted = await connection.leadOnly?.(assertCurrent, upgrade);
    assertCurrent();
    if (promoted) {
      connection.leadOnly = undefined;
      publish();
    }
  } catch (error) {
    disconnect();
    throw error;
  }
}

export type ClaudeTerminalHandoverSource = {
  bindingId: string;
  leaseActive?: true;
  lastLeaseId?: string;
  lastInstanceId?: string;
  target: ClaudeBridgeTarget;
  reports: readonly QueuedReport[];
  reason: string | null;
  revision: number;
  model?: string;
};
export type ClaudeTerminalExitSource = {
  target: ClaudeBridgeTarget;
  bindingId: string;
  leaseId: string;
  revision: number;
  turnId: string | null;
};

/** Keep automatic turns subject to delegation accounting while leaving terminal control local. */
export function observeLeadSelfTurn(connection: Connection, id: string, lead?: BridgeLead) {
  if (!connection.leadTools) return null;
  try {
    return lead?.selfTurn?.(id) ?? null;
  } catch {
    return null;
  }
}
