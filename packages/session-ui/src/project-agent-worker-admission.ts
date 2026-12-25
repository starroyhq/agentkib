import type { ProjectAgentState } from "@agentkib/web-client";
import type { ProjectAgentNoticeClock } from "./conversation/sessions/project-agent-notice";
import { projectAgentWorkerUnavailableReason } from "./project-agent-reasons";

type WorkerEvidence = Pick<
  ProjectAgentState["workers"][number],
  "status" | "stateReason" | "stopEnabled" | "eligibility" | "recoveryRecheck" | "admissionRetryAt"
>;

type Surface = "desktop-panel" | "paired-panel" | "drawer";
type Activity = "running" | "approval" | "input" | "idle" | "unavailable";
type Stop = "hidden" | "disabled" | "enabled";
type StopProof = "denied" | "missing" | "confirmed" | "without-flag";
type StopAuthority = "denied" | "allowed" | "limited";

export type WorkerAdmissionProjection = ReturnType<typeof projectWorkerAdmission>;

const surfaces = {
  "desktop-panel": { unknown: "unavailable", stopWithoutFlag: "declared", recheck: true },
  "paired-panel": { unknown: "unavailable", stopWithoutFlag: "declared", recheck: false },
  drawer: { unknown: "idle", stopWithoutFlag: "running", recheck: true },
} as const;

const panelEntries = {
  running: { countdown: false, refusal: false },
  approval: { countdown: false, refusal: false },
  input: { countdown: false, refusal: false },
  idle: { countdown: false, refusal: false },
  unavailable: { countdown: true, refusal: true },
} satisfies Record<Activity, { countdown: boolean; refusal: boolean }>;

const stopByProof = {
  denied: { denied: "hidden", allowed: "hidden", limited: "hidden" },
  missing: { denied: "hidden", allowed: "hidden", limited: "hidden" },
  confirmed: { denied: "hidden", allowed: "enabled", limited: "disabled" },
  "without-flag": { denied: "hidden", allowed: "enabled", limited: "disabled" },
} as const satisfies Record<StopProof, Record<StopAuthority, Stop>>;

function displayActivity(
  surface: Surface,
  status: string | undefined,
  refused: boolean,
  externalRunning: boolean,
): Activity {
  if (surface !== "drawer" && refused) return "unavailable";
  switch (status) {
    case "awaiting-approval":
    case "waiting-approval":
      return "approval";
    case "waiting-input":
      return "input";
    case "running":
    case "starting":
      return "running";
  }
  if (surface === "drawer" && externalRunning) return "running";
  if (refused || status === "unavailable") return "unavailable";
  return status === "idle" ? "idle" : surfaces[surface].unknown;
}

export function projectAgentRetryRemaining(
  retryAt: number | undefined,
  clock: ProjectAgentNoticeClock | undefined,
  now: number,
) {
  if (
    !clock ||
    !Number.isSafeInteger(clock.hostTime) ||
    clock.hostTime < 0 ||
    typeof retryAt !== "number" ||
    !Number.isSafeInteger(retryAt) ||
    retryAt < 0
  ) {
    return 0;
  }
  return Math.max(0, retryAt - (clock.hostTime + Math.max(0, now - clock.receivedAt)));
}

export function projectWorkerAdmission({
  surface,
  worker,
  catalogStatus,
  externalRunning = false,
  mayStop,
  controlsDisabled,
  currentRecheck = false,
  clock,
  now = clock?.receivedAt ?? 0,
}: {
  surface: Surface;
  worker?: WorkerEvidence;
  catalogStatus?: string;
  externalRunning?: boolean;
  mayStop: boolean;
  controlsDisabled: boolean;
  /** The local recheck route and its current, authorized assignment snapshot are available. */
  currentRecheck?: boolean;
  clock?: ProjectAgentNoticeClock;
  now?: number;
}) {
  const policy = surfaces[surface];
  const reason = projectAgentWorkerUnavailableReason(worker);
  const activity = displayActivity(
    surface,
    worker?.status ?? catalogStatus,
    reason !== undefined,
    externalRunning,
  );
  const entries = panelEntries[activity];
  const hostAction = worker?.eligibility?.actions?.stop;
  const stopWithoutFlag =
    policy.stopWithoutFlag === "declared"
      ? hostAction !== undefined
      : activity === "running" && hostAction !== false;
  const stopProof =
    worker?.stopEnabled === true
      ? "confirmed"
      : worker?.stopEnabled === false
        ? "denied"
        : stopWithoutFlag
          ? "without-flag"
          : "missing";
  const stopAuthority = !mayStop
    ? "denied"
    : controlsDisabled || (hostAction !== undefined && hostAction !== true)
      ? "limited"
      : "allowed";
  const retryAt = worker?.admissionRetryAt;
  return {
    activity,
    stop: stopByProof[stopProof][stopAuthority],
    recheck: policy.recheck && currentRecheck && worker?.recoveryRecheck === true,
    retryAt:
      entries.countdown && projectAgentRetryRemaining(retryAt, clock, now) > 0
        ? retryAt
        : undefined,
    refusal: entries.refusal ? (reason ? "detailed" : "generic") : "none",
    reason,
  } as const;
}
