import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  LoaderCircle,
  Paperclip,
  RotateCw,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from "react";
import type { SessionQueueItem, WebClient } from "@agentkib/web-client";
import { useDelayedBusy } from "../../delayed-busy";
import { FoldRegion } from "../../fold-region";
import type { InteractionLocale } from "../../interaction-model";
import { useClipboardFeedback } from "../../message-actions";
import { useSessionPlatform } from "../../session-platform";
import {
  archiveQueueCopy,
  formatArchiveDiscardAria,
  formatArchiveShowMore,
  formatArchiveTraySummary,
} from "./archive-queue-copy";
import type {
  ArchiveDiscardResult,
  ArchiveQueueItemNotice,
  QueueReadSettlement,
} from "./archive-queue-discard";
import {
  ARCHIVE_INITIAL_VISIBLE_COUNT,
  ARCHIVE_PAGE_INCREMENT,
  CONFIRM_TRIGGER_SAFE_MARGIN_PX,
  archivedDisplayPreview,
  confirmRectIntersectsOrigin,
  hasMeasuredGeometry,
  isArchivedQueueItem,
  isWithinOriginTolerance,
  type ArchiveDiscardAvailability,
  type ViewportPoint,
} from "./archive-queue-model";
import { OperationDisclosure, TOUCH_TARGET } from "./operation-layout";
import type { useQueueReadBoundary } from "./queue-read-access";
import { bindQueueAction, queueWriteAllowed, type queueWriteGrant } from "./queue-write-grant";

type WriteGrant = ReturnType<typeof queueWriteGrant>;

type ConfirmBinding = {
  sessionId: string;
  itemId: string;
  readVersion: number;
  writeGrant: WriteGrant;
  origin: ViewportPoint | null;
  openedByPointer: boolean;
};

type FocusRecoveryRequest = {
  sessionId: string;
  removedId: string;
  removedIndex: number;
};

export interface ArchiveQueueTrayProps {
  variant: "inline" | "dialog";
  sessionId: string;
  client: WebClient;
  locale: InteractionLocale;
  items: readonly SessionQueueItem[];
  hasActiveRows: boolean;
  readVersion: number;
  writeGrant: WriteGrant | undefined;
  online: boolean;
  canCopy: boolean;
  isAuthorityRevoked: () => boolean;
  readScope: Pick<ReturnType<typeof useQueueReadBoundary>, "getSnapshot" | "queueReadIsLatest">;
  /** True while the parent queue surface is still mounted on the same session. */
  isHostSessionCurrent: (targetSessionId: string) => boolean;
  revokeArchivedAuthority: () => void;
  getDiscardAvailability: (item: SessionQueueItem) => ArchiveDiscardAvailability;
  /** Checks whether a freshly refreshed item is currently discardable (excluding our own just-finished op). */
  isFreshItemDiscardReady: (item: SessionQueueItem) => boolean;
  onDiscard: (
    item: SessionQueueItem,
    bound: { queuedSubmissionId: string },
  ) => Promise<ArchiveDiscardResult>;
  onRefreshReadOnly: () => Promise<QueueReadSettlement>;
  onConfirmedDiscardRefresh: () => void;
  activeListRef?: RefObject<HTMLElement | null>;
  onRecoverOuterFocus?: () => boolean;
  onSubmittingChange?: (submitting: boolean) => void;
  onReviewPendingChange?: (pending: boolean) => void;
}

/** Shared copy action with 1600ms success check and 4000ms role="alert" failure feedback. */
export function ArchiveCopyButton({
  text,
  locale,
  className,
  showLabel = false,
}: {
  text: string;
  locale: InteractionLocale;
  className?: string;
  showLabel?: boolean;
}) {
  const copy = archiveQueueCopy[locale];
  const { feedback, copyText } = useClipboardFeedback();
  const copied = feedback === "copied";
  const failed = feedback === "failed";
  const label = copied ? copy.archiveCopied : copy.archiveCopy;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        aria-label={label}
        title={label}
        data-archive-copy-button=""
        className={`archive-action-btn inline-flex items-center justify-center gap-1 rounded-md px-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring ${TOUCH_TARGET} ${showLabel ? "h-7 px-2" : "size-7 @min-[460px]:size-8"} ${className ?? ""}`}
        onClick={() => void copyText(text)}
      >
        {copied ? (
          <Check
            size={14}
            aria-hidden="true"
            className="shrink-0 text-emerald-600 dark:text-emerald-400"
          />
        ) : (
          <Copy size={14} aria-hidden="true" className="shrink-0" />
        )}
        {showLabel && <span>{label}</span>}
      </button>
      {copied && !showLabel && (
        <span role="status" className="sr-only">
          {copy.archiveCopied}
        </span>
      )}
      {failed && (
        <span
          role="alert"
          data-archive-copy-alert=""
          className="archive-copy-alert text-[11px] leading-snug font-medium"
        >
          {copy.archiveCopyFailed}
        </span>
      )}
    </span>
  );
}

function textOverflows(element: HTMLElement | null) {
  return !!element && element.scrollHeight > element.clientHeight;
}

function useArchivePreviewOverflow(
  ref: RefObject<HTMLElement | null>,
  text: string,
  expanded: boolean,
) {
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || expanded) return;
    const measure = () => setClipped(textOverflows(element));
    measure();
    const observer =
      typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    document.fonts?.addEventListener("loadingdone", measure);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      document.fonts?.removeEventListener("loadingdone", measure);
      window.removeEventListener("resize", measure);
    };
  }, [ref, text, expanded]);
  return clipped;
}

