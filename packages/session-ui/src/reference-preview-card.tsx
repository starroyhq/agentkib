import type { HistoryRecordKind } from "@agentkib/web-client";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  CornerUpLeft,
  MessagesSquare,
  Quote,
} from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { referencePreviewCopy, referenceRecordKindLabel } from "./reference-preview-copy";
import {
  REFERENCE_COLLAPSE_LINES,
  REFERENCE_HOVER_CLOSE_DELAY_MS,
  REFERENCE_HOVER_OPEN_DELAY_MS,
  REFERENCE_NESTED_FOLD_DEPTH,
  measureReferenceBody,
  resolveHistoryReferenceOrigin,
  resolveQuoteSourceResult,
  type ParsedCrossSessionReference,
  type QuoteSourceCandidate,
  type QuoteSourceResolution,
  type ReferenceBodyMetrics,
  type ReferencePreviewKind,
} from "./reference-preview-model";
import { useOptionalSessionPlatform } from "./session-platform";
import "./reference-preview.css";

export interface ReferencePreviewContextValue {
  enabled: boolean;
  locale?: string;
  currentSessionId?: string;
  currentEventId?: string;
  candidates?: readonly QuoteSourceCandidate[];
  eventOrder?: ReadonlyMap<string, number>;
  onJumpToEvent?: (eventId: string) => void;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  agentMark?: (agent: string) => ReactNode;
}

const ReferencePreviewContext = createContext<ReferencePreviewContextValue | null>(null);
const ReferenceCurrentEventContext = createContext<string | undefined>(undefined);
const ReferenceJumpHighlightContext = createContext<string | null>(null);

export function ReferencePreviewProvider({
  value,
  children,
}: {
  value: ReferencePreviewContextValue;
  children: ReactNode;
}) {
  return <ReferencePreviewContext value={value}>{children}</ReferencePreviewContext>;
}

export function ReferenceCurrentEventProvider({
  eventId,
  children,
}: {
  eventId?: string;
  children: ReactNode;
}) {
  return <ReferenceCurrentEventContext value={eventId}>{children}</ReferenceCurrentEventContext>;
}

export function ReferenceJumpHighlightProvider({
  highlightedEventId,
  children,
}: {
  highlightedEventId: string | null;
  children: ReactNode;
}) {
  return (
    <ReferenceJumpHighlightContext value={highlightedEventId}>
      {children}
    </ReferenceJumpHighlightContext>
  );
}

export function useReferenceJumpHighlighted(eventId: string): boolean {
  return useContext(ReferenceJumpHighlightContext) === eventId;
}

export function useReferencePreviewContext(): ReferencePreviewContextValue | null {
  return useContext(ReferencePreviewContext);
}

export interface ReferencePreviewCardProps {
  kind: ReferencePreviewKind;
  depth?: number;
  locale?: string;
  author?: string;
  timestampLabel?: string;
  sessionTitle?: string | null;
  agent?: string;
  recordKind?: HistoryRecordKind;
  toolName?: string;
  sourceSessionId?: string;
  currentSessionId?: string;
  sourceEventId?: string;
  bodyText: string;
  metrics?: ReferenceBodyMetrics;
  onJumpToEvent?: (eventId: string) => void;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  agentMark?: (agent: string) => ReactNode;
  children: ReactNode;
}

