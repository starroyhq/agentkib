import { ArrowDown, LoaderCircle } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from "react";
import type { ConversationEventPage, Live } from "@agentkib/web-client";
import { readResultAnchor, readStateCopy, type useVisibleReadState } from "./read-state";
import { measureActivityInset } from "./session-activity-dock";
import { LoadingSkeleton } from "./loading-feedback";
import { contextUsageCopyForSurface } from "./context-usage-copy";
import type { ComposerModelLocale } from "./composer-model-copy";
import { presentHistoryPageWarnings } from "./reason-code-presentation";
import { CLAUDE_MISSING_HISTORY_WARNING } from "@agentkib/conversation-state";
import { dshNativeStatusDisplay, sessionContinuationCopy } from "./session-continuation";
import {
  runningTurnLabel,
  sessionTurnStatus,
  type SessionExternalTurn,
  type SessionTurnLive,
} from "./session-turn-status";
import { SessionTranscript, type SessionTranscriptProps } from "./session-transcript";
import { useTranscriptFollow, type TranscriptReadingPositionStore } from "./use-transcript-follow";
import { SessionIndexRail } from "./session-index-rail";
import type { SessionIndexEntry } from "./session-index-source";
import { useUserTodoSourceJump } from "./user-todo/use-user-todo-source-jump";
import { useUserTodos } from "./user-todo/use-user-todos";

type SessionDetailLabels = SessionTranscriptProps["labels"] & {
  loading: string;
  warnings: string;
  earlier: string;
};

export interface SessionDetailProps {
  layout: "desktop" | "web";
  sessionId: string;
  locale: ComposerModelLocale;
  labels: SessionDetailLabels;
  jumpLabel: string;
  sourceJumpEnabled?: boolean;
  viewportRef: RefObject<HTMLElement | null>;
  readingPosition?: TranscriptReadingPositionStore;
  history: {
    page?: ConversationEventPage | null;
    live?:
      | (SessionTurnLive &
          Pick<
            Live,
            | "blockIdentityProjection"
            | "executionMode"
            | "streamText"
            | "streamTextTruncated"
            | "transcriptTurnId"
          >)
      | null;
    observesTerminalQuestions?: boolean;
    turnLive?: SessionTurnLive;
    online?: boolean;
    externalTurn?: SessionExternalTurn | null;
    liveContentVersion?: number;
    pending?: SessionTranscriptProps["pendingMessage"];
    pendingMessagePreviews?: SessionTranscriptProps["pendingMessagePreviews"];
    sendPreviewCorrelation?: SessionTranscriptProps["sendPreviewCorrelation"];
    messageReceiptPhases?: SessionTranscriptProps["messageReceiptPhases"];
    detailTurnId?: string;
    loadingEarlier?: boolean;
    paginationReady?: boolean;
    loadEarlier?: SessionTranscriptProps["onLoadEarlier"];
    onRetryHistory?: () => void;
    imageLoader?: SessionTranscriptProps["imageLoader"];
    readObservation?: ReturnType<typeof useVisibleReadState>;
    eventAddress?: (id: string) => string;
  };
  operations?: ReactNode;
  beforeTranscript?: ReactNode;
  /** Slot A: a state of the whole session, fixed above the transcript. */
  statusBar?: ReactNode;
  composer: ReactNode;
  agentMark?: SessionTranscriptProps["agentMark"];
  onOpenSession?: SessionTranscriptProps["onOpenSession"];
  Transcript?: ComponentType<SessionTranscriptProps>;
}

function terminalStreamRemainder(
  text: string,
  events: ConversationEventPage["events"],
  transcriptTurnId: string,
): string {
  let covered = 0;
  for (const event of events) {
    if (
      event.turn_id !== transcriptTurnId ||
      event.kind !== "agent-message" ||
      event.ephemeral ||
      event.cli_output ||
      !event.content
    )
      continue;
    // The bridge accumulates all text in a turn; its growing suffix can still
    // be ahead of the native transcript.
    if (!text.startsWith(event.content, covered)) {
      if (event.content.startsWith(text.slice(covered))) return "";
      break;
    }
    covered += event.content.length;
    if (covered === text.length) break;
  }
  return text.slice(covered);
}