function ArchiveRowText({
  item,
  locale,
  sharedHeadline,
  expanded,
  onToggle,
}: {
  item: SessionQueueItem;
  locale: InteractionLocale;
  sharedHeadline: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const copy = archiveQueueCopy[locale];
  const text = item.text ?? "";
  const preview = archivedDisplayPreview(text);
  const ref = useRef<HTMLDivElement>(null);
  const clipped = useArchivePreviewOverflow(ref, text, expanded);
  const canToggle = expanded || sharedHeadline || preview.expandable || clipped;
  if (!preview.trimmed) {
    return (
      <p className="archive-muted-text text-xs italic" title={item.id}>
        {copy.archiveEmptyText}
      </p>
    );
  }
  return (
    <>
      <div
        ref={ref}
        className={`archive-fg-text whitespace-pre-wrap break-words select-text text-xs leading-relaxed ${expanded ? "max-h-48 overflow-y-auto" : "line-clamp-2"}`}
        onClick={() => {
          if (canToggle && !document.getSelection()?.toString()) onToggle();
        }}
      >
        {text}
      </div>
      {canToggle && (
        <button
          type="button"
          aria-expanded={expanded}
          className={`archive-text-toggle mt-1 text-[11px] font-medium underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring ${TOUCH_TARGET}`}
          onClick={onToggle}
        >
          {expanded ? copy.archiveCollapseText : copy.archiveExpandText}
        </button>
      )}
    </>
  );
}

function ArchiveDiscardConfirmPanel({
  item,
  locale,
  canCopy,
  sharedHeadline,
  origin,
  openedByPointer,
  submitting,
  scrollContainerRef,
  onConfirm,
  onCancel,
}: {
  item: SessionQueueItem;
  locale: InteractionLocale;
  canCopy: boolean;
  sharedHeadline: boolean;
  origin: ViewportPoint | null;
  openedByPointer: boolean;
  submitting: boolean;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const copy = archiveQueueCopy[locale];
  const titleId = useId();
  const [fullTextOpen, setFullTextOpen] = useState(false);
  const [layoutFlipped, setLayoutFlipped] = useState(false);
  const [settled, setSettled] = useState(false);
  const [geometryBlocked, setGeometryBlocked] = useState(false);

  const panelRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const confirmButtonRef = useRef<HTMLButtonElement>(null);

  const settledRef = useRef(false);
  const flippedRef = useRef(false);
  const pointerLeftOriginRef = useRef(false);
  const userScrolledRef = useRef(false);
  const pointerDownAfterSettleRef = useRef<{ pointerId: number } | null>(null);
  const pointerSequenceReadyRef = useRef(false);
  const blockedRepeatKeyRef = useRef(false);
  const rafRef = useRef<number | null>(null);

  const showSpinner = useDelayedBusy(submitting, 300);
  const showLongWaitProgress = useDelayedBusy(submitting, 3000);
  const text = item.text ?? "";
  const { trimmed, expandable } = archivedDisplayPreview(text);
  const previewRef = useRef<HTMLParagraphElement>(null);
  const clipped = useArchivePreviewOverflow(previewRef, text, fullTextOpen);
  const mustReveal = sharedHeadline || expandable || clipped;

  const scheduleSettle = useCallback(() => {
    settledRef.current = false;
    setSettled(false);
    pointerDownAfterSettleRef.current = null;
    pointerSequenceReadyRef.current = false;
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      const rect = confirmButtonRef.current?.getBoundingClientRect();
      const overlaps =
        hasMeasuredGeometry(rect) &&
        confirmRectIntersectsOrigin(rect!, origin, CONFIRM_TRIGGER_SAFE_MARGIN_PX);
      if (overlaps && !flippedRef.current) {
        flippedRef.current = true;
        setLayoutFlipped(true);
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = null;
          const nextRect = confirmButtonRef.current?.getBoundingClientRect();
          const stillOverlaps =
            hasMeasuredGeometry(nextRect) &&
            confirmRectIntersectsOrigin(nextRect!, origin, CONFIRM_TRIGGER_SAFE_MARGIN_PX);
          setGeometryBlocked(stillOverlaps);
          settledRef.current = true;
          setSettled(true);
        });
        return;
      }
      setGeometryBlocked(overlaps);
      settledRef.current = true;
      setSettled(true);
    });
  }, [origin]);

  useLayoutEffect(() => {
    scheduleSettle();
  }, [fullTextOpen, mustReveal, scheduleSettle]);

  // Guardrail 4: default focus lands on Cancel.
  useLayoutEffect(() => {
    cancelButtonRef.current?.focus();
  }, []);

  // Guardrail 1: ensure visibility with block: "nearest" when clipped, then stabilize & measure.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const scroller = scrollContainerRef.current;
    if (panel && scroller && typeof panel.scrollIntoView === "function") {
      const panelRect = panel.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      if (
        hasMeasuredGeometry(panelRect) &&
        hasMeasuredGeometry(scrollerRect) &&
        (panelRect.top < scrollerRect.top || panelRect.bottom > scrollerRect.bottom)
      ) {
        panel.scrollIntoView({ block: "nearest" });
      }
    }
    scheduleSettle();
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [scheduleSettle, scrollContainerRef]);

  // Re-measure on scroll / resize / layout shift and track pointer leaving origin or user scroll.
  useEffect(() => {
    const scroller = scrollContainerRef.current;
    const onPointerMove = (event: PointerEvent) => {
      if (!origin) return;
      if (
        !isWithinOriginTolerance(
          { x: event.clientX, y: event.clientY },
          origin,
          CONFIRM_TRIGGER_SAFE_MARGIN_PX,
        )
      ) {
        pointerLeftOriginRef.current = true;
      }
    };
    const onUserScrollIntent = () => {
      userScrolledRef.current = true;
    };
    const onRelayout = () => {
      scheduleSettle();
    };
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("wheel", onUserScrollIntent, { passive: true });
    window.addEventListener("touchmove", onUserScrollIntent, { passive: true });
    window.addEventListener("resize", onRelayout, { passive: true });
    scroller?.addEventListener("scroll", onRelayout, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined" && panelRef.current) {
      observer = new ResizeObserver(() => scheduleSettle());
      observer.observe(panelRef.current);
      if (confirmButtonRef.current) observer.observe(confirmButtonRef.current);
    }
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("wheel", onUserScrollIntent);
      window.removeEventListener("touchmove", onUserScrollIntent);
      window.removeEventListener("resize", onRelayout);
      scroller?.removeEventListener("scroll", onRelayout);
      observer?.disconnect();
    };
  }, [origin, scheduleSettle, scrollContainerRef]);

  const handleConfirmClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (submitting || (!fullTextOpen && (mustReveal || textOverflows(previewRef.current)))) {
      return;
    }
    // Keyboard positive path (detail === 0): only when focus actively moved onto confirm button
    // and non-repeating Enter/Space was used.
    if (event.detail === 0) {
      if (blockedRepeatKeyRef.current) {
        blockedRepeatKeyRef.current = false;
        return;
      }
      if (document.activeElement !== confirmButtonRef.current) return;
      onConfirm();
      return;
    }

    // Pointer path: consume sequence state first so nothing leaks across clicks.
    const seqReady = pointerSequenceReadyRef.current;
    pointerSequenceReadyRef.current = false;
    pointerDownAfterSettleRef.current = null;

    // 1. Reject multi-click unconditionally (no timeout cap).
    if (event.detail >= 2) return;
    // 2. Require layout/scroll settle + fresh pointerdown -> pointerup -> click after settle.
    if (!settledRef.current || !seqReady) return;
    // 3. Hard geometric avoidance re-verified at click time.
    const liveRect = confirmButtonRef.current?.getBoundingClientRect();
    if (
      hasMeasuredGeometry(liveRect) &&
      confirmRectIntersectsOrigin(liveRect!, origin, CONFIRM_TRIGGER_SAFE_MARGIN_PX)
    ) {
      return;
    }
    // 4. Reject stationary origin repeat click when pointer never left origin tolerance nor scrolled.
    if (openedByPointer && origin) {
      const hasClickCoords =
        event.clientX !== 0 || event.clientY !== 0 || hasMeasuredGeometry(liveRect);
      if (
        hasClickCoords &&
        !pointerLeftOriginRef.current &&
        !userScrolledRef.current &&
        isWithinOriginTolerance(
          { x: event.clientX, y: event.clientY },
          origin,
          CONFIRM_TRIGGER_SAFE_MARGIN_PX,
        )
      ) {
        return;
      }
    }
    onConfirm();
  };

  return (
    <div
      ref={panelRef}
      role="group"
      aria-labelledby={titleId}
      data-archive-discard-confirm={item.id}
      data-confirm-settled={settled ? "true" : "false"}
      data-confirm-layout-offset={layoutFlipped ? "flipped" : "default"}
      data-confirm-geometry-blocked={geometryBlocked ? "true" : "false"}
      className="archive-confirm-panel mt-1.5 rounded-lg border px-3 py-2.5 text-xs"
    >
      <p id={titleId} className="font-semibold">
        {copy.archiveDiscardConfirmTitle}
      </p>
      <div className="mt-1.5 flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {trimmed ? (
            <p
              ref={previewRef}
              className={
                fullTextOpen
                  ? "max-h-48 overflow-y-auto whitespace-pre-wrap break-words select-text leading-relaxed"
                  : "line-clamp-2 whitespace-pre-wrap break-words select-text leading-relaxed"
              }
            >
              {text}
            </p>
          ) : (
            <p className="archive-empty-text italic" title={item.id}>
              {copy.archiveEmptyText}
            </p>
          )}
          {(mustReveal || fullTextOpen) && (
            <button
              type="button"
              aria-expanded={fullTextOpen}
              className={`archive-text-toggle mt-1 text-[11px] font-medium underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring ${TOUCH_TARGET}`}
              onClick={() => {
                setFullTextOpen((open) => !open);
                scheduleSettle();
              }}
            >
              {fullTextOpen ? copy.archiveCollapseText : copy.archiveExpandText}
            </button>
          )}
        </div>
        {canCopy && trimmed && <ArchiveCopyButton text={text} locale={locale} showLabel />}
      </div>
      <p className="mt-1.5 leading-relaxed">{copy.archiveDiscardConfirmBody}</p>
      <div
        className={`mt-2.5 flex flex-wrap items-center gap-2 ${
          layoutFlipped ? "flex-row-reverse justify-between" : "justify-start"
        }`}
      >
        <button
          ref={cancelButtonRef}
          type="button"
          disabled={submitting}
          className={`archive-confirm-cancel-btn inline-flex h-8 items-center justify-center rounded-md border px-3 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring ${TOUCH_TARGET}`}
          onClick={() => {
            if (!submitting) onCancel();
          }}
        >
          {copy.archiveDiscardCancel}
        </button>
        <button
          ref={confirmButtonRef}
          type="button"
          disabled={submitting || (mustReveal && !fullTextOpen)}
          aria-busy={showSpinner || undefined}
          aria-label={showSpinner ? copy.archiveDiscarding : copy.archiveDiscardConfirmAction}
          data-archive-discard-confirm-action=""
          className={`archive-confirm-action-btn relative inline-flex h-8 items-center justify-center rounded-md px-3 text-xs font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring ${TOUCH_TARGET}`}
          onPointerDown={(event) => {
            if (submitting || !settledRef.current) {
              pointerDownAfterSettleRef.current = null;
              pointerSequenceReadyRef.current = false;
              return;
            }
            pointerDownAfterSettleRef.current = { pointerId: event.pointerId ?? 0 };
            pointerSequenceReadyRef.current = false;
          }}
          onPointerUp={(event) => {
            if (submitting || !settledRef.current) {
              pointerDownAfterSettleRef.current = null;
              pointerSequenceReadyRef.current = false;
              return;
            }
            const down = pointerDownAfterSettleRef.current;
            pointerSequenceReadyRef.current =
              down !== null && down.pointerId === (event.pointerId ?? 0);
            pointerDownAfterSettleRef.current = null;
          }}
          onPointerCancel={() => {
            pointerDownAfterSettleRef.current = null;
            pointerSequenceReadyRef.current = false;
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              if (event.repeat) {
                event.preventDefault();
                blockedRepeatKeyRef.current = true;
                return;
              }
              blockedRepeatKeyRef.current = false;
            }
          }}
          onKeyUp={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              blockedRepeatKeyRef.current = false;
            }
          }}
          onClick={handleConfirmClick}
        >
          <span className={showSpinner ? "invisible" : undefined}>
            {copy.archiveDiscardConfirmAction}
          </span>
          {showSpinner && (
            <span
              className="absolute inset-0 inline-flex items-center justify-center"
              aria-hidden="true"
            >
              <LoaderCircle size={14} className="archive-discard-spinner animate-spin" />
            </span>
          )}
        </button>
      </div>
      {showLongWaitProgress && (
        <span role="status" className="sr-only">
          {copy.archiveDiscarding}
        </span>
      )}
    </div>
  );
}

