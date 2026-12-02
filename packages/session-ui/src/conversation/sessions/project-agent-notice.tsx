import type { ProjectAgentNotice } from "@agentkib/web-client";
import { ChevronDown, Megaphone } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ProjectAgentCopy } from "../../project-agent-copy";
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

export function ProjectAgentNoticeRow({
  notice,
  copy,
}: {
  notice: ProjectAgentNotice;
  copy: ProjectAgentCopy;
}) {
  const [updatedAt, setUpdatedAt] = useState(Date.now);
  const remaining = notice.expiresAt - Math.max(updatedAt, Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const now = Date.now();
      setUpdatedAt(now);
      const delay = Math.min(30_000, notice.expiresAt - now);
      if (delay > 0) timer = setTimeout(tick, delay);
    };
    tick();
    return () => clearTimeout(timer);
  }, [notice.expiresAt]);

  if (remaining <= 0) return null;
  return (
    <OperationRow className="items-start gap-2.5 bg-muted/35">
      <Megaphone aria-hidden="true" className="mt-0.5 size-[15px] shrink-0 text-muted-foreground" />
      <div className="grid min-w-0 flex-1 gap-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
          <h4 className="text-xs font-medium">{copy.noticeTitle}</h4>
          <span className="text-[11.5px] text-muted-foreground tabular-nums">
            {noticeTimeLeft(copy, remaining)}
          </span>
        </div>
        <NoticeText key={notice.text} text={notice.text} />
      </div>
    </OperationRow>
  );
}
