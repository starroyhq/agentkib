import {
  REMOTE_ERROR_CODES,
  type ConversationReadState,
  type ProjectAgentWorkerContinuation,
} from "@agentkib/runtime-protocol";
import { z } from "zod";
import { readControlReceipt } from "../control-receipt";
import { readPendingManagedCommands } from "../managed-ledger";
import { preserveWorkerOutcome, workerControl } from "../orchestration-tool-results";
import type { Lane, Lead, LeadRegistry } from "../orchestration-registry";
import type { LaneHost } from "../orchestration-service";
import { isObject, workerHostQueue, workerStatus } from "../orchestration-worker-state";
import { hasUnknownWorkerCommand } from "./worker-unknown-preservation";

import type { WorkerEvidenceEvent } from "./worker-role-delivery";

const requestIdSchema = z.uuid();

const texts: Record<string, string> = {
  en: "Continue",
  zh: "继续",
  "zh-tw": "繼續",
  "zh-hant": "繼續",
  ja: "続けて",
};

type Live = Record<string, unknown>;
type ContinuationProbe = {
  revision: unknown;
  bootId: string;
  result: Promise<ConversationReadState | undefined>;
  events?: Promise<readonly WorkerEvidenceEvent[]>;
};
const probesByHost = new WeakMap<LaneHost, Map<string, ContinuationProbe>>();

function continuationProbe(host: LaneHost, sessionId: string, revision: unknown, bootId: string) {
  let probes = probesByHost.get(host);
  if (!probes) {
    probes = new Map();
    probesByHost.set(host, probes);
  }
  const previous = probes.get(sessionId);
  const probe =
    previous?.revision === revision && previous?.bootId === bootId
      ? previous
      : { revision, bootId, result: host.continuationResult!(sessionId).catch(() => undefined) };
  probes.delete(sessionId);
  probes.set(sessionId, probe);
  if (probes.size > 256) probes.delete(probes.keys().next().value!);
  return probe;
}

export async function workerContinuation(
  registry: LeadRegistry,
  host: LaneHost,
  lead: Lead,
  lane: Lane,
  live: Live | null,
): Promise<ProjectAgentWorkerContinuation | null | undefined> {
  if (!host.continuationResult || (live && live.workerContinuationSupported !== true)) return;
  if (
    lead.paused ||
    !live ||
    workerStatus(live) !== "idle" ||
    live.sendEnabled !== true ||
    typeof live.runtimeBootId !== "string" ||
    !Number.isSafeInteger(live.revision) ||
    live.reconciliation != null ||
    workerHostQueue(live)?.requiresResume ||
    readPendingManagedCommands(registry.dataDir, lane.sessionId).some(
      ({ evidence }) => !evidence || ["send", "steer"].includes(String(evidence.operation)),
    )
  )
    return null;
  const start = lane.latestTaskStart;
  // A Worker without a bound task cannot be resumed.
  if (!start && !registry.hasStartedWorkerTask(lead.sessionId, lane.id)) return null;
  const probe = continuationProbe(host, lane.sessionId, live.revision, live.runtimeBootId);
  const state = await probe.result;
  const result = state?.latestResult;
  if (state?.freshness !== "current") return null;
  const interrupted = result?.turnId && ["cancelled", "failed"].includes(result.outcome);
  let turnId = interrupted ? result.turnId : null;
  if (start && start.turnId !== result?.turnId && start.bootId !== registry.bootId) {
    const completedAt = result?.completedAt ? Date.parse(result.completedAt) : -Infinity;
    if (completedAt < start.startedAt) {
      probe.events ??=
        host.workerEvidenceEvents?.(lane.sessionId, 50).catch(() => []) ?? Promise.resolve([]);
      const events = await probe.events;
      const latestInput = events.filter(({ kind }) => kind === "user-message").at(-1);
      if (latestInput?.turn_id === start.turnId) turnId = start.turnId;
    }
  }
  if (
    !turnId ||
    (start && start.turnId !== turnId) ||
    (typeof live.lastTurnId === "string" && live.lastTurnId !== turnId) ||
    !registry.workerTurnTaskSources(lead.sessionId, lane.id, turnId).length
  )
    return null;
  return { turnId, runtimeBootId: live.runtimeBootId };
}

