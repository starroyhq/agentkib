import { useId, useState, type ReactNode } from "react";
import { Wrench } from "lucide-react";
import { toolRawParameters } from "./agents/worker-dispatch-presentation";
import { FoldRegion } from "./fold-region";

/*
 * Views for `tool-summary` items that carry a typed `tool` detail. The types
 * mirror `ConversationToolDetail` in @agentkib/runtime-protocol structurally;
 * this package has no protocol dependency. Every value is rendered as text:
 * previews were bounded and redacted by the host, and nothing here uses HTML.
 */
export type ToolDetailKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";
export type ToolDetailContentView =
  | { type: "text"; label?: "input" | "output"; text: string; truncated?: boolean }
  | {
      type: "terminal";
      command?: string;
      output?: string;
      exit_code?: number | null;
      truncated?: boolean;
    }
  | {
      type: "diff";
      path: string;
      change: "add" | "update" | "delete" | "move";
      move_path?: string;
      added: number;
      removed: number;
      preview?: string;
      truncated?: boolean;
    };
export interface ToolDetailView {
  kind: ToolDetailKind;
  title?: string;
  locations?: Array<{ path: string; line?: number }>;
  content?: ToolDetailContentView[];
  children?: number;
  mcp?: { server: string; tool: string };
  agent?: { action: string; name?: string };
  truncated?: boolean;
}
export interface ToolEventView {
  id: string;
  kind: string;
  tool_name?: string | null;
  tool_status?: string | null;
  duration_ms?: number | null;
  tool?: ToolDetailView;
  [toolRawParameters]?: { label: string; tool: ToolDetailView };
  content?: string | null;
  truncated?: boolean;
  turn_meta?: { duration_ms?: number; outcome?: string };
}

type Copy = {
  kinds: Record<ToolDetailKind | "add" | "mcp" | "agent", string>;
  agentActions: Record<string, string>;
  exitCode: (code: number) => string;
  worked: (duration: string) => string;
  filesChanged: (count: number) => string;
  recordedEdits: string;
  partialFileHistory: string;
  showMoreFiles: (count: number) => string;
  showFewerFiles: string;
  showDiff: string;
  hideDiff: string;
  showDetails: string;
  hideDetails: string;
  input: string;
  output: string;
  previewTruncated: string;
  detailTrimmed: string;
  added: (count: number) => string;
  removed: (count: number) => string;
  units: { hour: string; minute: string; second: string; separator: string };
  /** Punctuation for spoken names: `action: part, part`. */
  speech: { colon: string; separator: string };
};

