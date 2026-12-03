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

const requestIdSchema = z.uuid();

const texts: Record<string, string> = {
  en: "Continue",
  zh: "继续",
  "zh-tw": "繼續",
  "zh-hant": "繼續",
  ja: "続けて",
};

type Live = Record<string, unknown>;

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
  // A Worker without a bound task cannot be resumed. In particular, reading
  // result metadata can start a native observer while the assignment is being read.
  if (!start && !registry.hasStartedWorkerTask(lead.sessionId, lane.id)) return null;
  const state: ConversationReadState | undefined = await host.continuationResult(lane.sessionId);
  const result = state?.latestResult;
  if (state?.freshness !== "current") return null;
  const interrupted = result?.turnId && ["cancelled", "failed"].includes(result.outcome);
  let turnId = interrupted ? result.turnId : null;
  if (start && start.turnId !== result?.turnId && start.bootId !== registry.bootId) {
    const completedAt = result?.completedAt ? Date.parse(result.completedAt) : -Infinity;
    if (completedAt < start.startedAt) {
      const events = await host.events(lane.sessionId, 50);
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
  const previous = registry.workerTurnTaskSources(sessionId, lane.id, input.turnId).at(-1);
  if (!previous) return unavailable;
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
    registry.rememberWorkerTask(
      sessionId,
      lane.id,
      input.requestId,
      undefined,
      "user-continue",
      undefined,
      previous.requestId,
    );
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
