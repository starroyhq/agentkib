import { ChevronRight, CircleCheck, CircleDashed, CircleDot, ListTodo } from "lucide-react";
import type { Live } from "@agentkib/web-client";
import type { ComposerModelLocale } from "./composer-model-copy";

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

export function SessionPlanProgressPanel({
  live,
  locale,
}: {
  live?: Pick<Live, "planProgress" | "status" | "turnId">;
  locale: ComposerModelLocale;
}) {
  const plan = live?.planProgress;
  if (!live || !plan?.steps.length) return null;
  // An idle snapshot can retain the last turn's plan until the next send clears it.
  if (live.turnId ? live.turnId !== plan.turnId : live.status !== "idle") return null;

  const copy = planCopy[locale];
  const completed = plan.steps.filter((step) => step.status === "completed").length;
  return (
    <details
      key={plan.turnId}
      open
      className="group mx-auto w-full max-w-3xl rounded-lg border border-border bg-background text-xs"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2 font-medium focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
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
      <ol role="list" className="max-h-40 space-y-0.5 overflow-y-auto overscroll-contain px-2 pb-2">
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