function continueInput(value: Record<string, unknown>) {
  const locale = typeof value.locale === "string" ? value.locale.toLowerCase() : "";
  const text = Object.hasOwn(texts, locale)
    ? texts[locale]!
    : (texts[locale.split("-")[0]!] ?? texts.en!);
  if (
    typeof value.requestId !== "string" ||
    !requestIdSchema.safeParse(value.requestId).success ||
    typeof value.turnId !== "string" ||
    !value.turnId ||
    value.turnId.length > 256 ||
    typeof value.runtimeBootId !== "string" ||
    !value.runtimeBootId ||
    value.runtimeBootId.length > 256
  )
    throw new Error(REMOTE_ERROR_CODES.invalidInput);
  return {
    text,
    requestId: value.requestId,
    turnId: value.turnId,
    runtimeBootId: value.runtimeBootId,
  };
}

function continueReplay(
  registry: LeadRegistry,
  sessionId: string,
  deviceId: string,
  requestId: string,
) {
  const receipt = readControlReceipt(registry.dataDir, { deviceId, requestId });
  if (!receipt.found) return;
  if (!("sessionId" in receipt) || receipt.sessionId !== sessionId || receipt.operation !== "send")
    throw new Error(REMOTE_ERROR_CODES.invalidInput);
  const ack = "ack" in receipt && isObject(receipt.ack) ? receipt.ack : {};
  const outcome =
    receipt.status === "accepted" || receipt.status === "not-dispatched"
      ? receipt.status
      : "unknown";
  return { ...ack, accepted: outcome === "accepted", requestId, controlOutcome: outcome };
}

export async function dispatchContinuation(
  registry: LeadRegistry,
  host: LaneHost,
  sessionId: string,
  worker: string,
  deviceId: string,
  params: Record<string, unknown>,
  lane: Lane | undefined,
  assignment: () => Lead,
  readLive: () => Promise<Live | null>,
  workspaceMatches: (lane: Lane, live: Live) => boolean,
) {
  const input = continueInput(params);
  const unavailable = {
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: REMOTE_ERROR_CODES.workerStaleOrDisabledControl,
    requestId: input.requestId,
  };
  if (!lane || !host.personSend) return unavailable;
  assignment();
  const replay = () => {
    try {
      return continueReplay(registry, worker, deviceId, input.requestId);
    } catch {
      // An unreadable receipt provides no evidence that the earlier send was refused.
    }
  };
  const known = () => registry.hasWorkerContinuation(sessionId, lane.id, input.requestId);
  const unknown = {
    ...unavailable,
    controlOutcome: "unknown",
    reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
  };
  if (known()) return replay() ?? unknown;
  const live = await readLive();
  if (!live) return unavailable;
  const latest = assignment();
  const target = latest.lanes.find(({ id }) => id === lane.id)!;
  const candidate = await workerContinuation(registry, host, latest, target, live);
  const current = assignment();
  if (known()) return replay() ?? unknown;
  if (
    !candidate ||
    current.paused ||
    current.lanes.find(({ id }) => id === lane.id)?.latestTaskStart?.turnId !==
      target.latestTaskStart?.turnId ||
    candidate.turnId !== input.turnId ||
    candidate.runtimeBootId !== input.runtimeBootId ||
    !workspaceMatches(lane, live)
  )
    return unavailable;
  if (hasUnknownWorkerCommand(registry.dataDir, worker, lane.id)) return unknown;
  const request = {
    operation: "send",
    sessionId: worker,
    deviceId,
    requestId: input.requestId,
    text: input.text,
    expectedRevision: live.revision,
    runtimeBootId: input.runtimeBootId,
    experimentalEnabled: true,
  };
  try {
    if (!registry.claimWorkerContinuation(sessionId, lane.id, input.requestId, input.turnId))
      return known() ? (replay() ?? unknown) : unavailable;
  } catch {
    return { ...unavailable, reason: REMOTE_ERROR_CODES.workerTaskRegistrationFailed };
  }
  const { result } = await workerControl(registry.dataDir, request, () =>
    host.personSend!(request),
  );
  if (result.controlOutcome === "not-dispatched")
    preserveWorkerOutcome(() =>
      registry.discardUnstartedWorkerTask(sessionId, lane.id, input.requestId),
    );
  return result;
}
