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
import { planQuoteDraftEdit } from "./transcript-quote";
import { useTranscriptFollow, type TranscriptReadingPositionStore } from "./use-transcript-follow";
import { SessionIndexRail } from "./session-index-rail";
import { useTopHistoryPaging } from "./use-top-history-paging";
import type { SessionIndexEntry } from "./session-index-source";
import { useUserTodoSourceJump } from "./user-todo/use-user-todo-source-jump";
import { useUserTodos } from "./user-todo/use-user-todos";

type SessionDetailLabels = SessionTranscriptProps["labels"] & {
  loading: string;
  warnings: string;
  earlier: string;
};

const MAIN_COMPOSER_TEXTAREA_SELECTOR =
  '[data-slot="session-composer"] > textarea[data-slot="textarea"]';
const SCROLL_BUTTON_TRANSITION_MS = 150;
const SCROLL_BUTTON_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches)
  );
}

function ScrollToBottomButton({
  visible,
  desktop,
  jumpLabel,
  onResume,
}: {
  visible: boolean;
  desktop: boolean;
  jumpLabel: string;
  onResume: () => void;
}) {
  const [present, setPresent] = useState(visible);
  const wasVisibleRef = useRef(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  if (visible && !present) {
    setPresent(true);
  }

  useLayoutEffect(() => {
    const reduced = prefersReducedMotion();
    if (visible) {
      const entering = !wasVisibleRef.current;
      wasVisibleRef.current = true;
      if (entering && !reduced) {
        buttonRef.current?.animate?.(
          [
            { opacity: 0, transform: "translateY(6px) scale(0.92)" },
            { opacity: 1, transform: "translateY(0) scale(1)" },
          ],
          { duration: SCROLL_BUTTON_TRANSITION_MS, easing: SCROLL_BUTTON_EASING },
        );
      }
      return;
    }

    if (wasVisibleRef.current) {
      wasVisibleRef.current = false;
      if (reduced) {
        setPresent(false);
        return;
      }
      buttonRef.current?.animate?.(
        [
          { opacity: 1, transform: "translateY(0) scale(1)" },
          { opacity: 0, transform: "translateY(6px) scale(0.92)" },
        ],
        { duration: SCROLL_BUTTON_TRANSITION_MS, easing: SCROLL_BUTTON_EASING },
      );
    }
  }, [visible]);

  useEffect(() => {
    if (visible || !present) return;
    if (prefersReducedMotion()) {
      setPresent(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setPresent(false);
    }, SCROLL_BUTTON_TRANSITION_MS);
    return () => window.clearTimeout(timer);
  }, [present, visible]);

  const rendered = visible || (present && !prefersReducedMotion());
  if (!rendered) return null;

  const exiting = !visible;
  return (
    <div
      role={!exiting && !desktop ? "status" : undefined}
      aria-hidden={exiting ? "true" : undefined}
      data-scroll-to-bottom-state={exiting ? "exiting" : "open"}
      className="pointer-events-none absolute -top-12 inset-x-0 flex justify-center"
    >
      <button
        ref={buttonRef}
        type="button"
        aria-label={jumpLabel}
        title={jumpLabel}
        disabled={exiting}
        tabIndex={exiting ? -1 : undefined}
        data-scroll-to-bottom-button=""
        className={`flex size-10 items-center justify-center rounded-full border border-border bg-background p-0 text-muted-foreground shadow-sm transition-[opacity,transform,background-color,color] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
          exiting
            ? "pointer-events-none translate-y-1.5 scale-[0.92] opacity-0"
            : "pointer-events-auto translate-y-0 scale-100 opacity-100 hover:bg-muted hover:text-foreground"
        }`}
        onTransitionEnd={(event) => {
          if (exiting && event.target === event.currentTarget) {
            setPresent(false);
          }
        }}
        onClick={onResume}
      >
        <ArrowDown size={20} aria-hidden="true" />
      </button>
    </div>
  );
}

export interface SessionDetailProps {
  layout: "desktop" | "web";
  sessionId: string;
  locale: ComposerModelLocale;
  labels: SessionDetailLabels;
  jumpLabel: string;
  sourceJumpEnabled?: boolean;
  viewportRef: RefObject<HTMLElement | null>;
  jumpPauseRef?: RefObject<(() => void) | null>;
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
    mediaLoader?: SessionTranscriptProps["mediaLoader"];
    readObservation?: ReturnType<typeof useVisibleReadState>;
    eventAddress?: (id: string) => string;
    unavailable?: ReactNode;
    localCacheOnly?: string;
  };
  operations?: ReactNode;
  beforeTranscript?: ReactNode;
  /** Slot A: a state of the whole session, fixed above the transcript. */
  statusBar?: ReactNode;
  composer: ReactNode;
  agentMark?: SessionTranscriptProps["agentMark"];
  onOpenSession?: SessionTranscriptProps["onOpenSession"];
  Transcript?: ComponentType<SessionTranscriptProps>;
  quote?: {
    agentLabel?: string;
    message: string;
    onChangeMessage: (value: string) => void;
  };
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
  jumpPauseRef,
  readingPosition,
  history,
  operations,
  beforeTranscript,
  statusBar,
  composer,
  agentMark,
  onOpenSession,
  Transcript = SessionTranscript,
  quote,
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
  const [quoteFocusTick, setQuoteFocusTick] = useState(0);
  const quoteRef = useRef(quote);
  const composerInteractedRef = useRef(false);
  const pendingQuoteCaretRef = useRef<{ expected: string; caret: number } | null>(null);
  const applyingQuoteEditRef = useRef(false);
  const quoteInputObservedRef = useRef(false);
  const activeComposerTextarea = useCallback((): HTMLTextAreaElement | null => {
    const container = composerRef.current;
    if (!container) return null;
    const textarea = container.querySelector<HTMLTextAreaElement>(MAIN_COMPOSER_TEXTAREA_SELECTOR);
    if (!textarea || textarea.disabled || textarea.readOnly) return null;
    if (textarea.closest("[hidden], [inert]")) return null;
    return textarea;
  }, []);
  useLayoutEffect(() => {
    quoteRef.current = quote;
  }, [quote]);
  useEffect(() => {
    composerInteractedRef.current = false;
    pendingQuoteCaretRef.current = null;
  }, [sessionId]);
  useLayoutEffect(() => {
    const pending = pendingQuoteCaretRef.current;
    if (!pending || quote?.message !== pending.expected) return;
    pendingQuoteCaretRef.current = null;
    const textarea = activeComposerTextarea();
    if (!textarea) return;
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(pending.caret, pending.caret);
  }, [activeComposerTextarea, quote?.message, quoteFocusTick]);
  const handleTranscriptQuote = useCallback(
    (markdown: string) => {
      const currentQuote = quoteRef.current;
      if (!currentQuote) return;
      const textarea = activeComposerTextarea();
      if (!textarea) return;
      const baseText =
        textarea.value === currentQuote.message ? textarea.value : currentQuote.message;
      const selection = composerInteractedRef.current
        ? {
            start: textarea.selectionStart ?? baseText.length,
            end: textarea.selectionEnd ?? baseText.length,
          }
        : null;
      const plan = planQuoteDraftEdit(baseText, markdown, selection);
      composerInteractedRef.current = true;

      let appliedViaUndoTransaction = false;
      if (
        typeof document !== "undefined" &&
        typeof document.execCommand === "function" &&
        textarea.value === baseText
      ) {
        textarea.focus({ preventScroll: true });
        textarea.setSelectionRange(plan.replaceStart, plan.replaceEnd);
        applyingQuoteEditRef.current = true;
        quoteInputObservedRef.current = false;
        try {
          const ok = document.execCommand("insertText", false, plan.inserted);
          appliedViaUndoTransaction = ok && textarea.value === plan.text;
        } catch {
          appliedViaUndoTransaction = false;
        } finally {
          applyingQuoteEditRef.current = false;
        }
      }

      pendingQuoteCaretRef.current = { expected: plan.text, caret: plan.caret };
      if (appliedViaUndoTransaction) {
        textarea.setSelectionRange(plan.caret, plan.caret);
        if (!quoteInputObservedRef.current) {
          currentQuote.onChangeMessage(plan.text);
        }
      } else {
        currentQuote.onChangeMessage(plan.text);
      }
      setQuoteFocusTick((tick) => tick + 1);
    },
    [activeComposerTextarea],
  );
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
  useLayoutEffect(() => {
    if (!jumpPauseRef) return;
    jumpPauseRef.current = jumpFromIndex;
    return () => {
      if (jumpPauseRef.current === jumpFromIndex) jumpPauseRef.current = null;
    };
  }, [jumpFromIndex, jumpPauseRef]);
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

  useTopHistoryPaging({
    viewportRef,
    sessionKey: sessionId,
    cursor: page?.next_cursor,
    loading: history.loadingEarlier || history.paginationReady === false,
    loadEarlier: readEarlier,
    ignoreScroll: () =>
      sourceJumpActive ||
      (indexJump.current?.sessionId === sessionId && performance.now() < indexJump.current.until),
  });
  useEffect(() => {
    const viewport = viewportRef.current;
    const finishJump = () => {
      indexJump.current = undefined;
    };
    viewport?.addEventListener("scrollend", finishJump);
    return () => viewport?.removeEventListener("scrollend", finishJump);
  }, [viewportRef]);

  const composerArea = (
    <div
      ref={composerRef}
      className="reader-composer relative z-10 shrink-0 px-3 pb-3 pt-2 md:px-6"
      onFocusCapture={(event) => {
        if ((event.target as HTMLElement | null)?.matches?.(MAIN_COMPOSER_TEXTAREA_SELECTOR)) {
          composerInteractedRef.current = true;
        }
      }}
      onSelectCapture={(event) => {
        if ((event.target as HTMLElement | null)?.matches?.(MAIN_COMPOSER_TEXTAREA_SELECTOR)) {
          composerInteractedRef.current = true;
        }
      }}
      onInputCapture={(event) => {
        if ((event.target as HTMLElement | null)?.matches?.(MAIN_COMPOSER_TEXTAREA_SELECTOR)) {
          composerInteractedRef.current = true;
          if (applyingQuoteEditRef.current) {
            quoteInputObservedRef.current = true;
          } else {
            pendingQuoteCaretRef.current = null;
          }
        }
      }}
    >
      <ScrollToBottomButton
        key={sessionId}
        visible={awayFromBottom}
        desktop={desktop}
        jumpLabel={jumpLabel}
        onResume={resume}
      />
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
    ? presentHistoryPageWarnings(
        history.localCacheOnly
          ? page.warnings.filter((warning) => warning !== "history.warning.partial")
          : page.warnings,
        page.events.length > 0,
        locale,
      )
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
            />
          </div>
        )}
        {history.unavailable ? (
          <div className="px-4 pb-2 md:px-8">{history.unavailable}</div>
        ) : !page ? (
          <LoadingSkeleton
            key={sessionId}
            label={labels.loading}
            layout="conversation"
            className="mx-auto w-full max-w-3xl px-4"
          />
        ) : (
          <div ref={contentRef} className="reader-content min-w-0 shrink-0 px-4 pb-2 md:px-8">
            {beforeTranscript}
            {history.localCacheOnly && (
              <p role="status" className="mx-auto max-w-3xl py-2 text-xs text-muted-foreground">
                {history.localCacheOnly}
              </p>
            )}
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
              sessionId={sessionId}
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
              mediaLoader={history.mediaLoader}
              resultMarker={
                result && resultAnchor && !resultAnchor.terminal
                  ? {
                      eventId: resultAnchor.eventId,
                      turnId: resultAnchor.turnId,
                      id: result.id,
                      label: readCopy[result.outcome],
                      hideLabel: result.outcome === "completed",
                    }
                  : undefined
              }
              hasEarlier={!!page.next_cursor}
              canLoadEarlier={!!page.next_cursor && !!loadEarlier}
              loadingEarlier={history.loadingEarlier}
              historyDetailTurnId={history.detailTurnId}
              onIndexEntries={onIndexEntries}
              viewportRef={viewportRef}
              onBeforeJump={jumpFromIndex}
              earlierLabel={labels.earlier}
              agentMark={agentMark}
              onOpenSession={onOpenSession}
              onLoadEarlier={readEarlier}
              quote={
                quote
                  ? {
                      layout,
                      agentLabel: quote.agentLabel,
                      viewportRef,
                      canQuote: () => Boolean(activeComposerTextarea()),
                      onQuote: handleTranscriptQuote,
                    }
                  : undefined
              }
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