export function SessionDetail({
  layout,
  sessionId,
  locale,
  labels,
  jumpLabel,
  sourceJumpEnabled,
  viewportRef,
  readingPosition,
  history,
  operations,
  beforeTranscript,
  statusBar,
  composer,
  agentMark,
  onOpenSession,
  Transcript = SessionTranscript,
}: SessionDetailProps) {
  const desktop = layout === "desktop";
  const { page, pending, liveContentVersion, readObservation, loadEarlier } = history;
  const live = history.live?.sessionId === sessionId ? history.live : undefined;
  const turnLive = history.turnLive ?? live;
  const turn =
    history.online === false
      ? undefined
      : sessionTurnStatus(sessionId, turnLive, history.externalTurn);
  const nativeStatus =
    turnLive?.sessionId === sessionId ? dshNativeStatusDisplay(turnLive, locale) : undefined;
  const activeLabel =
    turn?.kind === "running"
      ? nativeStatus?.continuation === "dsh-observed"
        ? nativeStatus.label
        : runningTurnLabel(locale, sessionId, turn)
      : turn?.kind === "starting"
        ? sessionContinuationCopy(locale).starting
        : turn?.kind === "compacting"
          ? contextUsageCopyForSurface(locale, layout).compacting
          : undefined;
  const composerRef = useRef<HTMLDivElement>(null);
  const [composerHeight, setComposerHeight] = useState(0);
  const [index, setIndex] = useState<{
    sessionId: string;
    entries: readonly SessionIndexEntry[];
  }>();
  const onIndexEntries = useCallback(
    (entries: readonly SessionIndexEntry[]) => setIndex({ sessionId, entries }),
    [sessionId],
  );
  const indexJump = useRef<{ sessionId: string; until: number } | undefined>(undefined);
  useLayoutEffect(() => {
    const composer = composerRef.current;
    if (!composer) return;
    // Keep the activity panel above the composer and align the backing with the card.
    function measure() {
      if (!composer) return;
      const bounds = composer.getBoundingClientRect();
      const card = composer.querySelector('[data-slot="session-composer"]');
      const cardTop = card
        ? card.getBoundingClientRect().top - bounds.top
        : parseFloat(getComputedStyle(composer).paddingTop) || 0;
      composer.style.setProperty("--reader-composer-card-top", `${Math.max(0, cardTop)}px`);
      setComposerHeight(Math.ceil(bounds.height));
    }
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(composer);
    return () => observer?.disconnect();
  }, [sessionId]);

  const nativeReply =
    !!live?.turnId &&
    page?.events.some((event) => event.kind === "agent-message" && event.turn_id === live.turnId);
  const liveStreamText =
    !(live?.blockIdentityProjection && live.executionMode === "claude-managed") &&
    live?.status !== "idle" &&
    live?.streamText
      ? live.transcriptTurnId
        ? terminalStreamRemainder(live.streamText, page?.events ?? [], live.transcriptTurnId)
        : nativeReply
          ? undefined
          : live.streamText
      : undefined;
  const todos = useUserTodos();
  const sourceJumpActive = Boolean(
    sourceJumpEnabled && todos?.sourceJump?.turnId && todos.sourceJump.sessionId === sessionId,
  );
  const { awayFromBottom, contentRef, pause, resume } = useTranscriptFollow({
    viewportRef,
    sessionId,
    enabled: true,
    historyReady: Boolean(page && page.events.length > 0),
    sourceJumpActive,
    readingPosition,
    layoutVersion: [
      page?.events,
      liveStreamText,
      liveContentVersion,
      pending,
      activeLabel,
      composerHeight,
    ],
  });

  const readEarlier =
    loadEarlier &&
    (async (turnId?: string) => {
      pause();
      await loadEarlier(turnId);
    });
  const jumpFromIndex = useCallback(() => {
    // Index selection targets an already loaded turn; it must not prefetch.
    indexJump.current = { sessionId, until: performance.now() + 1200 };
    pause();
  }, [pause, sessionId]);
  useUserTodoSourceJump({
    sessionId,
    viewportRef,
    ready: !!(sourceJumpEnabled && page),
    paginationReady: history.paginationReady,
    cursor: page?.next_cursor,
    loadingEarlier: history.loadingEarlier,
    loadEarlier: readEarlier,
    pauseFollow: jumpFromIndex,
  });

  // Auto-load one earlier history batch when the reader scrolls near the top (<= 160px).
  const autoLoadedCursor = useRef<string | undefined>(undefined);
  const autoLoadState = useRef({
    cursor: page?.next_cursor ?? null,
    loading: !!history.loadingEarlier,
    loadEarlier,
    sessionId,
  });
  useLayoutEffect(() => {
    autoLoadState.current = {
      cursor: page?.next_cursor ?? null,
      loading: !!history.loadingEarlier,
      loadEarlier,
      sessionId,
    };
  }, [page?.next_cursor, history.loadingEarlier, loadEarlier, sessionId]);
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    let previousScrollTop = viewport.scrollTop;
    const onScroll = () => {
      const top = viewport.scrollTop;
      const movedUp = top < previousScrollTop - 0.5;
      previousScrollTop = top;
      const {
        cursor,
        loading,
        loadEarlier: load,
        sessionId: currentSessionId,
      } = autoLoadState.current;
      const jump = indexJump.current;
      if (
        !cursor ||
        loading ||
        !load ||
        !movedUp ||
        (jump?.sessionId === currentSessionId && performance.now() < jump.until)
      )
        return;
      if (viewport.scrollHeight <= viewport.clientHeight) return;
      if (top > 160) return;
      const key = `${currentSessionId}:${cursor}`;
      if (autoLoadedCursor.current === key) return;
      autoLoadedCursor.current = key;
      pause();
      void load();
    };
    const finishJump = () => {
      indexJump.current = undefined;
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    viewport.addEventListener("scrollend", finishJump);
    return () => {
      viewport.removeEventListener("scroll", onScroll);
      viewport.removeEventListener("scrollend", finishJump);
    };
  }, [pause, sessionId, viewportRef]);

  const composerArea = (
    <div
      ref={composerRef}
      className="reader-composer relative z-10 shrink-0 px-3 pb-3 pt-2 md:px-6"
    >
      {awayFromBottom && (
        <div
          role={desktop ? undefined : "status"}
          className="pointer-events-none absolute -top-12 inset-x-0 flex justify-center"
        >
          <button
            type="button"
            aria-label={jumpLabel}
            title={jumpLabel}
            className="pointer-events-auto flex size-10 items-center justify-center rounded-full border border-border bg-background p-0 text-muted-foreground shadow-sm transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={resume}
          >
            <ArrowDown size={20} aria-hidden="true" />
          </button>
        </div>
      )}
      <div className="flex flex-col gap-2">{composer}</div>
    </div>
  );

  const currentReadState =
    readObservation?.status === "ready" &&
    readObservation.events &&
    readObservation.readState?.freshness === "current" &&
    readObservation.readState.status !== "unknown" &&
    readObservation.readState;
  const readCopy = readStateCopy(locale);
  const result = currentReadState ? currentReadState.latestResult : undefined;
  const resultAnchor =
    page && result && readResultAnchor(page.events, result, turn?.turnId, history.eventAddress);
  const threadStart =
    currentReadState && !result && currentReadState.firstUnread?.type === "threadStart";
  const pageWarnings = page
    ? presentHistoryPageWarnings(page.warnings, page.events.length > 0, locale)
    : undefined;
  const warningAction = pageWarnings?.items.find(
    (item) => (item.action === "retry" || item.action === "refresh") && item.actionLabel,
  );
  const onlyMissingHistory =
    pageWarnings?.items.length === 1 &&
    pageWarnings.items[0].code === CLAUDE_MISSING_HISTORY_WARNING;
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {operations}
      {statusBar && (
        <div ref={measureActivityInset} className="shrink-0 px-4 pt-3 md:px-8">
          {statusBar}
        </div>
      )}
      <section
        className="reader-scroll relative min-h-0 flex flex-1 flex-col overflow-y-auto overscroll-contain pt-4 [scrollbar-gutter:stable]"
        tabIndex={0}
        ref={viewportRef}
      >
        {page && index?.sessionId === sessionId && index.entries.length >= 3 && (
          <div className="pointer-events-none sticky top-0 z-15 h-0 shrink-0">
            <SessionIndexRail
              key={sessionId}
              entries={index.entries}
              host={{ reader: viewportRef, layout, onNavigate: jumpFromIndex }}
              locale={locale}
              earlierLabel={labels.earlier}
              loadingEarlier={!!history.loadingEarlier}
              onLoadEarlier={page.next_cursor ? readEarlier : undefined}
            />
          </div>
        )}
        {!page ? (
          <LoadingSkeleton
            key={sessionId}
            label={labels.loading}
            layout="conversation"
            className="mx-auto w-full max-w-3xl px-4"
          />
        ) : (
          <div ref={contentRef} className="reader-content min-w-0 shrink-0 px-4 pb-2 md:px-8">
            {beforeTranscript}
            {onlyMissingHistory ? (
              <p role="status" className="mx-auto max-w-3xl py-2 text-xs text-muted-foreground">
                {pageWarnings.items[0].phrase}
              </p>
            ) : pageWarnings && pageWarnings.items.length > 0 ? (
              <aside
                role={pageWarnings.suppressEmptyState ? "alert" : "status"}
                data-history-warnings="true"
                className="mx-auto mb-5 flex max-w-3xl flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/25 bg-amber-500/8 px-3 py-2 text-xs leading-5 text-amber-800 dark:text-amber-300"
              >
                <span className="min-w-0 flex-1">
                  {pageWarnings.items.map((item) => item.phrase).join(" · ")}
                </span>
                {warningAction?.actionLabel && history.onRetryHistory && (
                  <button
                    type="button"
                    className="inline-flex h-6 shrink-0 items-center rounded-md border border-amber-500/35 bg-amber-500/12 px-2.5 text-xs font-medium text-amber-900 transition-colors hover:bg-amber-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-amber-200"
                    onClick={history.onRetryHistory}
                  >
                    {warningAction.actionLabel}
                  </button>
                )}
              </aside>
            ) : null}
            <Transcript
              key={sessionId}
              events={page.events}
              pendingMessage={pending}
              pendingMessagePreviews={history.pendingMessagePreviews}
              sendPreviewCorrelation={history.sendPreviewCorrelation}
              messageReceiptPhases={history.messageReceiptPhases}
              streamText={liveStreamText}
              streamTextTruncated={live?.streamTextTruncated}
              liveTurnId={live?.transcriptTurnId ?? live?.turnId}
              liveQuestions={live?.questions}
              observesTerminalQuestions={history.observesTerminalQuestions}
              activeTurnId={turn?.turnId}
              incomplete={page.warnings.length > 0}
              labels={labels}
              locale={locale}
              imageLoader={history.imageLoader}
              resultMarker={
                result && resultAnchor && !resultAnchor.terminal
                  ? {
                      eventId: resultAnchor.eventId,
                      turnId: resultAnchor.turnId,
                      id: result.id,
                      label: readCopy[result.outcome],
                    }
                  : undefined
              }
              hasEarlier={!!page.next_cursor && !!loadEarlier}
              loadingEarlier={history.loadingEarlier}
              historyDetailTurnId={history.detailTurnId}
              onIndexEntries={onIndexEntries}
              earlierLabel={labels.earlier}
              agentMark={agentMark}
              onOpenSession={onOpenSession}
              onLoadEarlier={readEarlier}
            />
            {currentReadState &&
              !result &&
              !pageWarnings?.suppressEmptyState &&
              (threadStart || (!page.events.length && !turn)) && (
                <p
                  data-read-result="threadStart"
                  className="mx-auto mt-4 w-full max-w-3xl text-xs text-muted-foreground"
                >
                  {!page.events.length ? readCopy.empty : readCopy.manualUnread}
                </p>
              )}
            {activeLabel && (
              <p
                role="status"
                data-session-turn-status={turn?.kind}
                className="mx-auto mt-4 flex w-full max-w-3xl items-center gap-2 text-sm text-muted-foreground"
              >
                <LoaderCircle
                  aria-hidden="true"
                  className="size-4 shrink-0 motion-safe:animate-spin"
                />
                {activeLabel}
              </p>
            )}
          </div>
        )}
      </section>
      {/* A focused composer must not scroll the transcript when Chromium reveals its caret. */}
      {composerArea}
    </div>
  );
}
