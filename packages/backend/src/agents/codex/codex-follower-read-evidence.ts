import { setTimeout as delay } from "node:timers/promises";
import { queueReadFactsChanged, type QueueReadWitness } from "../../sessions/queue-read-world";
import { ReadDeliveryError } from "../../sessions/read-delivery-coordination";
import { writeReadDeliveryFacts } from "../../sessions/read-delivery-write";
import type { CodexFollowerBridge } from "./codex-follower-bridge";
import type { CodexFollowerState } from "./codex-follower-state";

type Evidence = {
  dataDir: string;
  sessionId: string;
  projection: string | null;
  epoch: number;
  pending?: Promise<void>;
};

const evidenceByBridge = new WeakMap<CodexFollowerBridge, Evidence>();
const pendingBySession = new Map<string, Promise<void>>();

function sessionKey(dataDir: string, sessionId: string | undefined): string {
  return JSON.stringify([dataDir, sessionId]);
}

export function pendingCodexFollowerCapabilityFacts(
  dataDir: string,
  sessionId: string | undefined,
): Promise<void> | undefined {
  return pendingBySession.get(sessionKey(dataDir, sessionId));
}

/** Order host-observed facts against prepared reads before they are exposed to callers. */
export function publishCodexReadFacts(
  dataDir: string,
  sessionId: string | undefined,
  update: () => void,
): Promise<void> | undefined {
  const key = sessionKey(dataDir, sessionId);
  const previous = pendingBySession.get(key);
  const commit = () => commitReadFacts(dataDir, sessionId, update);
  if (!previous && commit()) return;
  const retry = async () => {
    do {
      await delay(10, undefined, { ref: false });
    } while (!commit());
  };
  const pending = (previous ? previous.then(retry) : retry()).finally(() => {
    if (pendingBySession.get(key) === pending) pendingBySession.delete(key);
  });
  pendingBySession.set(key, pending);
  return pending;
}

export function codexControlPresencePublisher(dataDir: string, hasReads: (id: string) => boolean) {
  return (id: string, update: () => void): Promise<void> | undefined => {
    if (hasReads(id)) return publishCodexReadFacts(dataDir, id, update);
    update();
  };
}

/** Register in the same synchronous call that reads the selected state for capabilities. */
export function observeCodexFollowerCapabilityFacts(
  dataDir: string,
  sessionId: string,
  bridge: CodexFollowerBridge,
  state: CodexFollowerState,
  witness: QueueReadWitness,
): void {
  if (!bridge.connected || bridge.selectedState !== state || state.revision === null) {
    witness.close();
    return;
  }
  const evidence = evidenceByBridge.get(bridge) ?? {
    dataDir,
    sessionId,
    projection: capabilityProjection(bridge),
    epoch: 0,
  };
  if (evidence.pending || evidence.dataDir !== dataDir || evidence.sessionId !== sessionId) {
    witness.close();
    return;
  }
  evidenceByBridge.set(bridge, evidence);
  try {
    witness.observe("queue", () =>
      bridge.connected && bridge.selectedState === state ? evidence.epoch : null,
    );
  } catch {
    witness.close();
  }
}

/** Publish the reduced evidence before emitting a live update or yielding its capabilities. */
export function publishCodexFollowerCapabilityFacts(
  bridge: CodexFollowerBridge,
): Promise<void> | undefined {
  const evidence = evidenceByBridge.get(bridge);
  if (!evidence) return;
  const projection = capabilityProjection(bridge);
  if (evidence.projection === projection) return evidence.pending;
  evidence.projection = projection;
  // A synchronous handoff may already hold the guard in another process.
  // Keep each observed transition retired when the pending publication commits,
  // even if a later notification restores its original projection in the meantime.
  if (evidence.pending) return evidence.pending;
  const pending = publishCodexReadFacts(evidence.dataDir, evidence.sessionId, () => {
    evidence.epoch++;
  })?.finally(() => {
    evidence.pending = undefined;
  });
  evidence.pending = pending;
  return pending;
}

function commitReadFacts(
  dataDir: string,
  sessionId: string | undefined,
  update: () => void,
): boolean {
  const publish = () => {
    update();
    queueReadFactsChanged(dataDir, "queue", sessionId === undefined ? undefined : [sessionId]);
  };
  try {
    writeReadDeliveryFacts(dataDir, publish);
  } catch (error) {
    if (!(error instanceof ReadDeliveryError)) throw error;
    if (error.reason === "busy") return false;
    if (error.reason !== "unavailable") throw error;
    // The authority has lost its instance, so its old tickets cannot be spent.
    // The transport must still deliver its new state to local subscribers.
    publish();
  }
  return true;
}

function capabilityProjection(bridge: CodexFollowerBridge): string | null {
  const state = bridge.selectedState;
  if (!bridge.connected || !state || state.revision === null) return null;
  const { status, activity, turnId, sendEnabled, stopEnabled, approvals, usage } = state.live(true);
  return JSON.stringify([
    bridge.connection.clientId,
    bridge.connection.desktopVersion,
    state.ownerClientId,
    state.conversationId,
    state.settingsWriteScope,
    status,
    activity,
    turnId,
    sendEnabled,
    stopEnabled,
    Array.isArray(approvals) && approvals.some((approval) => approval.supported === true),
    typeof usage === "object" && usage !== null && "available" in usage && usage.available === true,
    bridge.supportsThreadSettings && state.canSetNextTurnModel(),
    bridge.supportsThreadSettings ? state.nativeModelSettings() : null,
    bridge.supportsThreadSettings ? state.nativeServiceTier() : null,
  ]);
}
