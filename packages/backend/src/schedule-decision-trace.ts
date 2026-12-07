import { createHmac, randomBytes } from "node:crypto";
import { parseRemoteErrorCode, type RemoteErrorCode } from "@agentkib/runtime-protocol";
import type { SessionLockEvidence, SessionLockFacts } from "./session-lock-evidence";

const agents = ["claude", "codex", "devin", "antigravity", "deepseek-harness"] as const;
const itemKinds = ["queue", "goal", "report", "continue"] as const;
const results = ["accepted", "user-action", "transient", "unknown"] as const;
const factNames = [
  "currentWriter",
  "localExiting",
  "processAlive",
  "devinProcess",
  "processStartedBeforeLock",
] as const satisfies ReadonlyArray<keyof SessionLockFacts>;
const itemKey = randomBytes(32);

export type ScheduleResultTrace = {
  kind: "schedule-result";
  agent: (typeof agents)[number];
  itemKind: (typeof itemKinds)[number];
  itemFingerprint: string;
  requestFingerprint?: string;
  attempt: number;
  stage: SessionLockEvidence["stage"];
  result: (typeof results)[number];
  reason?: RemoteErrorCode;
  paused?: boolean;
  lock?: SessionLockFacts;
  durationMs: number;
};

export const scheduleItemFingerprint = (item: string) =>
  createHmac("sha256", itemKey).update(item).digest("hex").slice(0, 16);

export function isTraceFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{16}$/.test(value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

export function projectSessionLockFacts(value: unknown): SessionLockFacts | undefined {
  const facts = record(value);
  if (facts && factNames.every((key) => typeof facts[key] === "boolean"))
    return Object.fromEntries(factNames.map((key) => [key, facts[key]])) as SessionLockFacts;
}

export function lockDecisionStage(value: unknown): SessionLockEvidence["stage"] | undefined {
  if (value === "eligibility" || value === "pre-send" || value === "native") return value;
}

export function projectSessionLockEvidence(value: unknown): SessionLockEvidence | undefined {
  const input = record(value);
  const stage = lockDecisionStage(input?.stage);
  if (stage === "native") return { stage };
  if (stage) {
    const facts = projectSessionLockFacts(input?.facts);
    if (facts) return { stage, facts };
  }
}

export function projectScheduleResultTrace(
  value: Record<string, unknown>,
): ScheduleResultTrace | undefined {
  const agent = agents.find((agent) => agent === value.agent);
  const itemKind = itemKinds.find((kind) => kind === value.itemKind);
  const result = results.find((result) => result === value.result);
  const stage = lockDecisionStage(value.stage);
  const { itemFingerprint, requestFingerprint, attempt, durationMs, paused } = value;
  if (
    !agent ||
    !itemKind ||
    !result ||
    !stage ||
    !isTraceFingerprint(itemFingerprint) ||
    typeof attempt !== "number" ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  )
    return;
  const reason = parseRemoteErrorCode(value.reason);
  const lock = stage === "native" ? undefined : projectSessionLockFacts(value.lock);
  return {
    kind: "schedule-result",
    agent,
    itemKind,
    itemFingerprint,
    ...(isTraceFingerprint(requestFingerprint) && { requestFingerprint }),
    attempt,
    stage,
    result,
    ...(reason && { reason }),
    ...(typeof paused === "boolean" && { paused }),
    ...(lock && { lock }),
    durationMs,
  };
}
