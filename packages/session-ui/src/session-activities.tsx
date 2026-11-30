import type {
  Live,
  SessionActivity,
  SessionActivityCapabilities,
  SessionActivityKind,
  WebClient,
} from "@agentkib/web-client";
import { Bot, ListTodo, LoaderCircle, Square, SquareTerminal } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  setActivityPanelOpen,
  useActivityPanelOpen,
} from "./conversation/preferences/activity-panel";
import type { InteractionLocale } from "./interaction-model";
import { SessionActivityHistory } from "./session-activity-history";
import type { SessionPlatform } from "./session-platform";

type ActivityGroup = SessionActivityKind | "mixed";
type ActivityCopy = {
  label: string;
  active: string;
  history: string;
  stop: string;
  terminalAutoAdopted: string;
  kinds: Record<SessionActivityKind, string>;
  status: Record<SessionActivity["status"], string>;
  counts: Record<ActivityGroup, string>;
  singular?: Record<ActivityGroup, string>;
};

const activityCopy: Record<InteractionLocale, ActivityCopy> = {
  "zh-CN": {
    label: "会话活动",
    active: "进行中",
    history: "查看记录",
    stop: "停止",
    terminalAutoAdopted: "终端退出后由 AgentKib 接管",
    kinds: { "background-task": "后台任务", subagent: "子代理", terminal: "终端" },
    status: {
      starting: "启动中",
      running: "运行中",
      "waiting-input": "等待输入",
      "waiting-approval": "等待审批",
      completed: "已完成",
      failed: "失败",
      stopped: "已停止",
      unknown: "状态未知",
    },
    counts: {
      "background-task": "{count} 个后台任务",
      subagent: "{count} 个子代理",
      terminal: "{count} 个终端",
      mixed: "{count} 项活动",
    },
  },
  "zh-Hant": {
    label: "對話活動",
    active: "進行中",
    history: "查看記錄",
    stop: "停止",
    terminalAutoAdopted: "終端機結束後由 AgentKib 接管",
    kinds: { "background-task": "背景工作", subagent: "子代理", terminal: "終端機" },
    status: {
      starting: "啟動中",
      running: "執行中",
      "waiting-input": "等待輸入",
      "waiting-approval": "等待審批",
      completed: "已完成",
      failed: "失敗",
      stopped: "已停止",
      unknown: "狀態未知",
    },
    counts: {
      "background-task": "{count} 項背景工作",
      subagent: "{count} 個子代理",
      terminal: "{count} 個終端機",
      mixed: "{count} 項活動",
    },
  },
  "en-US": {
    label: "Session activities",
    active: "In progress",
    history: "View history",
    stop: "Stop",
    terminalAutoAdopted: "AgentKib took over after the terminal exited",
    kinds: { "background-task": "Background task", subagent: "Subagent", terminal: "Terminal" },
    status: {
      starting: "Starting",
      running: "Running",
      "waiting-input": "Waiting for input",
      "waiting-approval": "Waiting for approval",
      completed: "Completed",
      failed: "Failed",
      stopped: "Stopped",
      unknown: "Unknown",
    },
    counts: {
      "background-task": "{count} background tasks",
      subagent: "{count} subagents",
      terminal: "{count} terminals",
      mixed: "{count} activities",
    },
    singular: {
      "background-task": "{count} background task",
      subagent: "{count} subagent",
      terminal: "{count} terminal",
      mixed: "{count} activity",
    },
  },
  "ja-JP": {
    label: "セッションのアクティビティ",
    active: "進行中",
    history: "履歴を表示",
    stop: "停止",
    terminalAutoAdopted: "ターミナルの終了後に AgentKib が引き継ぎました",
    kinds: {
      "background-task": "バックグラウンドタスク",
      subagent: "サブエージェント",
      terminal: "ターミナル",
    },
    status: {
      starting: "起動中",
      running: "実行中",
      "waiting-input": "入力待ち",
      "waiting-approval": "承認待ち",
      completed: "完了",
      failed: "失敗",
      stopped: "停止済み",
      unknown: "状態不明",
    },
    counts: {
      "background-task": "バックグラウンドタスク {count} 件",
      subagent: "サブエージェント {count} 件",
      terminal: "ターミナル {count} 件",
      mixed: "アクティビティ {count} 件",
    },
  },
};

const inProgress: ReadonlySet<SessionActivity["status"]> = new Set([
  "starting",
  "running",
  "waiting-input",
  "waiting-approval",
]);

function activityDuration(activity: SessionActivity, now: number, locale: InteractionLocale) {
  const start = Date.parse(activity.startedAt ?? "");
  const end =
    activity.endedAt == null
      ? inProgress.has(activity.status)
        ? now
        : NaN
      : Date.parse(activity.endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  const seconds = Math.floor((end - start) / 1000);
  const format = (value: number, unit: "hour" | "minute" | "second") =>
    new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "short" }).format(value);
  if (seconds < 60) return format(seconds, "second");
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours
    ? [format(hours, "hour"), minutes && format(minutes, "minute")].filter(Boolean).join(" ")
    : [format(minutes, "minute"), seconds % 60 && format(seconds % 60, "second")]
        .filter(Boolean)
        .join(" ");
}

