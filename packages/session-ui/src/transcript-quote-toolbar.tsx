import { Quote } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  computeQuoteToolbarPosition,
  detectQuotePlatform,
  formatQuoteShortcut,
  formatTranscriptQuote,
  hasBoundBodyMutated,
  hasOpenQuoteBlockingModal,
  isEditableEventTarget,
  matchesQuoteShortcut,
  matchesTranscriptQuoteBinding,
  resolveTranscriptQuoteSelection,
  transcriptQuoteCopy,
  type QuoteLayout,
  type QuoteToolbarPosition,
  type TranscriptQuoteSelection,
} from "./transcript-quote";
import "./transcript-quote-toolbar.css";

interface ActiveQuote {
  selection: TranscriptQuoteSelection;
  position: QuoteToolbarPosition;
}

interface BodyVersionSnapshot {
  eventId?: string;
  contentVersion?: string;
}

export interface TranscriptQuoteToolbarProps {
  transcriptRef: RefObject<HTMLElement | null>;
  viewportRef?: RefObject<HTMLElement | null>;
  layout: QuoteLayout;
  locale: string;
  agentLabel?: string;
  canQuote?: () => boolean;
  onQuote: (markdown: string) => void;
}

function snapshotBodyVersions(
  transcriptRoot: HTMLElement | null,
): Map<HTMLElement, BodyVersionSnapshot> {
  const snapshots = new Map<HTMLElement, BodyVersionSnapshot>();
  if (!transcriptRoot) return snapshots;
  for (const body of transcriptRoot.querySelectorAll<HTMLElement>("[data-message-body]")) {
    snapshots.set(body, {
      eventId: body.dataset.quoteEventId || undefined,
      contentVersion: body.dataset.quoteContentVersion || undefined,
    });
  }
  return snapshots;
}