export function ReferencePreviewCard({
  kind,
  depth = 1,
  locale,
  author,
  timestampLabel,
  sessionTitle,
  agent,
  recordKind,
  toolName,
  sourceSessionId,
  currentSessionId,
  sourceEventId,
  bodyText,
  metrics: providedMetrics,
  onJumpToEvent: directJumpToEvent,
  onOpenSession: directOpenSession,
  agentMark: directAgentMark,
  children,
}: ReferencePreviewCardProps) {
  const context = useReferencePreviewContext();
  const scopedEventId = useContext(ReferenceCurrentEventContext);
  const currentEventId = context?.currentEventId ?? scopedEventId;
  const platform = useOptionalSessionPlatform();
  const effectiveLocale = locale ?? context?.locale ?? "en-US";
  const copy = referencePreviewCopy(effectiveLocale);
  const bodyId = useId();
  const cardRef = useRef<HTMLElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [nestedExpanded, setNestedExpanded] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [hoverPlacement, setHoverPlacement] = useState<"above" | "below">("above");
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(hoverTimerRef.current), []);

  const metrics = useMemo(
    () => providedMetrics ?? measureReferenceBody(bodyText),
    [bodyText, providedMetrics],
  );

  const onJumpToEvent = directJumpToEvent ?? context?.onJumpToEvent;
  const onOpenSession = directOpenSession ?? context?.onOpenSession;
  const agentMark = directAgentMark ?? context?.agentMark;

  const quoteResolution = useMemo<QuoteSourceResolution>(() => {
    if (sourceEventId) {
      return { status: "matched", source: { eventId: sourceEventId, role: "assistant" } };
    }
    if (kind !== "quote" || depth !== 1 || !context?.candidates) {
      return { status: "missing", source: null };
    }
    return resolveQuoteSourceResult({
      currentEventId,
      candidates: context.candidates,
      eventOrder: context.eventOrder,
      bodyText,
      author,
      timestampLabel,
    });
  }, [
    author,
    bodyText,
    context?.candidates,
    context?.eventOrder,
    currentEventId,
    depth,
    kind,
    sourceEventId,
    timestampLabel,
  ]);
  const matchedSource = quoteResolution.source;

  const depthTag = depth >= REFERENCE_NESTED_FOLD_DEPTH ? "3+" : String(Math.max(1, depth));
  const collapsible = depth === 1 && metrics.collapsible;
  const collapsed = collapsible && !expanded;

  const clearHoverTimer = () => {
    if (hoverTimerRef.current !== undefined) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = undefined;
    }
  };

  const scheduleHoverOpen = () => {
    if (!collapsed || !bodyText.trim()) return;
    clearHoverTimer();
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = undefined;
      const top = cardRef.current?.getBoundingClientRect().top ?? 0;
      setHoverPlacement(top >= 220 ? "above" : "below");
      setHoverOpen(true);
    }, REFERENCE_HOVER_OPEN_DELAY_MS);
  };

  const scheduleHoverClose = () => {
    clearHoverTimer();
    if (!hoverOpen) return;
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = undefined;
      setHoverOpen(false);
    }, REFERENCE_HOVER_CLOSE_DELAY_MS);
  };

  const closeHoverNow = () => {
    clearHoverTimer();
    setHoverOpen(false);
  };

  useEffect(() => {
    if (!hoverOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        clearHoverTimer();
        setHoverOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hoverOpen]);

  // Keep this hook before depth-specific returns. A reused card can move between
  // nested depths, and changing the hook count would violate React's hook order.
  const normalizedSourceSessionId = sourceSessionId?.trim() || undefined;
  const effectiveCurrentSessionId = currentSessionId ?? context?.currentSessionId;
  const historyOrigin = useMemo(
    () =>
      resolveHistoryReferenceOrigin({
        sourceSessionId: normalizedSourceSessionId,
        currentSessionId: effectiveCurrentSessionId,
      }),
    [effectiveCurrentSessionId, normalizedSourceSessionId],
  );

  // Depth 3+: clamp indentation and collapse by default so deep chains stay legible.
  if (depth >= REFERENCE_NESTED_FOLD_DEPTH) {
    return (
      <blockquote
        className="session-ref-card"
        data-slot="reference-preview"
        data-reference-kind={kind}
        data-reference-depth={depthTag}
        data-nested-collapsed={nestedExpanded ? "false" : "true"}
      >
        <button
          type="button"
          className="session-ref-nested-toggle"
          data-quote-ignore="true"
          aria-expanded={nestedExpanded}
          aria-controls={bodyId}
          aria-label={nestedExpanded ? copy.collapseNested : copy.expandNested(depth)}
          onClick={() => setNestedExpanded((open) => !open)}
        >
          <ChevronRight
            size={13}
            aria-hidden="true"
            className={`session-ref-chevron ${nestedExpanded ? "rotate-90" : ""}`}
          />
          <span>{copy.nestedQuoteLabel(depth)}</span>
          {author && <span className="session-ref-meta">· {author}</span>}
        </button>
        {nestedExpanded && (
          <div id={bodyId} className="session-ref-body">
            {children}
          </div>
        )}
      </blockquote>
    );
  }

  // Depth 2: compact embedded sub-quote strip; only render a micro-header if attributed.
  if (depth === 2) {
    return (
      <blockquote
        className="session-ref-card"
        data-slot="reference-preview"
        data-reference-kind={kind}
        data-reference-depth="2"
      >
        {kind === "quote" && author && (
          <header className="session-ref-header" data-quote-ignore="true">
            <div className="session-ref-header-main">
              <Quote size={12} aria-hidden="true" className="session-ref-icon" />
              <span className="session-ref-author" title={author}>
                {author}
              </span>
              {timestampLabel && (
                <span className="session-ref-meta" data-reference-time="">
                  · {timestampLabel}
                </span>
              )}
            </div>
          </header>
        )}
        <div className="session-ref-body">{children}</div>
      </blockquote>
    );
  }

  const displaySessionTitle = sessionTitle?.trim() || copy.untitledSession;
  const agentDisplayName = agent ? (platform?.historySearch.agentName(agent) ?? agent) : undefined;
  const renderedAgentMark = agent ? agentMark?.(agent) : undefined;
  const hasSourceSearchContext = Boolean(context?.candidates !== undefined || directJumpToEvent);
  const canJump = Boolean(matchedSource && onJumpToEvent);
  const showAmbiguousSourceStatus =
    kind === "quote" &&
    !canJump &&
    hasSourceSearchContext &&
    quoteResolution.status === "ambiguous";
  const showMissingSourceStatus =
    kind === "quote" && !canJump && hasSourceSearchContext && quoteResolution.status === "missing";

  const canOpenSourceSession = Boolean(
    kind === "cross-session" &&
    normalizedSourceSessionId &&
    onOpenSession &&
    historyOrigin !== "same-session",
  );
  const historyBadgeLabel =
    historyOrigin === "cross-session"
      ? copy.crossSessionBadge
      : historyOrigin === "same-session"
        ? copy.sameSessionBadge
        : copy.historyBadge;
  const historyBadgeAttr =
    historyOrigin === "cross-session"
      ? "cross-session"
      : historyOrigin === "same-session"
        ? "same-session"
        : "history";
  const historyOriginHint =
    historyOrigin === "cross-session"
      ? copy.crossSessionOriginHint
      : historyOrigin === "same-session"
        ? copy.sameSessionOriginHint
        : copy.historyOriginHint;
  const historyStatusAttr =
    historyOrigin === "cross-session"
      ? "cross-session-external"
      : historyOrigin === "same-session"
        ? "same-session-history"
        : "history-unverified";

  const regionLabel =
    kind === "cross-session"
      ? historyOrigin === "cross-session"
        ? copy.crossSessionRegion(displaySessionTitle)
        : historyOrigin === "same-session"
          ? copy.sameSessionRegion(displaySessionTitle)
          : copy.historyRegion(displaySessionTitle)
      : kind === "quote" && author
        ? copy.quoteRegionBy(author)
        : copy.quoteRegion;

  const header = (
    <header className="session-ref-header" data-reference-header="" data-quote-ignore="true">
      <div className="session-ref-header-main">
        {kind === "cross-session" ? (
          <>
            <span className="session-ref-badge-cross" data-reference-badge={historyBadgeAttr}>
              <MessagesSquare size={11} aria-hidden="true" />
              <span>{historyBadgeLabel}</span>
            </span>
            <span className="session-ref-author" title={displaySessionTitle}>
              {displaySessionTitle}
            </span>
            {agentDisplayName && (
              <span className="session-ref-kind-pill" data-reference-agent={agent}>
                {renderedAgentMark && (
                  <span aria-hidden="true" className="inline-flex size-3.5 items-center">
                    {renderedAgentMark}
                  </span>
                )}
                <span>{agentDisplayName}</span>
              </span>
            )}
            {recordKind && (
              <span className="session-ref-kind-pill" data-reference-record-kind={recordKind}>
                {referenceRecordKindLabel(recordKind, effectiveLocale)}
              </span>
            )}
            {toolName && (
              <span
                className="session-ref-kind-pill session-ref-tool-pill"
                data-reference-tool={toolName}
              >
                {toolName}
              </span>
            )}
          </>
        ) : kind === "quote" && author ? (
          <>
            <Quote size={13} aria-hidden="true" className="session-ref-icon" />
            <span className="session-ref-author" title={author}>
              {author}
            </span>
            {timestampLabel && (
              <span className="session-ref-meta" data-reference-time="">
                · {timestampLabel}
              </span>
            )}
          </>
        ) : (
          <>
            <Quote size={13} aria-hidden="true" className="session-ref-icon" />
            <span className="session-ref-meta" data-reference-source-status="unattributed">
              {copy.unattributed}
            </span>
          </>
        )}
      </div>

      {canJump && matchedSource && onJumpToEvent && (
        <button
          type="button"
          className="session-ref-action"
          data-reference-jump={matchedSource.eventId}
          aria-label={author ? copy.jumpToSourceLabel(author) : copy.jumpToSource}
          onClick={() => onJumpToEvent(matchedSource.eventId)}
        >
          <CornerUpLeft size={12} aria-hidden="true" />
          <span>{copy.jumpToSource}</span>
        </button>
      )}
      {showAmbiguousSourceStatus && (
        <span
          className="session-ref-status"
          data-reference-source-status="ambiguous"
          title={copy.sourceAmbiguousHint}
        >
          {copy.sourceAmbiguous}
        </span>
      )}
      {showMissingSourceStatus && (
        <span
          className="session-ref-status"
          data-reference-source-status="missing"
          title={copy.sourceNotInViewHint}
        >
          {copy.sourceNotInView}
        </span>
      )}
      {canOpenSourceSession && normalizedSourceSessionId && onOpenSession && (
        <button
          type="button"
          className="session-ref-action"
          data-reference-open-session={normalizedSourceSessionId}
          onClick={() => void onOpenSession(normalizedSourceSessionId)}
        >
          <span>{copy.openSourceSession}</span>
          <ArrowUpRight size={12} aria-hidden="true" />
        </button>
      )}
      {kind === "cross-session" && !canOpenSourceSession && (
        <span
          className="session-ref-status"
          data-reference-source-status={historyStatusAttr}
          title={historyOriginHint}
        >
          {historyOriginHint}
        </span>
      )}
    </header>
  );

  const expandLabel =
    metrics.lineCount > REFERENCE_COLLAPSE_LINES
      ? copy.expandQuote(metrics.lineCount)
      : copy.expandQuoteShort;

  const content = (
    <>
      {header}
      <div className="session-ref-body-wrap">
        <div
          id={bodyId}
          className="session-ref-body"
          data-reference-collapsed={collapsed ? "true" : "false"}
        >
          {children}
        </div>
        {collapsed && (
          <div
            aria-hidden="true"
            data-reference-fade="true"
            data-quote-ignore="true"
            className="session-ref-fade"
          />
        )}
      </div>
      {collapsible && (
        <button
          type="button"
          className="session-ref-fold"
          data-quote-ignore="true"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => {
            closeHoverNow();
            setExpanded((current) => !current);
          }}
        >
          <span>{expanded ? copy.collapseQuote : expandLabel}</span>
          <ChevronDown
            size={14}
            aria-hidden="true"
            className="session-ref-chevron"
            data-expanded={expanded ? "true" : "false"}
          />
        </button>
      )}
      {collapsed && hoverOpen && (
        <div
          role="region"
          aria-label={copy.hoverPreviewLabel}
          data-slot="reference-hover-preview"
          data-placement={hoverPlacement}
          data-quote-ignore="true"
          className="session-ref-hover-preview"
          onMouseEnter={clearHoverTimer}
          onMouseLeave={scheduleHoverClose}
        >
          <div className="session-ref-hover-preview-title">{copy.hoverPreviewLabel}</div>
          <p className="session-ref-hover-preview-text">{bodyText}</p>
        </div>
      )}
    </>
  );

  if (kind === "cross-session") {
    return (
      <aside
        ref={(node) => {
          cardRef.current = node;
        }}
        aria-label={regionLabel}
        className="session-ref-card"
        data-slot="reference-preview"
        data-reference-kind="cross-session"
        data-reference-origin={historyOrigin}
        data-reference-depth="1"
        onMouseEnter={scheduleHoverOpen}
        onMouseLeave={scheduleHoverClose}
      >
        {content}
      </aside>
    );
  }

  return (
    <blockquote
      ref={(node) => {
        cardRef.current = node;
      }}
      aria-label={regionLabel}
      className="session-ref-card"
      data-slot="reference-preview"
      data-reference-kind={kind}
      data-reference-depth="1"
      onMouseEnter={scheduleHoverOpen}
      onMouseLeave={scheduleHoverClose}
    >
      {content}
    </blockquote>
  );
}

export function CrossSessionReferenceCard({
  reference,
  locale,
  currentSessionId,
  onOpenSession,
  agentMark,
}: {
  reference: ParsedCrossSessionReference;
  locale?: string;
  currentSessionId?: string;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  agentMark?: (agent: string) => ReactNode;
}) {
  const isToolRecord =
    reference.recordKind === "tool-input" || reference.recordKind === "tool-output";
  const metrics = useMemo(
    () => measureReferenceBody(reference.content, { hasCodeBlock: isToolRecord }),
    [isToolRecord, reference.content],
  );

  return (
    <ReferencePreviewCard
      kind="cross-session"
      depth={1}
      locale={locale}
      sessionTitle={reference.title}
      agent={reference.agent}
      recordKind={reference.recordKind}
      toolName={reference.toolName}
      sourceSessionId={reference.sourceSessionId}
      currentSessionId={currentSessionId}
      bodyText={reference.content}
      metrics={metrics}
      onOpenSession={onOpenSession}
      agentMark={agentMark}
    >
      {isToolRecord ? (
        <pre className="session-ref-cross-code">{reference.content}</pre>
      ) : (
        <p className="session-ref-cross-text">{reference.content}</p>
      )}
    </ReferencePreviewCard>
  );
}