type ActivitySource = {
  sessionId: string;
  locale: InteractionLocale;
  capabilities?: SessionActivityCapabilities;
  live?: Pick<Live, "sessionId" | "activities">;
};

type SessionActivitiesProps = ActivitySource & {
  client: WebClient;
  onStop?: (activityId: string) => void;
};

const panelId = (id: string) => `session-activities-${encodeURIComponent(id)}`;
const triggerId = (id: string) => `${panelId(id)}-trigger`;

function activityProjection({ sessionId, live }: ActivitySource) {
  return live?.sessionId === sessionId ? live.activities : undefined;
}

function supportedActivities(
  projection: ReturnType<typeof activityProjection>,
  capabilities?: SessionActivityCapabilities,
) {
  return (projection ?? []).filter((activity) => capabilities?.kinds.includes(activity.kind));
}

export function SessionActivityButton({
  Button,
  className,
  variant = "outline",
  ...source
}: ActivitySource & {
  Button: SessionPlatform["components"]["Button"];
  className?: string;
  variant?: "outline" | "ghost";
}) {
  const { sessionId, locale, capabilities } = source;
  const copy = activityCopy[locale];
  const open = useActivityPanelOpen();
  const disabled = !capabilities?.kinds.length;
  const expanded = open && !disabled;
  const focusOnOpen = useRef(false);
  const active = supportedActivities(activityProjection(source), capabilities).filter(
    ({ status }) => inProgress.has(status),
  );
  const first = active[0];
  const group = first && active.every(({ kind }) => kind === first.kind) ? first.kind : "mixed";
  const count = active.length;
  const status = count
    ? ((count === 1 ? copy.singular?.[group] : undefined) ?? copy.counts[group]).replace(
        "{count}",
        count.toLocaleString(locale),
      )
    : undefined;
  useLayoutEffect(() => {
    if (expanded && focusOnOpen.current) {
      focusOnOpen.current = false;
      document.getElementById(panelId(sessionId))?.focus({ preventScroll: true });
    }
  }, [expanded, sessionId]);
  return (
    <Button
      id={triggerId(sessionId)}
      type="button"
      variant={expanded ? "secondary" : variant}
      size="icon"
      className={className}
      disabled={disabled}
      aria-label={copy.label}
      aria-description={status ? `${copy.active} · ${status}` : undefined}
      aria-expanded={expanded}
      aria-controls={expanded ? panelId(sessionId) : undefined}
      title={copy.label}
      onClick={(event) => {
        focusOnOpen.current = !expanded && event.detail === 0;
        setActivityPanelOpen(!expanded);
      }}
    >
      <span className="relative" aria-hidden="true">
        <ListTodo className="size-4" />
        {!!count && (
          <span className="absolute -right-1 -top-0.5 size-1.5 rounded-full bg-primary-text" />
        )}
      </span>
    </Button>
  );
}

const PANEL_EXIT_MS = 140;

export function SessionActivities({ capabilities, ...props }: SessionActivitiesProps) {
  const open = useActivityPanelOpen() && !!capabilities?.kinds.length;
  // Stays mounted for the slide-out after it closes.
  const [leaving, setLeaving] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (!open) setLeaving(true);
  }
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => setLeaving(false), PANEL_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [leaving]);
  if ((!open && !leaving) || !capabilities?.kinds.length) return null;
  return (
    <ActivityPanel key={props.sessionId} capabilities={capabilities} closing={!open} {...props} />
  );
}

/** Running first, then the newest; each activity once. */
function orderedActivities(activities: SessionActivity[]) {
  const unique = [...new Map(activities.map((activity) => [activity.id, activity])).values()];
  const time = ({ endedAt, startedAt }: SessionActivity) =>
    Date.parse(endedAt ?? startedAt ?? "") || 0;
  return unique
    .map((activity, index) => ({ activity, index }))
    .sort(
      (a, b) =>
        Number(inProgress.has(b.activity.status)) - Number(inProgress.has(a.activity.status)) ||
        time(b.activity) - time(a.activity) ||
        a.index - b.index,
    )
    .map(({ activity }) => activity);
}

