import {
  ApiError,
  sessionProviderDeclaration,
  type Access,
  type ArtifactEntry,
  type ConversationSessionSummary,
  type Live,
  type SessionActivity,
  type SessionActivityCapabilities,
  type SessionActivityKind,
  type WebClient,
} from "@agentkib/web-client";
import { Bot, File, ListTodo, LoaderCircle, Square, SquareTerminal } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ActivityDockContext, useActivityDock } from "./session-activity-dock";
import { subscribeSessionInvalidation } from "@agentkib/conversation-state";
import { readSessionArtifacts } from "./artifact-browser";
import type { InteractionLocale } from "./interaction-model";
import type { SessionPlatform } from "./session-platform";

type ActivityGroup = SessionActivityKind | "mixed";
type ActivityCopy = {
  label: string;
  active: string;
  output: string;
  history: string;
  stop: string;
  terminalAutoAdopted: string;
  kinds: Record<SessionActivityKind, string>;
  status: Record<Exclude<SessionActivity["status"], "unknown">, string>;
  counts: Record<ActivityGroup, string>;
  singular?: Record<ActivityGroup, string>;
};

const activityCopy: Record<InteractionLocale, ActivityCopy> = {
  "zh-CN": {
    label: "会话活动",
    output: "输出内容",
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
    output: "輸出內容",
    active: "進行中",
    history: "查看記錄",
    stop: "停止",
    terminalAutoAdopted: "終端機結束後由 AgentKib 接管",
    kinds: { "background-task": "背景工作", subagent: "子代理", terminal: "終端機" },
    status: {
      starting: "啟動中",
      running: "執行中",
      "waiting-input": "等待輸入",
      "waiting-approval": "等待核准",
      completed: "已完成",
      failed: "失敗",
      stopped: "已停止",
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
    output: "Output",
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
    output: "出力",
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
  live?: Pick<Live, "sessionId" | "activities" | "subagents">;
};

function activityRows({ sessionId, live, capabilities }: ActivitySource) {
  if (live?.sessionId !== sessionId || !capabilities) return [];
  const kinds = capabilities.kinds;
  const legacy = live.subagents;
  const rows =
    live.activities ??
    (kinds.includes("subagent") && legacy?.sessionId === sessionId && legacy.available !== false
      ? legacy.agents.map((agent): SessionActivity => ({
          id: agent.id,
          kind: "subagent",
          title: agent.name,
          status: agent.status,
          ...(agent.readable && { childId: agent.id }),
        }))
      : []);
  const unique = new Map<string, SessionActivity>();
  for (const row of rows) {
    if (kinds.includes(row.kind) && !unique.has(row.id)) unique.set(row.id, row);
  }
  const hostOrder = [...unique.values()];
  // The protocol fixture preserves host order within each of the two presentation groups.
  return [
    ...hostOrder.filter(({ kind }) => kind === "subagent"),
    ...hostOrder.filter(({ kind }) => kind !== "subagent"),
  ];
}

type SidebarEntry =
  | { kind: "subagent"; id: string; childId: string; title: string }
  | { kind: "output"; artifact: ArtifactEntry };

type ActivitySession = {
  client: WebClient;
  access?: Access | null;
  current?: ConversationSessionSummary;
  live?: Live;
  selected: string;
  locale: InteractionLocale;
  online?: boolean;
  modal?: unknown;
};

type ActivityPresentation = { id: number; entry: SidebarEntry; exiting: boolean };

function activityEntryKey(entry: SidebarEntry) {
  return entry.kind === "subagent" ? `record:${entry.childId}` : `output:${entry.artifact.id}`;
}

const ActivityContext = createContext<{
  activities: SessionActivity[];
  selected?: SidebarEntry;
  presentation?: ActivityPresentation;
  select: (entry?: SidebarEntry) => void;
  returnFrom: (id: number) => void;
  finishExit: (id: number) => void;
} | null>(null);
const noOutputs: readonly ArtifactEntry[] = [];

export function SessionActivitiesProvider({
  session,
  capabilities: declared,
  onStop,
  visible = true,
  children,
}: {
  session: ActivitySession;
  visible?: boolean;
  capabilities?: SessionActivityCapabilities | null;
  onStop?: (activityId: string) => void;
  children: ReactNode;
}) {
  const { client, access, selected, current, online, modal } = session;
  const currentSession = current?.id === selected ? current : undefined;
  const workspaceId = currentSession?.workspace_id;
  const capabilities =
    declared === undefined
      ? sessionProviderDeclaration(currentSession?.agent)?.activities
      : (declared ?? undefined);
  const canRead =
    visible &&
    !!workspaceId &&
    currentSession?.availability === "readable" &&
    access?.status === "approved";
  const canReadOutputs = canRead && access.device?.files === true;
  const authority = JSON.stringify([
    selected,
    workspaceId,
    access?.bootId,
    access?.device?.id,
    access?.historySearchScope,
    access?.accountLogin?.bound,
    access?.accountLogin?.accountId,
    canRead,
    canReadOutputs,
  ]);
  const scope = useMemo(() => ({ client, authority }), [client, authority]);
  const [listing, setListing] = useState<{ scope: typeof scope; outputs: ArtifactEntry[] }>();
  const [selection, setSelection] = useState<ActivityPresentation & { scope: typeof scope }>();
  const openingId = useRef(0);
  const select = useCallback(
    (entry?: SidebarEntry) => {
      if (!entry) {
        setSelection(undefined);
        return;
      }
      const id = ++openingId.current;
      setSelection((current) => {
        const sameOpening =
          current?.scope === scope &&
          !current.exiting &&
          activityEntryKey(current.entry) === activityEntryKey(entry);
        return { scope, entry, id: sameOpening ? current.id : id, exiting: false };
      });
    },
    [scope],
  );
  const returnFrom = useCallback((id: number) => {
    setSelection((current) =>
      current?.id === id && !current.exiting ? { ...current, exiting: true } : current,
    );
  }, []);
  const finishExit = useCallback((id: number) => {
    setSelection((current) => (current?.id === id && current.exiting ? undefined : current));
  }, []);
  const outputs = listing?.scope === scope && canReadOutputs ? listing.outputs : noOutputs;

  useEffect(() => {
    if (!canReadOutputs || !workspaceId || online === false) return;
    const lifetime = new AbortController();
    let flight: AbortController | undefined;
    let timer: number | undefined;
    const read = async () => {
      flight?.abort();
      const request = (flight = new AbortController());
      try {
        const { artifacts } = await readSessionArtifacts(
          client,
          workspaceId,
          selected,
          AbortSignal.any([lifetime.signal, request.signal]),
        );
        if (!request.signal.aborted && !lifetime.signal.aborted)
          setListing({ scope, outputs: artifacts.filter(({ kind }) => kind === "file") });
      } catch (error) {
        if (
          !lifetime.signal.aborted &&
          !request.signal.aborted &&
          error instanceof ApiError &&
          [401, 403, 404, 409, 410].includes(error.status)
        )
          setListing(undefined);
      }
    };
    // Keep the first page warm for artifact-only sessions. Coalesce history notifications.
    void read();
    const unsubscribe = subscribeSessionInvalidation(client, (id, domains) => {
      if ((id && id !== selected) || !domains.includes("history")) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void read(), 300);
    });
    return () => {
      window.clearTimeout(timer);
      lifetime.abort();
      unsubscribe();
    };
  }, [canReadOutputs, client, online, scope, selected, workspaceId]);

  const activities = canRead
    ? activityRows({
        sessionId: selected,
        live: session.live,
        locale: session.locale,
        capabilities,
      })
    : [];
  const dock = useActivityDock(scope, !modal && (outputs.length > 0 || activities.length > 0));
  const proposed = selection?.scope === scope && canRead ? selection.entry : undefined;
  const valid =
    proposed?.kind === "output"
      ? canReadOutputs
      : proposed?.kind === "subagent" &&
        capabilities?.canOpenSubagentHistory &&
        activities.some(
          (row) =>
            row.kind === "subagent" && row.id === proposed.id && row.childId === proposed.childId,
        );
  // A modal may temporarily hide an active selection. An exit is only a drawing
  // of a closed selection and can be discarded as soon as it can no longer be shown.
  if (selection && (!valid || (modal && selection.exiting))) setSelection(undefined);
  const presentation = !modal && valid ? selection : undefined;
  return (
    <ActivityContext
      value={{
        activities,
        presentation,
        selected: presentation?.exiting ? undefined : presentation?.entry,
        select,
        returnFrom,
        finishExit,
      }}
    >
      <ActivityDockContext
        value={{
          ...dock,
          sessionId: selected,
          label: activityCopy[session.locale].label,
          rows: (
            <ActivityRows
              locale={session.locale}
              activities={activities}
              outputs={outputs}
              capabilities={capabilities}
              selected={presentation?.exiting ? undefined : presentation?.entry}
              onOpen={(entry) => {
                dock.closeFloating();
                select(entry);
              }}
              onStop={onStop}
            />
          ),
        }}
      >
        {children}
      </ActivityDockContext>
    </ActivityContext>
  );
}

export function useSessionActivitySelection() {
  return useContext(ActivityContext);
}

export function SessionActivityButton({
  Button,
  className,
  variant = "outline",
  sessionId,
  locale,
}: Pick<ActivitySource, "sessionId" | "locale"> & {
  Button: SessionPlatform["components"]["Button"];
  className?: string;
  variant?: "outline" | "ghost";
}) {
  const copy = activityCopy[locale];
  const context = useSessionActivitySelection();
  const dock = useContext(ActivityDockContext);
  if (!context || !dock?.available || dock.sessionId !== sessionId) return null;
  const { id, trigger, mode, toggle } = dock;
  const { activities } = context;
  const active = activities.filter(({ status }) => inProgress.has(status));
  const first = active[0];
  const group = first && active.every(({ kind }) => kind === first.kind) ? first.kind : "mixed";
  const count = active.length;
  const status = count
    ? ((count === 1 ? copy.singular?.[group] : undefined) ?? copy.counts[group]).replace(
        "{count}",
        count.toLocaleString(locale),
      )
    : undefined;
  return (
    <Button
      type="button"
      ref={trigger}
      variant={mode ? "secondary" : variant}
      size="icon"
      className={className}
      aria-expanded={!!mode}
      aria-controls={mode ? id : undefined}
      onClick={toggle}
      aria-label={copy.label}
      aria-description={status ? `${copy.active} · ${status}` : undefined}
      title={copy.label}
    >
      <span className="relative" aria-hidden>
        <ListTodo className="size-4" />
        {!!count && (
          <span className="absolute -right-1 -top-0.5 size-1.5 rounded-full bg-primary-text" />
        )}
      </span>
    </Button>
  );
}

function ActivityRows({
  locale,
  activities,
  outputs,
  capabilities,
  selected,
  onOpen,
  onStop,
}: {
  locale: InteractionLocale;
  activities: SessionActivity[];
  outputs: readonly ArtifactEntry[];
  capabilities?: SessionActivityCapabilities;
  selected?: SidebarEntry;
  onOpen: (entry: SidebarEntry) => void;
  onStop?: (activityId: string) => void;
}) {
  const copy = activityCopy[locale];
  const [now, setNow] = useState(Date.now);
  const ticking = activities.some(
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

  const rowStyle =
    "flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left text-xs outline-none enabled:hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11";
  const groupLabel = "px-1.5 pt-1 pb-0.5 text-[11px] text-muted-foreground";
  return (
    <div className="min-h-0 flex-auto space-y-2 overflow-y-auto overscroll-contain px-1.5 pb-1.5 [scrollbar-width:thin]">
      {!!outputs.length && (
        <section aria-label={copy.output}>
          <h3 className={groupLabel}>{copy.output}</h3>
          <ul>
            {outputs.map((artifact) => (
              <li key={artifact.id}>
                <button
                  type="button"
                  className={rowStyle}
                  aria-current={
                    (selected?.kind === "output" && selected.artifact.id === artifact.id) ||
                    undefined
                  }
                  onClick={() => onOpen({ kind: "output", artifact })}
                >
                  <File className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate" title={artifact.name}>
                    {artifact.name}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!!activities.length && (
        <section aria-label={copy.kinds.subagent}>
          <h3 className={groupLabel}>{copy.kinds.subagent}</h3>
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
                capabilities?.canStopIndividually &&
                running &&
                activity.actions?.stop?.available === true &&
                !!onStop;
              const opens =
                capabilities?.canOpenSubagentHistory && activity.kind === "subagent" && !!childId;
              const Icon = activity.kind === "subagent" ? Bot : SquareTerminal;
              const status =
                activity.status === "unknown" ? undefined : copy.status[activity.status];
              return (
                <li key={activity.id} className="group relative flex min-w-0 items-center">
                  <button
                    type="button"
                    disabled={!opens}
                    aria-current={
                      (selected?.kind === "subagent" && selected.id === activity.id) || undefined
                    }
                    aria-label={opens ? `${copy.history} · ${title}` : undefined}
                    className={rowStyle}
                    onClick={() =>
                      childId && onOpen({ kind: "subagent", id: activity.id, childId, title })
                    }
                  >
                    <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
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
                      className="session-activity-stop absolute right-1.5 grid size-6 place-items-center rounded-md opacity-0 outline-none focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
                      onClick={() => onStop?.(activity.id)}
                    >
                      <Square className="size-3 fill-current" aria-hidden />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
