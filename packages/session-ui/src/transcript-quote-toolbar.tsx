import { Quote } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  computeQuoteToolbarPosition,
  computeVisibleClipRect,
  detectQuotePlatform,
  formatQuoteShortcut,
  formatTranscriptQuote,
  hasOpenQuoteBlockingModal,
  isEditableEventTarget,
  matchesQuoteShortcut,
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

export interface TranscriptQuoteToolbarProps {
  transcriptRef: RefObject<HTMLElement | null>;
  viewportRef?: RefObject<HTMLElement | null>;
  layout: QuoteLayout;
  locale: string;
  agentLabel?: string;
  canQuote?: () => boolean;
  onQuote: (markdown: string) => void;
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
    const resolved = resolveTranscriptQuoteSelection(selection, transcriptRef.current);
    if (!resolved) return null;
    const viewport = viewportRef?.current ?? null;
    const windowWidth = typeof window !== "undefined" ? window.innerWidth : 1024;
    const windowHeight = typeof window !== "undefined" ? window.innerHeight : 768;
    const viewportRect = viewport ? viewport.getBoundingClientRect() : null;
    const clipRect = computeVisibleClipRect(
      resolved.anchorNode,
      viewport,
      windowWidth,
      windowHeight,
    );
    const position = computeQuoteToolbarPosition(
      resolved.rect,
      viewportRect,
      windowWidth,
      windowHeight,
      clipRect,
    );
    if (!position) return null;
    return { selection: resolved, position };
  }, [transcriptRef, viewportRef]);

  const syncSelection = useCallback(() => {
    setActive(resolveActiveQuote());
  }, [resolveActiveQuote]);

  useEffect(() => {
    if (!activeRef.current) return;
    if ((canQuoteRef.current && !canQuoteRef.current()) || hasOpenQuoteBlockingModal()) {
      setActive(null);
    }
  }, [canQuote]);

  const commitQuote = useCallback(() => {
    if (!activeRef.current) return;
    const fresh = resolveActiveQuote();
    if (!fresh) {
      setActive(null);
      return;
    }
    const markdown = formatTranscriptQuote({
      text: fresh.selection.text,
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
      pointerDraggingRef.current = true;
      setActive(null);
    };
    const handleRootMouseUp = () => {
      pointerDraggingRef.current = false;
      syncSelection();
    };
    const handleWindowMouseUp = () => {
      if (!pointerDraggingRef.current) return;
      pointerDraggingRef.current = false;
      syncSelection();
    };
    const handleSelectionChange = () => {
      if (pointerDraggingRef.current) return;
      syncSelection();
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
  }, [syncSelection, transcriptRef]);

  useEffect(() => {
    const root = transcriptRef.current;
    const viewport = viewportRef?.current;
    const scrollTarget =
      viewport && root && viewport.contains(root) ? viewport : (root ?? viewport);
    const handleRelayout = () => {
      if (!activeRef.current) return;
      syncSelection();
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
  }, [syncSelection, transcriptRef, viewportRef]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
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