const copies: Record<"zh-CN" | "zh-Hant" | "en-US" | "ja-JP", Copy> = {
  "zh-CN": {
    kinds: {
      read: "读取",
      edit: "修改",
      add: "新建",
      delete: "删除",
      move: "移动",
      search: "搜索",
      execute: "运行",
      think: "计划",
      fetch: "网页",
      switch_mode: "切换模式",
      other: "工具",
      mcp: "MCP",
      agent: "子代理",
    },
    agentActions: {
      spawn: "启动",
      message: "发送消息",
      wait: "等待",
      interrupt: "中断",
      complete: "已完成",
      other: "活动",
    },
    exitCode: (code) => `退出码 ${code}`,
    worked: (duration) => `用时 ${duration}`,
    filesChanged: (count) => `已修改 ${count} 个文件`,
    recordedEdits: "已记录的编辑",
    partialFileHistory: "部分记录",
    showMoreFiles: (count) => `显示另外 ${count} 个文件`,
    showFewerFiles: "收起文件列表",
    showDiff: "查看差异",
    hideDiff: "收起差异",
    showDetails: "展开详情",
    hideDetails: "收起详情",
    input: "输入",
    output: "输出",
    previewTruncated: "预览已截断",
    detailTrimmed: "部分内容已截断",
    added: (count) => `新增 ${count} 行`,
    removed: (count) => `删除 ${count} 行`,
    units: { hour: " 小时", minute: " 分", second: " 秒", separator: " " },
    speech: { colon: "：", separator: "，" },
  },
  "zh-Hant": {
    kinds: {
      read: "讀取",
      edit: "修改",
      add: "新建",
      delete: "刪除",
      move: "移動",
      search: "搜尋",
      execute: "執行",
      think: "計畫",
      fetch: "網頁",
      switch_mode: "切換模式",
      other: "工具",
      mcp: "MCP",
      agent: "子代理",
    },
    agentActions: {
      spawn: "啟動",
      message: "傳送訊息",
      wait: "等待",
      interrupt: "中斷",
      complete: "已完成",
      other: "活動",
    },
    exitCode: (code) => `結束代碼 ${code}`,
    worked: (duration) => `用時 ${duration}`,
    filesChanged: (count) => `已修改 ${count} 個檔案`,
    recordedEdits: "已記錄的編輯",
    partialFileHistory: "部分記錄",
    showMoreFiles: (count) => `顯示另外 ${count} 個檔案`,
    showFewerFiles: "收合檔案清單",
    showDiff: "查看差異",
    hideDiff: "收起差異",
    showDetails: "展開詳情",
    hideDetails: "收起詳情",
    input: "輸入",
    output: "輸出",
    previewTruncated: "預覽已截斷",
    detailTrimmed: "部分內容已截斷",
    added: (count) => `新增 ${count} 行`,
    removed: (count) => `刪除 ${count} 行`,
    units: { hour: " 小時", minute: " 分", second: " 秒", separator: " " },
    speech: { colon: "：", separator: "，" },
  },
  "en-US": {
    kinds: {
      read: "Read",
      edit: "Edit",
      add: "Create",
      delete: "Delete",
      move: "Move",
      search: "Search",
      execute: "Run",
      think: "Plan",
      fetch: "Web",
      switch_mode: "Mode",
      other: "Tool",
      mcp: "MCP",
      agent: "Agent",
    },
    agentActions: {
      spawn: "start",
      message: "message",
      wait: "wait",
      interrupt: "interrupt",
      complete: "done",
      other: "activity",
    },
    exitCode: (code) => `exit ${code}`,
    worked: (duration) => `Worked ${duration}`,
    filesChanged: (count) => (count === 1 ? "Edited 1 file" : `Edited ${count} files`),
    recordedEdits: "Recorded edits",
    partialFileHistory: "Partial history",
    showMoreFiles: (count) => (count === 1 ? "Show 1 more file" : `Show ${count} more files`),
    showFewerFiles: "Show fewer files",
    showDiff: "Show diff",
    hideDiff: "Hide diff",
    showDetails: "Show details",
    hideDetails: "Hide details",
    input: "Input",
    output: "Output",
    previewTruncated: "Preview truncated",
    detailTrimmed: "Some content was truncated",
    added: (count) => (count === 1 ? "1 line added" : `${count} lines added`),
    removed: (count) => (count === 1 ? "1 line removed" : `${count} lines removed`),
    units: { hour: "h", minute: "m", second: "s", separator: " " },
    speech: { colon: ": ", separator: ", " },
  },
  "ja-JP": {
    kinds: {
      read: "読み取り",
      edit: "編集",
      add: "作成",
      delete: "削除",
      move: "移動",
      search: "検索",
      execute: "実行",
      think: "計画",
      fetch: "Web",
      switch_mode: "モード切替",
      other: "ツール",
      mcp: "MCP",
      agent: "サブエージェント",
    },
    agentActions: {
      spawn: "開始",
      message: "メッセージ",
      wait: "待機",
      interrupt: "中断",
      complete: "完了",
      other: "アクティビティ",
    },
    exitCode: (code) => `終了コード ${code}`,
    worked: (duration) => `所要時間 ${duration}`,
    filesChanged: (count) => `${count} 件のファイルを編集`,
    recordedEdits: "記録された編集",
    partialFileHistory: "一部の履歴",
    showMoreFiles: (count) => `残り ${count} 件のファイルを表示`,
    showFewerFiles: "ファイル一覧を折りたたむ",
    showDiff: "差分を表示",
    hideDiff: "差分を閉じる",
    showDetails: "詳細を表示",
    hideDetails: "詳細を閉じる",
    input: "入力",
    output: "出力",
    previewTruncated: "プレビューは切り詰められています",
    detailTrimmed: "一部の内容は切り詰められています",
    added: (count) => `${count} 行追加`,
    removed: (count) => `${count} 行削除`,
    units: { hour: "時間", minute: "分", second: "秒", separator: "" },
    speech: { colon: "：", separator: "、" },
  },
};

