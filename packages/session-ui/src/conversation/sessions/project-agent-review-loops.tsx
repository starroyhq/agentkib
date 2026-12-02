import type { ProjectAgentReviewSummary, ProjectAgentState } from "@agentkib/web-client";
import type { ProjectAgentCopy } from "../../project-agent-copy";
import { useSessionPlatform, type SessionPlatform } from "../../session-platform";
import { OperationRow } from "./operation-layout";

type Participant = { name: string; sessionId?: string; active: boolean };
type Review = ProjectAgentReviewSummary & { participants: [Participant, Participant] };
type WorkerBadge = "reviewing" | "fixing" | "participating";

export function projectReviewLoops({ reviews, workers }: ProjectAgentState) {
  const workerByName = new Map<string, string | undefined>();
  for (const { name, sessionId } of workers)
    workerByName.set(name, workerByName.has(name) ? undefined : sessionId);

  const workerBadges = new Map<string, WorkerBadge>();
  const loops = [...(reviews ?? [])]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map((review): Review => {
      const { author, reviewer, authorSessionId, reviewerSessionId, status, waitingFor } = review;
      const waiting = status === "waiting-limit" && author !== reviewer;
      const participants: Review["participants"] = [
        {
          name: author,
          sessionId: authorSessionId ?? workerByName.get(author),
          active: status === "fixing" || (waiting && waitingFor === author),
        },
        {
          name: reviewer,
          sessionId: reviewerSessionId ?? workerByName.get(reviewer),
          active: status === "reviewing" || (waiting && waitingFor === reviewer),
        },
      ];
      for (const { sessionId, active } of participants) {
        if (!sessionId) continue;
        if (active && (status === "reviewing" || status === "fixing")) {
          workerBadges.set(sessionId, status);
        } else if (!workerBadges.has(sessionId)) {
          workerBadges.set(sessionId, "participating");
        }
      }
      return { ...review, participants };
    });

  return { loops, workerBadges };
}

const progressTone = {
  desktop: {
    badge: "border-primary/25 bg-primary/10 text-primary-text",
    dot: "bg-primary",
    ring: "border-primary",
  },
  web: {
    badge: "border-accent-foreground/25 bg-accent text-accent-foreground",
    dot: "bg-accent-foreground",
    ring: "border-accent-foreground",
  },
};

function reviewTone(status: Review["status"], platform: SessionPlatform["kind"]) {
  if (status === "paused") return "border-border/70 bg-muted/50 text-muted-foreground";
  if (status === "waiting-limit")
    return "border-amber-500/25 bg-amber-500/10 text-amber-800 dark:text-amber-300";
  return progressTone[platform].badge;
}

export function WorkerReviewBadge({ badge, copy }: { badge: WorkerBadge; copy: ProjectAgentCopy }) {
  const { kind } = useSessionPlatform();
  return (
    <span
      className={`inline-flex rounded-md border px-1.5 py-0.5 text-[11px] leading-4 ${reviewTone(badge === "participating" ? "paused" : badge, kind)}`}
    >
      {badge === "participating" ? copy.reviewParticipantBadge : copy.reviewStatus[badge]}
    </span>
  );
}

function ReviewParticipant({
  participant,
  status,
  choose,
}: {
  participant: Participant;
  status: Review["status"];
  choose(sessionId: string): void | Promise<void>;
}) {
  const { kind } = useSessionPlatform();
  const { name, sessionId, active } = participant;
  const dot = active && (
    <span
      aria-hidden="true"
      className={`size-1.5 shrink-0 rounded-full ${status === "waiting-limit" ? "bg-amber-500" : progressTone[kind].dot}`}
    />
  );
  if (!sessionId)
    return (
      <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground">
        {dot}
        <span className="truncate">{name}</span>
      </span>
    );
  return (
    <button
      type="button"
      onClick={() => void choose(sessionId)}
      className={`inline-flex h-6 min-w-0 items-center gap-1 rounded-md border px-2 hover:brightness-95 focus-visible:outline-2 focus-visible:outline-ring dark:hover:brightness-125 ${kind === "web" ? "pointer-coarse:min-h-9" : ""} ${reviewTone(active ? status : "paused", kind)}`}
    >
      {dot}
      <span className="truncate">{name}</span>
    </button>
  );
}

export function ProjectAgentReviewLoops({
  loops,
  copy,
  choose,
}: {
  loops: readonly Review[];
  copy: ProjectAgentCopy;
  choose(sessionId: string): void | Promise<void>;
}) {
  const { kind } = useSessionPlatform();
  if (!loops.length) return null;
  return (
    <OperationRow className="block min-h-0" role="region" aria-label={copy.reviewsTitle}>
      <div className="mb-2 flex items-baseline justify-between gap-2 text-xs font-medium text-muted-foreground">
        <h4>{copy.reviewsTitle}</h4>
        <span className="tabular-nums">{loops.length}</span>
      </div>
      <ul
        className={`grid gap-1.5 ${loops.length > 4 ? "max-h-[260px] overflow-y-auto pe-1" : ""}`}
      >
        {loops.map(({ exchange, subject, status, round, maxRounds, participants }) => (
          <li
            key={exchange}
            className="grid gap-1 rounded-[10px] border border-border/60 bg-muted/30 px-[11px] py-[9px]"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                className={`size-2 shrink-0 rounded-full ${
                  status === "waiting-limit"
                    ? "bg-amber-500"
                    : status === "paused"
                      ? "bg-muted-foreground"
                      : `border border-t-transparent motion-safe:animate-spin ${progressTone[kind].ring}`
                }`}
              />
              <span title={subject} className="flex-1 truncate text-sm font-medium">
                {subject}
              </span>
              {round > 0 && (
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {round}/{maxRounds}
                </span>
              )}
              <span
                className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[11px] leading-4 ${reviewTone(status, kind)}`}
              >
                {status === "paused" ? copy.pausedBadge : copy.reviewStatus[status]}
              </span>
            </div>
            <div className="flex min-w-0 items-center gap-1.5 ps-4 text-xs">
              <ReviewParticipant participant={participants[0]} status={status} choose={choose} />
              <span aria-hidden="true" className="shrink-0 text-muted-foreground">
                ⇄
              </span>
              <ReviewParticipant participant={participants[1]} status={status} choose={choose} />
            </div>
          </li>
        ))}
      </ul>
    </OperationRow>
  );
}
