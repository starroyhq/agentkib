import { stableTerminalValue as stable } from "./claude-bridge-input-receipts";
import type {
  ClaudeBridgeEvent,
  ClaudeBridgeIdentity,
  ClaudeBridgeSnapshot,
  ClaudeBridgeTool,
} from "@agentkib/runtime-protocol";
import type { PendingBridgeCommand as Pending } from "./claude-bridge-input-receipts";
import type { BridgeLead, ClaudeLeadToolsRegistration } from "./claude-bridge-lead-tools";
import { combineEffectSources, EffectEpoch } from "../../managed/effect-permission";
import type { ClaudeBridgeCommand } from "@agentkib/runtime-protocol";
import { claudeWorkerDispatchCheck, isClaudeWorkerControl } from "./claude-host-control-input";
import { ClaudeUndispatchedError } from "./claude-runner-errors";
import type { ClaudeBridgeWorkerStarts } from "./claude-bridge-worker-starts";
import type { QueuedReport } from "./claude-bridge-reports";
import type { ClaudeBridgeTarget } from "./claude-bridge-files";
import type { VerifyClaudeTerminalLead } from "./claude-terminal-lead";
import type { TerminalUsageObservation } from "../../orchestration/lead-usage-cycles";
import { trackReportRecovery } from "../../report-delivery";

export type Connection = {
  identity: ClaudeBridgeIdentity;
  leaseId: string;
  instanceId: string;
  lastSeen: number;
  lastSeenMonotonic?: number;
  seq: number;
  revision: number;
  snapshot: ClaudeBridgeSnapshot | null;
  steerTurn?: EffectEpoch;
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
  leadToolsSource?: EffectEpoch;
  leadOptionalToolSources?: Map<string, EffectEpoch>;
  leadToolsRegistration?: ClaudeLeadToolsRegistration;
  leadOptionalTools?: readonly string[];
  leadReportsPaused?: boolean;
  leadQuota?: TerminalUsageObservation;
  leadReportsRecovery?: Promise<void>;
  nativeReportOffers?: Map<string, number>;
  returnedReports?: boolean;
  leadOnly?: VerifyClaudeTerminalLead;
};

export function captureClaudeBridgeCommand(
  connection: Connection,
  command: ClaudeBridgeCommand,
  request: Record<string, unknown>,
): Pick<Pending, "beforeDispatch" | "workerTask"> {
  const source = claudeWorkerDispatchCheck(request);
  let beforeDispatch = source;
  if (command.kind === "steer" || (command.kind === "stop" && source)) {
    const active = (connection.steerTurn ??= new EffectEpoch()).capture();
    beforeDispatch = combineEffectSources(source, () => {
      if (!active() || connection.gap || connection.snapshot?.currentTurnId !== command.turnId)
        throw new ClaudeUndispatchedError("stale-turn");
    });
  }
  return { workerTask: isClaudeWorkerControl(request), beforeDispatch };
}
export function observeLeadQuota(
  lead: BridgeLead | undefined,
  sessionId: string,
  connection: Connection,
  paused: boolean | undefined,
  currentLease: TerminalUsageObservation["current"],
): void {
  if (!connection.leadTools || paused === undefined || !lead?.tools(sessionId)) return;
  const previous = connection.leadReportsPaused;
  trackReportRecovery(
    connection,
    recordTerminalLeadQuota(connection, paused, currentLease, (source) =>
      // Compatibility: Embedded Claude adapters can observe pause changes.
      lead.reportUsageObserved
        ? lead.reportUsageObserved(sessionId, source)
        : previous === source.paused
          ? undefined
          : lead.reportPauseChanged?.(sessionId, source.paused),
    ),
  );
}

/** Keep the observation through a refused/failed pause write so the previous cycle stays retired. */
function recordTerminalLeadQuota(
  connection: Connection,
  paused: boolean,
  currentLease: TerminalUsageObservation["current"],
  publish: (source: TerminalUsageObservation) => void | Promise<void>,
): void | Promise<void> {
  if (connection.leadReportsPaused === paused && connection.leadQuota) {
    if (paused) return publish(connection.leadQuota);
    return;
  }
  const recovered = connection.leadReportsPaused === true && !paused;
  const observation: TerminalUsageObservation = {
    paused,
    recovered,
    current: (clock) => connection.leadQuota === observation && currentLease(clock),
  };
  connection.leadQuota = observation;
  // The prior completion must not wake a poll for a different quota cycle.
  connection.leadReportsRecovery = undefined;
  connection.leadReportsPaused = paused;
  return publish(observation);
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
      connection.returnedReports = true;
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
export function observeLeadSelfTurn(
  connection: Connection,
  id: string,
  lead?: BridgeLead,
  assertSource?: () => void,
) {
  if (!connection.leadTools) return null;
  try {
    assertSource?.();
    return lead?.selfTurn?.(id, assertSource) ?? null;
  } catch {
    return null;
  }
}
