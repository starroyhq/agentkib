import type { ProjectAgentNotice } from "@agentkib/web-client";
import { ChevronDown, Megaphone } from "lucide-react";
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import type { ProjectAgentCopy } from "../../project-agent-copy";
import { useSessionPlatform } from "../../session-platform";
import { OperationRow } from "./operation-layout";

function noticeTimeLeft(copy: ProjectAgentCopy, remainingMs: number) {
  const totalMinutes = Math.floor(remainingMs / 60_000);
  if (totalMinutes < 1) return copy.noticeEndingSoon;
  if (totalMinutes < 60) return copy.noticeMinutes(totalMinutes);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? copy.noticeHoursMinutes(hours, minutes) : copy.noticeHours(hours);
}

function NoticeText({ text }: { text: string }) {
  const body = useRef<HTMLSpanElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const measure = () => {
      const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
      const next = element.scrollHeight > lineHeight * 2 + 1;
      setOverflows(next);
      if (!next) setExpanded(false);
    };
    measure();
    if (typeof ResizeObserver === "undefined" || !container.current) return;
    const observer = new ResizeObserver(measure);
    observer.observe(container.current);
    return () => observer.disconnect();
  }, [text, overflows]);

  const content = (
    <span
      ref={body}
      className={`text-[13px] leading-5 whitespace-pre-wrap [overflow-wrap:anywhere] ${expanded ? "block" : "line-clamp-2"}`}
    >
      {text}
    </span>
  );
  return (
    <div ref={container} className="min-w-0">
      {overflows ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="relative block w-full rounded-sm pe-5 text-start focus-visible:outline-2 focus-visible:outline-ring"
        >
          {content}
          <ChevronDown
            aria-hidden="true"
            className={`absolute end-0 top-1 size-3.5 text-muted-foreground ${expanded ? "rotate-180" : ""}`}
          />
        </button>
      ) : (
        content
      )}
    </div>
  );
}

export type ProjectAgentNoticeClock = { hostTime: number; receivedAt: number };

export function projectAgentOverviewClock(value: unknown): ProjectAgentNoticeClock | undefined {
  const hostTime =
    value && typeof value === "object" && "hostNow" in value ? value.hostNow : undefined;
  if (typeof hostTime === "number" && Number.isSafeInteger(hostTime) && hostTime >= 0)
    return { hostTime, receivedAt: performance.now() };
}

function noticeNow(clock: ProjectAgentNoticeClock | undefined, desktop: boolean) {
  if (clock) return clock.hostTime + (performance.now() - clock.receivedAt);
  return desktop ? Date.now() : undefined;
}

export function ProjectAgentNoticeRow({
  notice,
  copy,
  clock,
}: {
  notice: ProjectAgentNotice;
  copy: ProjectAgentCopy;
  clock?: ProjectAgentNoticeClock;
}) {
  const desktop = useSessionPlatform().kind === "desktop";
  const [, refresh] = useReducer((tick: number) => tick + 1, 0);
  const now = noticeNow(clock, desktop);
  const remaining = now === undefined ? undefined : notice.expiresAt - now;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const now = noticeNow(clock, desktop);
      if (now === undefined) return;
      const delay = Math.min(30_000, notice.expiresAt - now);
      if (delay > 0)
        timer = setTimeout(() => {
          refresh();
          schedule();
        }, delay);
    };
    schedule();
    return () => clearTimeout(timer);
  }, [notice.expiresAt, clock, desktop]);

  if (remaining !== undefined && remaining <= 0) return null;
  return (
    <OperationRow className="items-start gap-2.5 bg-muted/35">
      <Megaphone aria-hidden="true" className="mt-0.5 size-[15px] shrink-0 text-muted-foreground" />
      <div className="grid min-w-0 flex-1 gap-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
          <h4 className="text-xs font-medium">{copy.noticeTitle}</h4>
          {remaining !== undefined && (
            <span className="text-[11.5px] text-muted-foreground tabular-nums">
              {noticeTimeLeft(copy, remaining)}
            </span>
          )}
        </div>
        <NoticeText key={notice.text} text={notice.text} />
      </div>
    </OperationRow>
  );
}