export function toolDetailCopy(locale: string): Copy {
  if (locale === "zh-Hant") return copies["zh-Hant"];
  if (locale.startsWith("zh")) return copies["zh-CN"];
  if (locale.startsWith("ja")) return copies["ja-JP"];
  return copies["en-US"];
}

/** `2 分 7 秒`, `2m 7s`, `2分7秒`; below a second rounds up to one. */
export function formatToolDuration(milliseconds: number, locale: string): string {
  const { units } = toolDetailCopy(locale);
  const total = Math.max(1, Math.round(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const parts: string[] = [];
  if (hours) parts.push(`${hours}${units.hour}`);
  if (minutes) parts.push(`${minutes}${units.minute}`);
  if (seconds && !hours) parts.push(`${seconds}${units.second}`);
  return parts.join(units.separator);
}

const failedStatuses = new Set(["failed", "failure", "error", "errored"]);
const isFailed = (status: string | null | undefined) =>
  failedStatuses.has(status?.trim().toLowerCase() ?? "");

/** A wrapper call whose recorded items are shown in its place; failures stay visible. */
export function isHiddenWrapperTool(event: ToolEventView): boolean {
  return (
    event.kind === "tool-summary" && (event.tool?.children ?? 0) > 0 && !isFailed(event.tool_status)
  );
}

/** The turn duration carried by any item of the turn. */
export function turnDurationOf(events: readonly ToolEventView[]): number | undefined {
  for (const event of events) {
    const duration = event.turn_meta?.duration_ms;
    if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) return duration;
  }
  return undefined;
}

export interface TurnFileChange {
  path: string;
  added: number;
  removed: number;
  previews: string[];
  truncated: boolean;
}
const completedEditStatuses = new Set(["completed", "success", "succeeded"]);

/** Recorded edits of a turn, merged by path in first-seen order. */
export function turnFileChanges(events: readonly ToolEventView[]): TurnFileChange[] {
  const files = new Map<string, TurnFileChange>();
  for (const event of events) {
    // A tool's input can include a proposed diff before its result is recorded.
    if (
      event.kind !== "tool-summary" ||
      !completedEditStatuses.has(event.tool_status?.trim().toLowerCase() ?? "")
    )
      continue;
    for (const entry of event.tool?.content ?? []) {
      if (entry.type !== "diff") continue;
      const file = files.get(entry.path) ?? {
        path: entry.path,
        added: 0,
        removed: 0,
        previews: [],
        truncated: false,
      };
      file.added += entry.added;
      file.removed += entry.removed;
      if (entry.preview) file.previews.push(entry.preview);
      else file.truncated = true;
      if (entry.truncated) file.truncated = true;
      files.set(entry.path, file);
    }
  }
  return [...files.values()];
}

function diffs(tool: ToolDetailView | undefined) {
  return (tool?.content ?? []).filter(
    (entry): entry is Extract<ToolDetailContentView, { type: "diff" }> => entry.type === "diff",
  );
}
function terminalOf(tool: ToolDetailView | undefined) {
  return (tool?.content ?? []).find(
    (entry): entry is Extract<ToolDetailContentView, { type: "terminal" }> =>
      entry.type === "terminal",
  );
}
const counts = (tool: ToolDetailView | undefined) =>
  diffs(tool).reduce(
    (sum, entry) => ({ added: sum.added + entry.added, removed: sum.removed + entry.removed }),
    { added: 0, removed: 0 },
  );

function hasBody(tool: ToolDetailView): boolean {
  return (tool.content ?? []).some((entry) =>
    entry.type === "text"
      ? Boolean(entry.text.trim())
      : entry.type === "terminal"
        ? Boolean(entry.output?.trim() || entry.command?.trim())
        : entry.type === "diff" && Boolean(entry.preview?.trim()),
  );
}

function label(tool: ToolDetailView, copy: Copy): string {
  if (tool.mcp) return copy.kinds.mcp;
  if (tool.agent) return copy.kinds.agent;
  const single = diffs(tool);
  if (tool.kind === "edit" && single.length === 1 && single[0]!.change === "add")
    return copy.kinds.add;
  return copy.kinds[tool.kind] ?? copy.kinds.other;
}
function title(
  event: ToolEventView,
  tool: ToolDetailView,
  copy: Copy,
  unknownTool?: string,
): string {
  if (tool.mcp) return tool.mcp.tool;
  if (tool.agent) {
    const action = copy.agentActions[tool.agent.action] ?? copy.agentActions.other!;
    return [action, tool.agent.name].filter(Boolean).join(" · ");
  }
  if (tool.title) return tool.title;
  if (tool.kind === "execute") {
    const commandLine = terminalOf(tool)
      ?.command?.split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (commandLine) return commandLine;
  }
  const files = diffs(tool);
  if (files.length > 1) return copy.filesChanged(files.length);
  return event.tool_name || unknownTool || copy.kinds.other;
}

/** Spoken form of `Counts`, for names that are composed explicitly. */
const countWords = (added: number, removed: number, copy: Copy) =>
  added || removed ? [copy.added(added), copy.removed(removed)] : [];

function Counts({ added, removed, copy }: { added: number; removed: number; copy: Copy }) {
  if (!added && !removed) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 font-mono tabular-nums">
      <span className="text-emerald-700 dark:text-emerald-300">
        <span aria-hidden="true">+{added}</span>
        <span className="sr-only">
          {copy.speech.separator}
          {copy.added(added)}
        </span>
      </span>
      <span className="text-destructive-text">
        <span aria-hidden="true">-{removed}</span>
        <span className="sr-only">
          {copy.speech.separator}
          {copy.removed(removed)}
        </span>
      </span>
    </span>
  );
}