export function ArchiveQueueTray({
  variant,
  sessionId,
  client,
  locale,
  items,
  hasActiveRows,
  readVersion,
  writeGrant,
  online,
  canCopy,
  isAuthorityRevoked,
  readScope,
  isHostSessionCurrent,
  revokeArchivedAuthority,
  getDiscardAvailability,
  isFreshItemDiscardReady,
  onDiscard,
  onRefreshReadOnly,
  onConfirmedDiscardRefresh,
  activeListRef,
  onRecoverOuterFocus,
  onSubmittingChange,
  onReviewPendingChange,
}: ArchiveQueueTrayProps) {
  const { notifications } = useSessionPlatform();
  const copy = archiveQueueCopy[locale];
  const archiveListId = useId();

  const [expandedState, setExpandedState] = useState<{ sessionId: string; open: boolean }>({
    sessionId,
    open: false,
  });
  const [visibleCountState, setVisibleCountState] = useState<{ sessionId: string; count: number }>({
    sessionId,
    count: ARCHIVE_INITIAL_VISIBLE_COUNT,
  });
  const [expandedTextState, setExpandedTextState] = useState<{
    sessionId: string;
    ids: ReadonlySet<string>;
  }>({ sessionId, ids: new Set() });
  const [confirmState, setConfirmState] = useState<ConfirmBinding | undefined>();
  const [submittingItemId, setSubmittingItemId] = useState<string | null>(null);
  const [noticeState, setNoticeState] = useState<{
    sessionId: string;
    byId: Readonly<Record<string, ArchiveQueueItemNotice>>;
  }>({ sessionId, byId: {} });
  const [manualRefreshingId, setManualRefreshingId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const activeSessionIdRef = useRef(sessionId);
  activeSessionIdRef.current = sessionId;
  const submitTokenSeqRef = useRef(0);
  const submitLockRef = useRef<{ token: number; sessionId: string; itemId: string } | null>(null);
  const latestFreshReadyRef = useRef(isFreshItemDiscardReady);
  latestFreshReadyRef.current = isFreshItemDiscardReady;
  const onSubmittingChangeRef = useRef(onSubmittingChange);
  onSubmittingChangeRef.current = onSubmittingChange;
  const isHostSessionCurrentRef = useRef(isHostSessionCurrent);
  isHostSessionCurrentRef.current = isHostSessionCurrent;
  const latestReadScope = useRef(readScope);
  latestReadScope.current = readScope;
  const isAuthorityRevokedRef = useRef(isAuthorityRevoked);
  isAuthorityRevokedRef.current = isAuthorityRevoked;
  const onRecoverOuterFocusRef = useRef(onRecoverOuterFocus);
  onRecoverOuterFocusRef.current = onRecoverOuterFocus;

  const trayRootRef = useRef<HTMLDivElement>(null);
  const headerButtonRef = useRef<HTMLButtonElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const discardTriggerRefs = useRef(new Map<string, HTMLButtonElement>());
  const lastFocusedRowRef = useRef<{ sessionId: string; itemId: string; index: number } | null>(
    null,
  );
  const pendingFocusRecoveryRef = useRef<FocusRecoveryRequest | null>(null);
  const previousVisibleIdsRef = useRef<{ sessionId: string; ids: string[] }>({
    sessionId,
    ids: [],
  });

  const recoverOuterFocus = useCallback(() => {
    const activeRow = activeListRef?.current?.querySelector<HTMLElement>("li[tabindex]");
    const activeControl = activeRow?.querySelector<HTMLElement>(
      ':is(button, [tabindex="0"]):not(:disabled):not([aria-disabled="true"])',
    );
    for (const target of [activeControl, activeRow]) {
      if (!target) continue;
      target.focus();
      if (document.activeElement === target) return true;
    }
    if (onRecoverOuterFocusRef.current?.()) return true;
    if (variant === "inline") {
      const composer = document.getElementById("message");
      if (composer instanceof HTMLElement && !composer.hasAttribute("disabled")) {
        composer.focus();
        return document.activeElement === composer;
      }
    }
    return false;
  }, [activeListRef, variant]);

  const expanded = expandedState.sessionId === sessionId ? expandedState.open : false;
  const visibleLimit =
    visibleCountState.sessionId === sessionId
      ? visibleCountState.count
      : ARCHIVE_INITIAL_VISIBLE_COUNT;
  const expandedTextIds =
    expandedTextState.sessionId === sessionId ? expandedTextState.ids : new Set<string>();
  const rowNotices = noticeState.sessionId === sessionId ? noticeState.byId : {};
  const activeConfirm =
    confirmState && confirmState.sessionId === sessionId ? confirmState : undefined;
  const headlineCounts = new Map<string, number>();
  for (const item of items) {
    const { firstLine } = archivedDisplayPreview(item.text);
    if (firstLine) headlineCounts.set(firstLine, (headlineCounts.get(firstLine) ?? 0) + 1);
  }

  const setExpanded = useCallback(
    (nextOpen: boolean) => {
      setExpandedState({ sessionId, open: nextOpen });
      if (!nextOpen && !submitLockRef.current) {
        setConfirmState(undefined);
      }
    },
    [sessionId],
  );

  const setRowNotice = useCallback(
    (itemId: string, notice: ArchiveQueueItemNotice | undefined) => {
      setNoticeState((previous) => {
        const base = previous.sessionId === sessionId ? previous.byId : {};
        if (notice === undefined) {
          if (!(itemId in base)) return previous;
          const next = { ...base };
          delete next[itemId];
          return { sessionId, byId: next };
        }
        return { sessionId, byId: { ...base, [itemId]: notice } };
      });
    },
    [sessionId],
  );

  // Track mount lifetime, recover outer focus when the last archived item unmounts the tray
  // within the same session, and release submit lock cleanly on unmount.
  useLayoutEffect(() => {
    mountedRef.current = true;
    const rootNode = trayRootRef.current;
    return () => {
      mountedRef.current = false;
      const hostSessionId = activeSessionIdRef.current;
      const hadPendingFocus =
        pendingFocusRecoveryRef.current?.sessionId === hostSessionId ||
        lastFocusedRowRef.current?.sessionId === hostSessionId;
      if (
        hadPendingFocus &&
        isHostSessionCurrentRef.current(hostSessionId) &&
        !isAuthorityRevokedRef.current()
      ) {
        const activeEl = document.activeElement;
        if (!activeEl || activeEl === document.body || rootNode?.contains(activeEl)) {
          pendingFocusRecoveryRef.current = null;
          lastFocusedRowRef.current = null;
          recoverOuterFocus();
        }
      }
      if (submitLockRef.current) {
        submitLockRef.current = null;
        onSubmittingChangeRef.current?.(false);
      }
    };
  }, [recoverOuterFocus]);

  // Reset per-session transient state immediately when sessionId changes (Guardrail 4/5/6).
  useLayoutEffect(() => {
    if (submitLockRef.current && submitLockRef.current.sessionId !== sessionId) {
      submitLockRef.current = null;
      setSubmittingItemId(null);
      onSubmittingChangeRef.current?.(false);
    }
    setConfirmState((current) => (current?.sessionId === sessionId ? current : undefined));
    pendingFocusRecoveryRef.current = null;
    lastFocusedRowRef.current = null;
  }, [sessionId]);

  const archivedRevocation = readScope.getSnapshot().archivedRevokedSince;
  useLayoutEffect(() => {
    setNoticeState({ sessionId, byId: {} });
    setManualRefreshingId(null);
    setConfirmState(undefined);
    if (submitLockRef.current) {
      submitLockRef.current = null;
      setSubmittingItemId(null);
      onSubmittingChangeRef.current?.(false);
    }
  }, [readScope, archivedRevocation, sessionId]);

  // Guardrail 5: subscribe to the bound writeGrant so any invalidation immediately cancels
  // Confirming state (while never cancelling an already-in-flight Level 3 submission).
  useEffect(() => {
    if (!activeConfirm) return;
    const boundGrant = activeConfirm.writeGrant;
    const checkGrant = () => {
      if (submitLockRef.current) return;
      if (!boundGrant.isCurrent()) {
        setConfirmState((current) => (current?.writeGrant === boundGrant ? undefined : current));
      }
    };
    checkGrant();
    return boundGrant.subscribe(checkGrant);
  }, [activeConfirm]);

  // Guardrail 5: cancel Confirming on collapse, offline, authority loss, read refresh, or row exit.
  useLayoutEffect(() => {
    if (isAuthorityRevoked()) {
      setConfirmState(undefined);
      if (submitLockRef.current) {
        submitLockRef.current = null;
        setSubmittingItemId(null);
        onSubmittingChangeRef.current?.(false);
      }
      return;
    }
    if (!activeConfirm || submitLockRef.current) return;
    const itemExists = items.some((entry) => entry.id === activeConfirm.itemId);
    if (
      !expanded ||
      !online ||
      !canCopy ||
      activeConfirm.readVersion !== readVersion ||
      activeConfirm.writeGrant !== writeGrant ||
      !writeGrant?.isCurrent() ||
      !itemExists
    ) {
      setConfirmState(undefined);
    }
  }, [
    activeConfirm,
    canCopy,
    expanded,
    isAuthorityRevoked,
    items,
    online,
    readVersion,
    writeGrant,
  ]);

  const visibleItems = items.slice(0, visibleLimit);
  const remainingCount = Math.max(0, items.length - visibleItems.length);

  // Guardrail 4: focus recovery chain when a focused/submitted archived row disappears in the same session.
  useLayoutEffect(() => {
    const prev = previousVisibleIdsRef.current;
    const nextIds = visibleItems.map((entry) => entry.id);
    previousVisibleIdsRef.current = { sessionId, ids: nextIds };

    if (prev.sessionId !== sessionId) return;

    const tracked =
      pendingFocusRecoveryRef.current?.sessionId === sessionId
        ? pendingFocusRecoveryRef.current
        : lastFocusedRowRef.current?.sessionId === sessionId &&
            !nextIds.includes(lastFocusedRowRef.current.itemId)
          ? {
              sessionId,
              removedId: lastFocusedRowRef.current.itemId,
              removedIndex: lastFocusedRowRef.current.index,
            }
          : null;

    if (!tracked || nextIds.includes(tracked.removedId)) return;

    const activeEl = document.activeElement;
    const focusStillHereOrLost =
      !activeEl || activeEl === document.body || trayRootRef.current?.contains(activeEl) === true;
    pendingFocusRecoveryRef.current = null;
    if (lastFocusedRowRef.current?.itemId === tracked.removedId) {
      lastFocusedRowRef.current = null;
    }
    if (!focusStillHereOrLost) return;

    const focusRow = (id: string | undefined) => {
      if (!id) return false;
      const row = rowRefs.current.get(id);
      if (!row) return false;
      const target = row.querySelector<HTMLElement>("button:not(:disabled)") ?? row;
      target.focus();
      return document.activeElement === target;
    };

    // 1. Next visible archived row -> 2. Previous visible archived row
    if (focusRow(nextIds[tracked.removedIndex])) return;
    if (focusRow(nextIds[tracked.removedIndex - 1])) return;
    // 3. Archive tray header toggle button
    if (headerButtonRef.current) {
      headerButtonRef.current.focus();
      if (document.activeElement === headerButtonRef.current) return;
    }
    // 4. First active queue item -> 5. Outer target (composer #message or dialog target)
    recoverOuterFocus();
  }, [recoverOuterFocus, sessionId, visibleItems]);

  const captureReadingVisit = () => {
    const since = readScope.getSnapshot().archivedRevokedSince;
    return () =>
      mountedRef.current &&
      activeSessionIdRef.current === sessionId &&
      latestReadScope.current === readScope &&
      readScope.getSnapshot().archivedRevokedSince === since;
  };

  const openConfirm = (item: SessionQueueItem, event: MouseEvent<HTMLButtonElement>) => {
    if (
      submitLockRef.current ||
      !writeGrant?.isCurrent() ||
      getDiscardAvailability(item) !== "ready"
    ) {
      return;
    }
    const openedByPointer = event.detail >= 1;
    let origin: ViewportPoint | null = null;
    if (openedByPointer) {
      if (event.clientX !== 0 || event.clientY !== 0) {
        origin = { x: event.clientX, y: event.clientY };
      } else {
        const triggerRect = event.currentTarget.getBoundingClientRect();
        if (hasMeasuredGeometry(triggerRect)) {
          origin = {
            x: triggerRect.left + triggerRect.width / 2,
            y: triggerRect.top + triggerRect.height / 2,
          };
        }
      }
    }
    setRowNotice(item.id, undefined);
    setConfirmState({
      sessionId,
      itemId: item.id,
      readVersion,
      writeGrant,
      origin,
      openedByPointer,
    });
  };

  const cancelConfirm = (itemId: string) => {
    if (submitLockRef.current) return;
    setConfirmState(undefined);
    window.requestAnimationFrame(() => {
      if (!mountedRef.current || activeSessionIdRef.current !== sessionId) return;
      discardTriggerRefs.current.get(itemId)?.focus();
    });
  };

  const handleTrayKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || !activeConfirm) return;
    event.stopPropagation();
    event.preventDefault();
    cancelConfirm(activeConfirm.itemId);
  };

  const handleConfirmSubmit = async (item: SessionQueueItem, itemIndex: number) => {
    const binding = activeConfirm;
    if (!binding || binding.itemId !== item.id) return;
    // Guardrail 6: synchronous ref lock prevents re-entry in microtask gaps.
    if (submitLockRef.current) return;
    // Level 2 synchronous check before sending.
    if (isAuthorityRevoked()) {
      revokeArchivedAuthority();
      setConfirmState(undefined);
      return;
    }
    // Guardrail 5: final synchronous isCurrent() + queueWriteAllowed check -> zero requests on failure.
    const bound = bindQueueAction("queue-delete", binding.writeGrant, {
      queuedSubmissionId: binding.itemId,
    }) as { queuedSubmissionId: string } | undefined;
    if (
      !binding.writeGrant.isCurrent() ||
      !bound ||
      !queueWriteAllowed("queue-delete", bound, sessionId, client) ||
      getDiscardAvailability(item) !== "ready"
    ) {
      setConfirmState(undefined);
      return;
    }

    const isOriginalReadingVisit = captureReadingVisit();
    const token = ++submitTokenSeqRef.current;
    submitLockRef.current = { token, sessionId, itemId: item.id };
    setSubmittingItemId(item.id);
    onSubmittingChangeRef.current?.(true);
    pendingFocusRecoveryRef.current = {
      sessionId,
      removedId: item.id,
      removedIndex: itemIndex,
    };

    let result: ArchiveDiscardResult;
    try {
      result = await onDiscard(item, bound);
    } catch {
      result = { outcome: "unconfirmed" };
    }

    if (!isOriginalReadingVisit() || submitLockRef.current?.token !== token) return;

    submitLockRef.current = null;
    setSubmittingItemId(null);
    onSubmittingChangeRef.current?.(false);

    if (result.outcome === "stale") {
      pendingFocusRecoveryRef.current = null;
      return;
    }

    // Priority 2: read authority revocation (highest priority after isolation).
    if (result.outcome === "revoked" || isAuthorityRevoked()) {
      pendingFocusRecoveryRef.current = null;
      revokeArchivedAuthority();
      setConfirmState(undefined);
      setNoticeState({ sessionId, byId: {} });
      return;
    }

    // Priority 3: explicit completed receipt (accepted === true && completed === true).
    if (result.outcome === "completed") {
      setConfirmState(undefined);
      setRowNotice(item.id, undefined);
      notifications.success(copy.archiveDiscardedToast);
      onConfirmedDiscardRefresh();
      return;
    }

    pendingFocusRecoveryRef.current = null;

    // Priority 4: ordinary host 409 with explicit controlOutcome === "not-dispatched" (D-1 B + D-2 B).
    if (result.outcome === "conflict-not-dispatched") {
      setConfirmState(undefined);
      const settlement = await onRefreshReadOnly();
      if (!isOriginalReadingVisit()) return;
      if (settlement.status === "revoked" || isAuthorityRevoked()) {
        revokeArchivedAuthority();
        setNoticeState({ sessionId, byId: {} });
        return;
      }
      if (settlement.status === "stale") return;
      if (settlement.status === "failed") {
        setRowNotice(item.id, "refresh-failed");
        return;
      }
      if (!readScope.queueReadIsLatest(settlement.started)) return;
      const updated = settlement.queue.data.find(
        (entry) => entry.id === item.id && isArchivedQueueItem(entry),
      );
      if (!updated) {
        setRowNotice(item.id, undefined);
        return;
      }
      if (latestFreshReadyRef.current(updated)) {
        setRowNotice(item.id, "conflict");
      } else {
        setRowNotice(item.id, undefined);
      }
      return;
    }

    // Priority 5: unconfirmed / timeout / ambiguous undefined (only while read authority holds).
    setConfirmState(undefined);
    setRowNotice(item.id, "unconfirmed");
  };

  const handleManualRefresh = async (itemId: string) => {
    if (manualRefreshingId !== null || submitLockRef.current) return;
    const isOriginalReadingVisit = captureReadingVisit();
    setManualRefreshingId(itemId);
    const settlement = await onRefreshReadOnly();
    if (!isOriginalReadingVisit()) return;
    setManualRefreshingId(null);
    if (settlement.status === "revoked" || isAuthorityRevoked()) {
      revokeArchivedAuthority();
      setNoticeState({ sessionId, byId: {} });
      return;
    }
    if (settlement.status === "stale") return;
    if (settlement.status === "failed") {
      setRowNotice(itemId, "refresh-failed");
      return;
    }
    setRowNotice(itemId, undefined);
  };

  const reviewNotices = Object.entries(rowNotices).filter(
    ([id, notice]) => notice !== "conflict" && !items.some((item) => item.id === id),
  );
  const needsReview = reviewNotices.length > 0;
  useLayoutEffect(() => {
    onReviewPendingChange?.(needsReview);
    return () => onReviewPendingChange?.(false);
  }, [needsReview, onReviewPendingChange]);

  const renderNotice = (id: string, notice: ArchiveQueueItemNotice) => (
    <div
      key={id}
      role="alert"
      data-archive-item-alert={notice}
      className="archive-row-alert mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs"
    >
      <span>
        {notice === "conflict"
          ? copy.archiveDiscardConflict
          : notice === "refresh-failed"
            ? copy.archiveDiscardRefreshFailed
            : copy.archiveDiscardUnconfirmed}
      </span>
      {notice !== "conflict" && (
        <button
          type="button"
          disabled={manualRefreshingId !== null || submittingItemId !== null}
          className={`archive-refresh-btn inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring ${TOUCH_TARGET}`}
          onClick={() => void handleManualRefresh(id)}
        >
          <RotateCw
            size={12}
            aria-hidden="true"
            className={
              manualRefreshingId === id ? "archive-discard-spinner animate-spin" : undefined
            }
          />
          {copy.archiveRefresh}
        </button>
      )}
    </div>
  );
  const pendingReview = needsReview && (
    <div className="archive-queue-surface px-3 pb-1.5">
      {reviewNotices.map(([id, notice]) => renderNotice(id, notice))}
    </div>
  );
  if (items.length === 0) return pendingReview || null;

  const showOfflineSyncHint =
    (!online || !writeGrant?.isCurrent()) &&
    items.some((item) => getDiscardAvailability(item) === "transient-disabled");
  const singlePureArchived = variant === "inline" && !hasActiveRows && items.length === 1;
  const singleFirstLine = singlePureArchived
    ? archivedDisplayPreview(items[0]?.text).firstLine
    : "";
  const dialogDisclosureTitle =
    locale === "en-US"
      ? `${copy.archiveTrayTitle} (${items.length})`
      : `${copy.archiveTrayTitle}（${items.length}）`;

  const renderExpandedBody = () => (
    <div className="archive-tray-body">
      <div className="archive-tray-banner-bar border-b px-3 py-1.5 text-xs">
        <p className="archive-muted-text leading-snug">{copy.archiveTrayBanner}</p>
        {showOfflineSyncHint && (
          <p
            data-archive-offline-hint=""
            className="archive-muted-text mt-0.5 text-[11px] font-medium"
          >
            {copy.archiveOfflineHint}
          </p>
        )}
      </div>
      <div
        ref={scrollContainerRef}
        data-archive-scroll-list=""
        className="archive-scroll-list overflow-y-auto overscroll-contain"
      >
        <ul
          id={archiveListId}
          aria-label={copy.archiveRegionAria}
          className="archive-items-list divide-y"
        >
          {visibleItems.map((item, itemIndex) => {
            const { trimmed, firstLine } = archivedDisplayPreview(item.text);
            const sharedHeadline = (headlineCounts.get(firstLine) ?? 0) > 1;
            const textExpanded = expandedTextIds.has(item.id);
            const availability = getDiscardAvailability(item);
            const isConfirming = activeConfirm?.itemId === item.id;
            const isSubmittingThis = submittingItemId === item.id;
            const notice = rowNotices[item.id];

            return (
              <li
                key={item.id}
                ref={(node) => {
                  if (node) rowRefs.current.set(item.id, node);
                  else rowRefs.current.delete(item.id);
                }}
                tabIndex={-1}
                data-queue-item-state="archived"
                data-archive-item-id={item.id}
                className="archive-item-row px-3 py-2 outline-none"
                onFocus={() => {
                  lastFocusedRowRef.current = { sessionId, itemId: item.id, index: itemIndex };
                }}
              >
                <div className="flex min-w-0 items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <Archive size={14} aria-hidden="true" className="archive-muted-text shrink-0" />
                    <span className="archive-badge shrink-0 rounded-full border px-2 py-0.5 text-[11px] leading-none font-medium">
                      {copy.archiveBadge}
                    </span>
                    {item.hasAttachments && (
                      <Paperclip
                        size={14}
                        aria-hidden="true"
                        className="archive-muted-text shrink-0"
                      />
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {canCopy && trimmed && (
                      <ArchiveCopyButton text={item.text ?? ""} locale={locale} />
                    )}
                    {availability === "unavailable" ? (
                      <span
                        data-archive-discard-unavailable=""
                        title={copy.archiveDiscardUnavailableDetail}
                        className="archive-muted-text inline-flex items-center px-1.5 text-xs"
                      >
                        {copy.archiveDiscardUnavailable}
                      </span>
                    ) : (
                      <button
                        ref={(node) => {
                          if (node) discardTriggerRefs.current.set(item.id, node);
                          else discardTriggerRefs.current.delete(item.id);
                        }}
                        type="button"
                        data-archive-discard-trigger={item.id}
                        aria-label={formatArchiveDiscardAria(
                          locale,
                          firstLine || copy.archiveEmptyText,
                        )}
                        disabled={availability !== "ready" || submittingItemId !== null}
                        className={`archive-discard-trigger inline-flex h-7 items-center justify-center rounded-md px-2 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring ${TOUCH_TARGET}`}
                        onClick={(event) => openConfirm(item, event)}
                      >
                        {copy.archiveDiscard}
                      </button>
                    )}
                  </div>
                </div>

                <div className="mt-1 min-w-0">
                  <ArchiveRowText
                    item={item}
                    locale={locale}
                    sharedHeadline={sharedHeadline}
                    expanded={textExpanded}
                    onToggle={() =>
                      setExpandedTextState((previous) => {
                        const ids = new Set(previous.sessionId === sessionId ? previous.ids : []);
                        if (ids.has(item.id)) ids.delete(item.id);
                        else ids.add(item.id);
                        return { sessionId, ids };
                      })
                    }
                  />
                </div>

                {notice && !isConfirming && renderNotice(item.id, notice)}

                {isConfirming && activeConfirm && (
                  <ArchiveDiscardConfirmPanel
                    key={`${item.id}:${activeConfirm.readVersion}`}
                    item={item}
                    locale={locale}
                    canCopy={canCopy}
                    sharedHeadline={sharedHeadline}
                    origin={activeConfirm.origin}
                    openedByPointer={activeConfirm.openedByPointer}
                    submitting={isSubmittingThis}
                    scrollContainerRef={scrollContainerRef}
                    onConfirm={() => void handleConfirmSubmit(item, itemIndex)}
                    onCancel={() => cancelConfirm(item.id)}
                  />
                )}
              </li>
            );
          })}
        </ul>

        {remainingCount > 0 && (
          <div className="archive-show-more-bar flex justify-center border-t px-3 py-2">
            <button
              type="button"
              data-archive-show-more=""
              className={`archive-show-more-btn inline-flex h-7 items-center justify-center rounded-md border px-3 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring ${TOUCH_TARGET}`}
              onClick={() =>
                setVisibleCountState((previous) => ({
                  sessionId,
                  count:
                    (previous.sessionId === sessionId
                      ? previous.count
                      : ARCHIVE_INITIAL_VISIBLE_COUNT) + ARCHIVE_PAGE_INCREMENT,
                }))
              }
            >
              {formatArchiveShowMore(locale, remainingCount)}
            </button>
          </div>
        )}
      </div>
    </div>
  );

  if (variant === "dialog") {
    return (
      <div
        ref={trayRootRef}
        onKeyDown={handleTrayKeyDown}
        data-queue-section="archived"
        data-archive-tray={expanded ? "expanded" : "collapsed"}
        data-archive-count={items.length}
        className="archive-queue-surface border-t border-dashed"
      >
        <OperationDisclosure
          key={sessionId}
          title={
            <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium">
              <Archive size={14} aria-hidden="true" className="archive-muted-text shrink-0" />
              <span className="truncate">{dialogDisclosureTitle}</span>
            </span>
          }
          defaultOpen={false}
          onOpenChange={(nextOpen) => setExpanded(nextOpen)}
        >
          <div className="-mx-4 -my-3">{renderExpandedBody()}</div>
        </OperationDisclosure>
        {pendingReview}
      </div>
    );
  }

  return (
    <div
      ref={trayRootRef}
      onKeyDown={handleTrayKeyDown}
      data-queue-section="archived"
      data-archive-tray={expanded ? "expanded" : "collapsed"}
      data-archive-count={items.length}
      className={`archive-queue-surface ${hasActiveRows ? "archive-section-divider border-t border-dashed" : ""}`}
    >
      <button
        ref={headerButtonRef}
        type="button"
        aria-expanded={expanded}
        aria-controls={archiveListId}
        data-archive-tray-toggle=""
        className="archive-tray-header flex min-h-[34px] w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:min-h-[44px]"
        onClick={() => setExpanded(!expanded)}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <Archive size={14} aria-hidden="true" className="archive-muted-text shrink-0" />
          {!expanded && singlePureArchived ? (
            <>
              <span className="hidden min-w-0 flex-1 items-center gap-1.5 @min-[460px]:flex">
                <span className="archive-fg-text shrink-0 font-medium">{copy.archiveBadge}</span>
                <span aria-hidden="true" className="archive-muted-text shrink-0">
                  ·
                </span>
                <span className="archive-muted-text min-w-0 truncate">
                  {singleFirstLine || copy.archiveEmptyText}
                </span>
              </span>
              <span className="archive-fg-text truncate font-medium @min-[460px]:hidden">
                {formatArchiveTraySummary(locale, items.length)}
              </span>
            </>
          ) : (
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <span className="archive-fg-text shrink-0 font-medium">{copy.archiveTrayTitle}</span>
              <span className="archive-muted-text shrink-0 tabular-nums">{items.length}</span>
              {!expanded && (
                <span className="archive-muted-text hidden truncate @min-[460px]:inline">
                  · {copy.archiveTrayInert}
                </span>
              )}
            </span>
          )}
        </span>
        <span className="archive-muted-text inline-flex shrink-0 items-center gap-0.5 font-medium">
          <span>{expanded ? copy.archiveCollapse : copy.archiveView}</span>
          {expanded ? (
            <ChevronDown size={14} aria-hidden="true" />
          ) : (
            <ChevronRight size={14} aria-hidden="true" />
          )}
        </span>
      </button>

      <FoldRegion open={expanded}>{renderExpandedBody()}</FoldRegion>
      {pendingReview}
    </div>
  );
}