export function TranscriptQuoteToolbar({
  transcriptRef,
  viewportRef,
  layout,
  locale,
  agentLabel,
  canQuote,
  onQuote,
}: TranscriptQuoteToolbarProps) {
  const [active, setActive] = useState<ActiveQuote | null>(null);
  const activeRef = useRef<ActiveQuote | null>(null);
  const pointerDraggingRef = useRef(false);
  const dragStartBodiesRef = useRef<Map<HTMLElement, BodyVersionSnapshot> | null>(null);
  const suppressedAfterMutationRef = useRef(false);
  const canQuoteRef = useRef(canQuote);
  const onQuoteRef = useRef(onQuote);

  useLayoutEffect(() => {
    activeRef.current = active;
    canQuoteRef.current = canQuote;
    onQuoteRef.current = onQuote;
  }, [active, canQuote, onQuote]);

  const resolveActiveQuote = useCallback((): ActiveQuote | null => {
    if (canQuoteRef.current && !canQuoteRef.current()) return null;
    if (hasOpenQuoteBlockingModal()) return null;
    const selection = typeof document !== "undefined" ? document.getSelection() : null;
    const viewport = viewportRef?.current ?? null;
    const resolved = resolveTranscriptQuoteSelection(selection, transcriptRef.current, viewport);
    if (!resolved) return null;
    const windowWidth = typeof window !== "undefined" ? window.innerWidth : 1024;
    const windowHeight = typeof window !== "undefined" ? window.innerHeight : 768;
    const viewportRect = viewport ? viewport.getBoundingClientRect() : null;
    const position = computeQuoteToolbarPosition(
      resolved.rect,
      viewportRect,
      windowWidth,
      windowHeight,
    );
    return { selection: resolved, position };
  }, [transcriptRef, viewportRef]);

  const revalidateActiveBinding = useCallback(
    (fromMutation = false) => {
      const current = activeRef.current;
      if (!current) return;
      const fresh = resolveActiveQuote();
      if (!fresh || !matchesTranscriptQuoteBinding(current.selection.binding, fresh.selection)) {
        if (fromMutation) {
          suppressedAfterMutationRef.current = true;
        }
        setActive(null);
        return;
      }
      const nextVersion = fresh.selection.binding.contentVersion;
      const samePosition =
        current.position.top === fresh.position.top &&
        current.position.left === fresh.position.left &&
        current.position.placement === fresh.position.placement;
      const sameVersion = current.selection.binding.contentVersion === nextVersion;
      if (samePosition && sameVersion) return;
      setActive({
        selection: {
          ...current.selection,
          rect: fresh.selection.rect,
          binding: {
            ...current.selection.binding,
            contentVersion: nextVersion,
          },
        },
        position: fresh.position,
      });
    },
    [resolveActiveQuote],
  );

  const syncAfterDrag = useCallback(() => {
    suppressedAfterMutationRef.current = false;
    const startSnapshots = dragStartBodiesRef.current;
    dragStartBodiesRef.current = null;
    const fresh = resolveActiveQuote();
    if (!fresh) {
      setActive(null);
      return;
    }
    if (startSnapshots) {
      const before = startSnapshots.get(fresh.selection.binding.body);
      if (
        !before ||
        before.eventId !== fresh.selection.binding.eventId ||
        before.contentVersion !== fresh.selection.binding.contentVersion
      ) {
        suppressedAfterMutationRef.current = true;
        setActive(null);
        return;
      }
    }
    setActive(fresh);
  }, [resolveActiveQuote]);

  const syncSelectionChange = useCallback(() => {
    const current = activeRef.current;
    if (current && hasBoundBodyMutated(current.selection.binding)) {
      revalidateActiveBinding(true);
      return;
    }
    if (suppressedAfterMutationRef.current) {
      const selection = typeof document !== "undefined" ? document.getSelection() : null;
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        suppressedAfterMutationRef.current = false;
      }
      return;
    }
    setActive(resolveActiveQuote());
  }, [resolveActiveQuote, revalidateActiveBinding]);

  useEffect(() => {
    if (!activeRef.current) return;
    if ((canQuoteRef.current && !canQuoteRef.current()) || hasOpenQuoteBlockingModal()) {
      setActive(null);
    }
  }, [canQuote]);

  // Synchronously revalidate on parent transcript re-renders (e.g. streaming text commits or
  // row replacement) before paint so drifted selections dismiss immediately with zero stale frame.
  useLayoutEffect(() => {
    const current = activeRef.current;
    if (!current) return;
    if (hasBoundBodyMutated(current.selection.binding)) {
      revalidateActiveBinding(true);
    }
  });

  const commitQuote = useCallback(() => {
    const current = activeRef.current;
    if (!current) return;
    const fresh = resolveActiveQuote();
    if (!fresh || !matchesTranscriptQuoteBinding(current.selection.binding, fresh.selection)) {
      setActive(null);
      return;
    }
    const markdown = formatTranscriptQuote({
      text: fresh.selection.text,
      segments: fresh.selection.segments,
      inCodeBlock: fresh.selection.inCodeBlock,
      role: fresh.selection.role,
      agentLabel,
      timestamp: fresh.selection.timestamp,
      locale,
    });
    document.getSelection()?.removeAllRanges();
    setActive(null);
    onQuoteRef.current(markdown);
  }, [agentLabel, locale, resolveActiveQuote]);

  useEffect(() => {
    const root = transcriptRef.current;
    if (!root) return;
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-slot="transcript-quote-toolbar"]')) return;
      suppressedAfterMutationRef.current = false;
      pointerDraggingRef.current = true;
      dragStartBodiesRef.current = snapshotBodyVersions(root);
      setActive(null);
    };
    const handleRootMouseUp = () => {
      pointerDraggingRef.current = false;
      syncAfterDrag();
    };
    const handleWindowMouseUp = () => {
      if (!pointerDraggingRef.current) return;
      pointerDraggingRef.current = false;
      syncAfterDrag();
    };
    const handleSelectionChange = () => {
      if (pointerDraggingRef.current) return;
      syncSelectionChange();
    };
    root.addEventListener("mousedown", handleMouseDown);
    root.addEventListener("mouseup", handleRootMouseUp);
    window.addEventListener("mouseup", handleWindowMouseUp);
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      root.removeEventListener("mousedown", handleMouseDown);
      root.removeEventListener("mouseup", handleRootMouseUp);
      window.removeEventListener("mouseup", handleWindowMouseUp);
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, [syncAfterDrag, syncSelectionChange, transcriptRef]);

  // Observe transcript DOM mutations while a quote binding is active so streaming updates or
  // row replacements immediately reposition untouched selections or withdraw drifted ones.
  const hasActiveQuote = active !== null;
  useEffect(() => {
    if (!hasActiveQuote || typeof MutationObserver === "undefined") return;
    const root = transcriptRef.current;
    if (!root) return;
    const observer = new MutationObserver(() => {
      if (!activeRef.current) return;
      revalidateActiveBinding(true);
    });
    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["data-quote-event-id", "data-quote-content-version"],
    });
    return () => observer.disconnect();
  }, [hasActiveQuote, revalidateActiveBinding, transcriptRef]);

  useEffect(() => {
    const root = transcriptRef.current;
    const viewport = viewportRef?.current;
    const scrollTarget =
      viewport && root && viewport.contains(root) ? viewport : (root ?? viewport);
    const handleRelayout = () => {
      if (!activeRef.current) return;
      revalidateActiveBinding();
    };
    scrollTarget?.addEventListener("scroll", handleRelayout, { capture: true, passive: true });
    if (viewport && scrollTarget !== viewport) {
      viewport.addEventListener("scroll", handleRelayout, { capture: true, passive: true });
    }
    window.addEventListener("scroll", handleRelayout, { passive: true });
    window.addEventListener("resize", handleRelayout, { passive: true });
    return () => {
      scrollTarget?.removeEventListener("scroll", handleRelayout, { capture: true });
      if (viewport && scrollTarget !== viewport) {
        viewport.removeEventListener("scroll", handleRelayout, { capture: true });
      }
      window.removeEventListener("scroll", handleRelayout);
      window.removeEventListener("resize", handleRelayout);
    };
  }, [revalidateActiveBinding, transcriptRef, viewportRef]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        suppressedAfterMutationRef.current &&
        (event.shiftKey ||
          event.key === "ArrowLeft" ||
          event.key === "ArrowRight" ||
          event.key === "ArrowUp" ||
          event.key === "ArrowDown" ||
          event.key.toLowerCase() === "a")
      ) {
        suppressedAfterMutationRef.current = false;
      }
      if (!activeRef.current || event.defaultPrevented || event.isComposing || event.repeat) {
        return;
      }
      if (hasOpenQuoteBlockingModal()) return;
      if (event.key === "Escape") {
        setActive(null);
        return;
      }
      if (isEditableEventTarget(event.target)) return;
      const platform = detectQuotePlatform();
      if (!matchesQuoteShortcut(event, layout, platform)) return;
      event.preventDefault();
      commitQuote();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [commitQuote, layout]);

  if (!active) return null;

  const words = transcriptQuoteCopy(locale);
  const shortcutLabel = formatQuoteShortcut(layout, detectQuotePlatform());

  return (
    <div
      role="toolbar"
      aria-label={words.quoteSelection}
      data-slot="transcript-quote-toolbar"
      data-placement={active.position.placement}
      style={{ top: `${active.position.top}px`, left: `${active.position.left}px` }}
      className="transcript-quote-toolbar flex items-center rounded-lg border border-border bg-popover p-0.5 text-popover-foreground shadow-md"
      onMouseDown={(event) => event.preventDefault()}
    >
      <button
        type="button"
        className="transcript-quote-toolbar-button inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-popover-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={commitQuote}
      >
        <Quote aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{words.quote}</span>
        <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-sans text-[10px] leading-none text-muted-foreground">
          {shortcutLabel}
        </kbd>
      </button>
    </div>
  );
}