/** Unified diff lines as plain text spans; `@@` lines separate hunks. */
export function DiffPreview({ text, scroll = true }: { text: string; scroll?: boolean }) {
  return (
    <pre
      className={`rounded-lg border border-border/60 bg-muted/20 py-2 font-mono text-[11px] leading-5 ${scroll ? "max-h-80 overflow-auto" : ""}`}
    >
      {/* As wide as the longest line, so line tints still fill the row when scrolled. */}
      <span className="block w-max min-w-full">
        {text.split("\n").map((line, index) => {
          const tone = line.startsWith("@@")
            ? "text-muted-foreground"
            : line.startsWith("+")
              ? "bg-emerald-500/10 text-emerald-800 dark:text-emerald-200"
              : line.startsWith("-")
                ? "bg-destructive/10 text-destructive-text"
                : "text-foreground";
          return (
            <span key={index} className={`block whitespace-pre px-3 ${tone}`}>
              {line || " "}
            </span>
          );
        })}
      </span>
    </pre>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-[11px] leading-5 text-muted-foreground">{children}</p>;
}

function Chevron({
  open,
  vertical = false,
  syncMotion = false,
}: {
  open: boolean;
  vertical?: boolean;
  syncMotion?: boolean;
}) {
  const rotation = vertical ? (open ? "-rotate-90" : "rotate-90") : open ? "rotate-90" : "";
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className={`ml-auto size-3.5 shrink-0 opacity-60 ${syncMotion ? "session-fold-chevron" : "transition-transform"} ${rotation}`}
    >
      <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

/**
 * The expandable part of a tool row. The row names a non-zero exit code in
 * its summary and passes `showExitCode={false}`.
 */
export function ToolDetailBody({
  tool,
  locale,
  showExitCode = true,
}: {
  tool: ToolDetailView;
  locale: string;
  showExitCode?: boolean;
}) {
  const copy = toolDetailCopy(locale);
  const blocks: ReactNode[] = [];
  (tool.content ?? []).forEach((entry, index) => {
    if (entry.type === "terminal") {
      if (!entry.command && !entry.output) return;
      blocks.push(
        <div key={index} className="space-y-1">
          {entry.truncated && <Note>{copy.previewTruncated}</Note>}
          <pre className="whitespace-pre-wrap break-words rounded-xl border border-border/70 bg-foreground/[0.03] px-3 py-2.5 font-mono text-[11.5px] leading-5 text-foreground">
            {entry.command ? `$ ${entry.command}\n` : ""}
            {entry.output ?? ""}
          </pre>
          {showExitCode && typeof entry.exit_code === "number" && entry.exit_code !== 0 && (
            <Note>{copy.exitCode(entry.exit_code)}</Note>
          )}
        </div>,
      );
    } else if (entry.type === "diff") {
      blocks.push(
        <div key={index} className="space-y-1">
          <p className="flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground">
            <span className="min-w-0 truncate font-mono text-foreground">
              {entry.move_path ? `${entry.path} → ${entry.move_path}` : entry.path}
            </span>
            <Counts added={entry.added} removed={entry.removed} copy={copy} />
          </p>
          {entry.truncated && <Note>{copy.previewTruncated}</Note>}
          {entry.preview ? <DiffPreview text={entry.preview} scroll={false} /> : null}
        </div>,
      );
    } else if (entry.type === "text" && entry.text.trim()) {
      blocks.push(
        <div key={index} className="space-y-1">
          {entry.label && (
            <p className="text-[11px] text-muted-foreground">
              {entry.label === "input" ? copy.input : copy.output}
            </p>
          )}
          {entry.truncated && <Note>{copy.previewTruncated}</Note>}
          <pre className="whitespace-pre-wrap break-words rounded-xl border border-border/70 bg-foreground/[0.03] px-3 py-2.5 font-mono text-[11.5px] leading-5 text-foreground">
            {entry.text}
          </pre>
        </div>,
      );
    }
  });
  if (!blocks.length) return null;
  return (
    <div
      data-tool-detail-scroll=""
      className="max-h-[12.5rem] space-y-2 overflow-auto overscroll-contain rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      tabIndex={0}
    >
      {tool.truncated && <Note>{copy.detailTrimmed}</Note>}
      {blocks}
    </div>
  );
}

function RawToolParameters({
  tool,
  label,
  locale,
}: {
  tool: ToolDetailView;
  label: string;
  locale: string;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  return (
    <div className="mt-2 space-y-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        className="rounded-sm text-xs text-muted-foreground underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
        onClick={() => setOpen((value) => !value)}
      >
        {label}
      </button>
      <FoldRegion open={open} id={bodyId}>
        <ToolDetailBody tool={tool} locale={locale} />
      </FoldRegion>
    </div>
  );
}

/**
 * One tool row with an optional inline body. Failed rows with details start
 * expanded, like failed processes.
 */
export function ToolDetailRow({
  event,
  locale,
  statusLabel,
  unknownTool,
}: {
  event: ToolEventView;
  locale: string;
  statusLabel: string;
  unknownTool?: string;
}) {
  const copy = toolDetailCopy(locale);
  const nativeMcp = event.tool_name?.match(/^mcp__(.+?)__(.+)$/);
  const mcp = event.tool?.mcp ?? (nativeMcp && { server: nativeMcp[1]!, tool: nativeMcp[2]! });
  const tool: ToolDetailView = {
    ...(event.tool ?? {
      kind: "other",
      content: event.content?.trim()
        ? [{ type: "text", text: event.content, truncated: event.truncated }]
        : [],
    }),
    ...(mcp && { mcp }),
  };
  const failed = isFailed(event.tool_status);
  const rawParameters = event[toolRawParameters];
  const expandable = hasBody(tool) || !!rawParameters;
  const clippedWithoutPreview =
    !expandable &&
    (tool.truncated || event.truncated || tool.content?.some((entry) => entry.truncated));
  const [open, setOpen] = useState(failed && expandable);
  const bodyId = useId();
  const terminal = terminalOf(tool);
  const exitCode =
    typeof terminal?.exit_code === "number" && terminal.exit_code !== 0
      ? terminal.exit_code
      : undefined;
  const changed = counts(tool);
  const text = title(event, tool, copy, unknownTool);
  const kind = event.tool || mcp ? label(tool, copy) : undefined;
  const showStatus =
    !!statusLabel && (!event.tool || event.tool_status?.toLowerCase() !== "completed");
  const monospace = tool.kind === "execute" || (!tool.mcp && !tool.agent && Boolean(tool.title));
  const duration =
    typeof event.duration_ms === "number" && event.duration_ms >= 1000
      ? formatToolDuration(event.duration_ms, locale)
      : undefined;
  // Composed explicitly so the parts stay separated whatever the layout does.
  const name = [
    [kind, text].filter(Boolean).join(" "),
    ...countWords(changed.added, changed.removed, copy),
    showStatus ? statusLabel : "",
    exitCode !== undefined ? copy.exitCode(exitCode) : "",
    duration ?? "",
  ]
    .filter(Boolean)
    .join(copy.speech.separator);
  const summary = (
    <>
      {kind ? (
        <span className="shrink-0 font-medium text-muted-foreground">{kind}</span>
      ) : (
        <Wrench aria-hidden="true" className="size-3.5 shrink-0" />
      )}
      <span
        className={`min-w-0 truncate text-foreground ${monospace ? "font-mono text-[11.5px]" : ""}`}
        title={mcp ? undefined : text}
      >
        {text}
      </span>
      <Counts added={changed.added} removed={changed.removed} copy={copy} />
      {showStatus && (
        <span
          className={`shrink-0 ${
            failed
              ? "rounded-md bg-destructive/10 px-1.5 py-0.5 text-[11px] font-medium text-destructive-text"
              : ""
          }`}
        >
          {statusLabel}
        </span>
      )}
      {exitCode !== undefined && (
        <span className="shrink-0 rounded-md bg-destructive/10 px-1.5 py-0.5 font-mono text-[11px] text-destructive-text">
          {copy.exitCode(exitCode)}
        </span>
      )}
      {duration && <span className="shrink-0 text-[11px] tabular-nums">{duration}</span>}
    </>
  );
  const rowClass =
    "flex h-auto min-h-8 w-full min-w-0 items-center gap-2 rounded-lg border border-transparent px-2.5 py-1.5 text-left text-xs font-normal text-muted-foreground";
  const stateTone = failed
    ? "border-destructive/25 bg-destructive/[0.04] hover:bg-destructive/[0.08]"
    : open
      ? "border-border/70 bg-foreground/[0.03] text-foreground hover:bg-foreground/[0.05]"
      : "hover:border-border/60 hover:bg-foreground/[0.035] hover:text-foreground";
  return (
    <div data-event-id={event.id} data-tool-kind={tool.kind} className="min-w-0">
      {expandable ? (
        <button
          type="button"
          aria-expanded={open}
          title={mcp?.server}
          aria-controls={bodyId}
          aria-label={`${open ? copy.hideDetails : copy.showDetails}${copy.speech.colon}${name}`}
          className={`${rowClass} transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${stateTone}`}
          onClick={() => setOpen((value) => !value)}
        >
          {summary}
          <Chevron open={open} syncMotion />
        </button>
      ) : (
        <div
          className={`${rowClass} ${failed ? "border-destructive/25 bg-destructive/[0.04]" : ""}`}
          title={mcp?.server}
        >
          {summary}
          {clippedWithoutPreview && <span className="shrink-0">{copy.detailTrimmed}</span>}
        </div>
      )}
      {expandable && (
        <FoldRegion open={open} id={bodyId}>
          <div className="mb-1.5 ml-2.5 mt-1.5 border-l-2 border-border/70 pl-3">
            {rawParameters ? (
              <>
                <p className="text-xs text-foreground">{event.content}</p>
                {hasBody(rawParameters.tool) && (
                  <RawToolParameters
                    tool={rawParameters.tool}
                    locale={locale}
                    label={rawParameters.label}
                  />
                )}
              </>
            ) : (
              <ToolDetailBody tool={tool} locale={locale} showExitCode={exitCode === undefined} />
            )}
          </div>
        </FoldRegion>
      )}
    </div>
  );
}

const visibleTurnFileCount = 3;

/** Recorded file edits of one turn, with a bounded initial list and inline previews. */
export function TurnFileChanges({
  events,
  locale,
  partial = false,
}: {
  events: readonly ToolEventView[];
  locale: string;
  partial?: boolean;
}) {
  const copy = toolDetailCopy(locale);
  const files = turnFileChanges(events);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [showAll, setShowAll] = useState(false);
  const prefix = useId();
  if (!files.length) return null;
  const listId = `${prefix}-files`;
  const remaining = files.length - visibleTurnFileCount;
  const visibleFiles = showAll ? files : files.slice(0, visibleTurnFileCount);
  const total = files.reduce(
    (sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }),
    { added: 0, removed: 0 },
  );
  return (
    <section
      data-turn-file-changes=""
      className="mt-3 overflow-hidden rounded-xl border border-border/80 bg-card text-xs shadow-xs"
    >
      <div className="space-y-0.5 border-b border-border/60 bg-foreground/[0.025] px-3 py-2.5">
        <h4 className="flex flex-wrap items-center gap-x-2 font-medium text-foreground">
          <span>{copy.filesChanged(files.length)}</span>
          <Counts added={total.added} removed={total.removed} copy={copy} />
        </h4>
        <p className="text-[11px] text-muted-foreground">
          {copy.recordedEdits}
          {partial && ` · ${copy.partialFileHistory}`}
        </p>
      </div>
      <ul id={listId} className="divide-y divide-border/60">
        {visibleFiles.map((file, index) => {
          const expanded = open[file.path] === true;
          const id = `${prefix}-${index}`;
          const viewable = file.previews.length > 0;
          const content = (
            <>
              <span
                className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground"
                title={file.path}
              >
                {file.path}
              </span>
              <Counts added={file.added} removed={file.removed} copy={copy} />
            </>
          );
          const rowClass = "flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left";
          return (
            <li key={file.path}>
              {viewable ? (
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={id}
                  aria-label={`${expanded ? copy.hideDiff : copy.showDiff}${copy.speech.colon}${[
                    file.path,
                    ...countWords(file.added, file.removed, copy),
                  ].join(copy.speech.separator)}`}
                  className={`${rowClass} text-muted-foreground transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring`}
                  onClick={() => setOpen((value) => ({ ...value, [file.path]: !expanded }))}
                >
                  {content}
                  <Chevron open={expanded} />
                </button>
              ) : (
                <div className={`${rowClass} text-muted-foreground`}>{content}</div>
              )}
              {viewable && expanded && (
                <div id={id} className="space-y-1 px-3 pb-3">
                  <DiffPreview text={file.previews.join("\n")} />
                  {file.truncated && <Note>{copy.previewTruncated}</Note>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {remaining > 0 && (
        <button
          type="button"
          aria-expanded={showAll}
          aria-controls={listId}
          className="flex w-full items-center gap-2 border-t border-border/60 px-3 py-2 text-left text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => setShowAll((value) => !value)}
        >
          {showAll ? copy.showFewerFiles : copy.showMoreFiles(remaining)}
          <Chevron open={showAll} vertical />
        </button>
      )}
    </section>
  );
}
