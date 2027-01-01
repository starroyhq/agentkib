import { ChevronRight, CircleCheck, CircleDashed, CircleDot, ListTodo } from "lucide-react";
import { useLayoutEffect } from "react";
import type { Live, WebClient } from "@agentkib/web-client";
import type { ComposerModelLocale } from "./composer-model-copy";
import {
  isExternalSessionOwnershipReason,
  type SessionExternalTurn,
  type SessionTurnLive,
  type sessionTurnStatus,
} from "./session-turn-status";

const planCopy = {
  "zh-CN": {
    heading: "本轮计划",
    completed: "已完成",
    in_progress: "进行中",
    pending: "待处理",
    truncated: "部分计划内容未显示",
  },
  "zh-Hant": {
    heading: "本輪計畫",
    completed: "已完成",
    in_progress: "進行中",
    pending: "待處理",
    truncated: "部分計畫內容未顯示",
  },
  "en-US": {
    heading: "Turn plan",
    completed: "Completed",
    in_progress: "In progress",
    pending: "Pending",
    truncated: "Some plan details are omitted",
  },
  "ja-JP": {
    heading: "このターンの計画",
    completed: "完了",
    in_progress: "進行中",
    pending: "未着手",
    truncated: "計画の一部が省略されています",
  },
};

const stepIcon = { completed: CircleCheck, in_progress: CircleDot, pending: CircleDashed };
const withdrawnPlans = new WeakMap<WebClient, Map<string, string>>();

export function useSessionPlanProgress(
  client: WebClient | undefined,
  live: (SessionTurnLive & Pick<Live, "planProgress">) | undefined,
  active: ReturnType<typeof sessionTurnStatus>,
  external: SessionExternalTurn | null | undefined,
) {
  const plan = live?.planProgress;
  const sessionId = live?.sessionId;
  const externalTakeover =
    active?.kind === "running" &&
    external?.status === "running" &&
    (live?.status === "idle" || live?.status === "unsupported") &&
    isExternalSessionOwnershipReason(live.ownershipReason ?? live.reason);
  const supersededTurn =
    plan && (active?.turnId ? active.turnId !== plan.turnId : externalTakeover)
      ? plan.turnId
      : undefined;
  useLayoutEffect(() => {
    if (!client || !sessionId || !supersededTurn) return;
    let sessions = withdrawnPlans.get(client);
    if (!sessions) withdrawnPlans.set(client, (sessions = new Map()));
    sessions.set(sessionId, supersededTurn);
  }, [client, sessionId, supersededTurn]);

  if (!live || !plan?.steps.length) return;
  // Keep recorded replacements across reader remounts for the same client.
  if (supersededTurn || (client && withdrawnPlans.get(client)?.get(live.sessionId) === plan.turnId))
    return;
  if (live.status === "idle") {
    if (active || (live.turnId && live.turnId !== plan.turnId)) return;
  } else if (active?.turnId !== plan.turnId || live.turnId !== plan.turnId) return;
  return plan;
}

export function SessionPlanProgressPanel({
  plan,
  locale,
}: {
  plan: NonNullable<Live["planProgress"]>;
  locale: ComposerModelLocale;
}) {
  const copy = planCopy[locale];
  const completed = plan.steps.filter((step) => step.status === "completed").length;
  return (
    <details
      key={plan.turnId}
      open
      className="group mx-auto min-h-0 max-h-48 w-full max-w-3xl overflow-y-auto overscroll-contain rounded-lg border border-border bg-background text-xs"
    >
      <summary className="sticky top-0 z-1 flex cursor-pointer list-none items-center gap-2 rounded-lg bg-background px-3 py-2 font-medium focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden [@container_session-plan-space_(max-height:5rem)]:static [@container_session-plan-space_(max-height:5rem)]:py-0.5 [@container_session-plan-space_(max-height:5rem)]:leading-tight">
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 text-muted-foreground group-open:rotate-90"
        />
        <ListTodo aria-hidden="true" className="size-3.5 text-muted-foreground" />
        <span>{copy.heading}</span>
        {!plan.truncated && (
          <span className="ml-auto text-muted-foreground tabular-nums">
            {completed}/{plan.steps.length}
          </span>
        )}
      </summary>
      <ol role="list" className="space-y-0.5 px-2 pb-2">
        {plan.steps.map(({ id, text, status }) => {
          const Icon = stepIcon[status];
          return (
            <li
              key={id}
              aria-current={id === plan.currentStepId ? "step" : undefined}
              className="flex items-start justify-between gap-3 rounded-md px-2 py-1.5 aria-[current=step]:bg-muted"
            >
              <span className="flex min-w-0 items-start gap-2 [overflow-wrap:anywhere]">
                <Icon
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                />
                {text}
              </span>
              <span className="shrink-0 text-muted-foreground">{copy[status]}</span>
            </li>
          );
        })}
      </ol>
      {plan.truncated && <p className="px-4 pb-2 text-muted-foreground">{copy.truncated}</p>}
    </details>
  );
}