function ActivityPanel({
  sessionId,
  locale,
  capabilities,
  live,
  client,
  onStop,
  closing,
}: SessionActivitiesProps & { capabilities: SessionActivityCapabilities; closing: boolean }) {
  const copy = activityCopy[locale];
  const projection = activityProjection({ sessionId, locale, live });
  const activities = orderedActivities(supportedActivities(projection, capabilities));
  const [selection, setSelection] = useState<{ id: string; childId: string; client: WebClient }>();
  const [now, setNow] = useState(Date.now);
  const panel = useRef<HTMLElement>(null);
  const selectedActivity =
    capabilities.canOpenSubagentHistory && selection && selection.client === client
      ? activities.find(
          ({ id, kind, childId }) =>
            id === selection.id && kind === "subagent" && childId === selection.childId,
        )
      : undefined;

  useEffect(() => {
    if (!selectedActivity) setSelection(undefined);
  }, [selectedActivity]);

  const ticking =
    !selectedActivity &&
    activities.some(
      ({ startedAt, endedAt, status }) =>
        endedAt == null && inProgress.has(status) && Number.isFinite(Date.parse(startedAt ?? "")),
    );
  useEffect(() => {
    if (!ticking) return;
    const update = () => setNow(Date.now());
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  // No close button: the trigger again, Esc or a click outside closes it.
  useEffect(() => {
    if (closing) return;
    const close = () => {
      document.getElementById(triggerId(sessionId))?.focus({ preventScroll: true });
      setActivityPanelOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        !panel.current?.contains(target) &&
        !document.getElementById(triggerId(sessionId))?.contains(target)
      )
        close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [closing, sessionId]);

  // Nothing to show is not a panel.
  if (!selectedActivity && !activities.length) return null;

  return (
    <section
      ref={panel}
      id={panelId(sessionId)}
      aria-label={copy.label}
      tabIndex={-1}
      data-closing={closing || undefined}
      className="pointer-events-auto flex max-h-full w-[22rem] max-w-full flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg outline-none animate-in fade-in-0 slide-in-from-right-4 duration-180 data-closing:animate-out data-closing:fade-out-0 data-closing:slide-out-to-right-4 data-closing:duration-140 motion-reduce:slide-in-from-right-0 motion-reduce:data-closing:slide-out-to-right-0"
    >
      <h2 className="shrink-0 px-3 pt-3 pb-1 text-xs font-medium">{copy.label}</h2>
      <div className="min-h-0 max-h-[19rem] overflow-y-auto overscroll-contain px-1.5 pb-1.5 [scrollbar-width:thin]">
        {selectedActivity && selection ? (
          <SessionActivityHistory
            key={selection.childId}
            client={client}
            sessionId={sessionId}
            childId={selection.childId}
            title={selectedActivity.title.trim() || copy.kinds[selectedActivity.kind]}
            locale={locale}
            onClose={() => {
              setSelection(undefined);
              panel.current?.focus();
            }}
          />
        ) : (
          <>
            <p className="px-1.5 pt-1 pb-0.5 text-[11px] text-muted-foreground">
              {copy.kinds.subagent}
            </p>
            <ul>
              {activities.map((activity) => {
                const { childId } = activity;
                const title =
                  activity.event === "terminal-auto-adopted"
                    ? copy.terminalAutoAdopted
                    : activity.title.trim() || copy.kinds[activity.kind];
                const running = inProgress.has(activity.status);
                const elapsed = activityDuration(activity, now, locale);
                const stopEnabled =
                  capabilities.canStopIndividually &&
                  running &&
                  activity.actions?.stop?.available === true &&
                  !!onStop;
                const opens =
                  capabilities.canOpenSubagentHistory && activity.kind === "subagent" && !!childId;
                const Icon = activity.kind === "subagent" ? Bot : SquareTerminal;
                // Without evidence the host reports unknown: no word rather than "Unknown".
                const status =
                  activity.status === "unknown" ? undefined : copy.status[activity.status];
                return (
                  <li key={activity.id} className="group relative flex min-w-0 items-center">
                    <button
                      type="button"
                      disabled={!opens}
                      aria-label={opens ? `${copy.history} · ${title}` : undefined}
                      className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 text-left text-xs outline-none enabled:hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default pointer-coarse:min-h-11"
                      onClick={() => childId && setSelection({ id: activity.id, childId, client })}
                    >
                      <Icon
                        className="size-3.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1 truncate" title={title}>
                        {title}
                      </span>
                      <span
                        className={`flex shrink-0 items-center gap-1.5 text-muted-foreground tabular-nums ${stopEnabled ? "group-hover:invisible group-focus-within:invisible" : ""}`}
                      >
                        {elapsed && <span>{elapsed}</span>}
                        {running ? (
                          <LoaderCircle
                            className="size-3.5 animate-spin motion-reduce:animate-none"
                            aria-label={status}
                          />
                        ) : (
                          status && <span>{status}</span>
                        )}
                      </span>
                    </button>
                    {stopEnabled && (
                      <button
                        type="button"
                        aria-label={`${copy.stop} · ${title}`}
                        title={copy.stop}
                        className="absolute right-1.5 grid size-6 place-items-center rounded-md text-muted-foreground opacity-0 outline-none hover:bg-background hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
                        onClick={() => onStop?.(activity.id)}
                      >
                        <Square className="size-3 fill-current" aria-hidden="true" />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </section>
  );
}
