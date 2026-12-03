import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { useDelayedBusy } from "./delayed-busy";
import type { SessionIndexEntry } from "./session-index-source";
import "./session-index-rail.css";

const rowHeight = 10;
const earlier = Symbol("earlier");
const indexLabels: Record<string, string> = {
  "en-US": "Session index",
  "zh-CN": "会话索引",
  "zh-Hant": "對話索引",
  "ja-JP": "会話インデックス",
};

export type SessionIndexHost = {
  reader: RefObject<HTMLElement | null>;
  layout: "desktop" | "web";
  composerHeight: number;
  onNavigate(): void;
};

type SessionIndexRailProps = {
  host: SessionIndexHost;
  entries: readonly SessionIndexEntry[];
  locale: string;
  earlierLabel: string;
  loadingEarlier: boolean;
  onLoadEarlier?: () => void | Promise<void>;
};

export function SessionIndexRail(props: SessionIndexRailProps) {
  const { host, entries } = props;
  const { reader, layout, composerHeight } = host;
  const [size, setSize] = useState({ width: 0, height: 0, eligible: false });
  useLayoutEffect(() => {
    const viewport = reader.current;
    if (!viewport) return;
    const pointer = window.matchMedia?.("(hover: hover) and (pointer: fine)");
    const ipad =
      /iPad/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    function measure() {
      if (!viewport) return;
      const width = viewport.getBoundingClientRect().width;
      const height = viewport.clientHeight;
      const eligible = layout === "desktop" || (!ipad && pointer?.matches === true);
      setSize((before) =>
        before.width === width && before.height === height && before.eligible === eligible
          ? before
          : { width, height, eligible },
      );
    }
    measure();
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : undefined;
    observer?.observe(viewport);
    pointer?.addEventListener("change", measure);
    return () => {
      observer?.disconnect();
      pointer?.removeEventListener("change", measure);
    };
  }, [reader, layout]);
  const height = Math.max(0, size.height - composerHeight);
  if (!size.eligible || size.width < 920 || entries.length < 3 || height <= 96) return null;
  return <VisibleIndex {...props} height={height} />;
}

function useActiveIndex(
  { reader, onNavigate }: SessionIndexHost,
  entries: readonly SessionIndexEntry[],
  height: number,
) {
  const [active, setActive] = useState(entries.at(-1)?.id);
  const jump = useRef<{ until: number } | null>(null);
  const nodes = useRef(new Map<string, HTMLElement>());
  useLayoutEffect(() => {
    const viewport = reader.current;
    if (!viewport) return;
    nodes.current = new Map(
      Array.from(viewport.querySelectorAll<HTMLElement>("[data-turn-anchor]"), (item) => [
        item.dataset.turnAnchor!,
        item,
      ]),
    );
    const loaded = entries.flatMap((entry) => {
      const node = nodes.current.get(entry.anchorId);
      return node ? [{ id: entry.id, node }] : [];
    });
    if (!loaded.length) return;
    const scroller = viewport;
    let scheduled: number | undefined;
    function sync() {
      scheduled = undefined;
      if (jump.current && performance.now() < jump.current.until) return;
      if (scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 24) {
        setActive(loaded.at(-1)?.id);
        return;
      }
      const line = scroller.getBoundingClientRect().top + height * 0.3;
      let lo = 0;
      let hi = loaded.length;
      while (lo < hi) {
        const middle = (lo + hi) >>> 1;
        if (loaded[middle]!.node.getBoundingClientRect().top <= line) lo = middle + 1;
        else hi = middle;
      }
      setActive(loaded[Math.max(0, lo - 1)]?.id);
    }
    function schedule() {
      scheduled ??= requestAnimationFrame(sync);
    }
    sync();
    viewport.addEventListener("scroll", schedule, { passive: true });
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : undefined;
    const content = viewport.querySelector(".reader-content");
    if (content) observer?.observe(content);
    return () => {
      viewport.removeEventListener("scroll", schedule);
      observer?.disconnect();
      if (scheduled !== undefined) cancelAnimationFrame(scheduled);
    };
  }, [entries, height, reader]);

  return {
    active,
    goto(entry: SessionIndexEntry, reduced: boolean) {
      const viewport = reader.current;
      const node = nodes.current.get(entry.anchorId);
      if (!viewport || !node) return;
      onNavigate();
      setActive(entry.id);
      jump.current = { until: performance.now() + 400 };
      viewport.scrollTo({
        top:
          viewport.scrollTop +
          node.getBoundingClientRect().top -
          viewport.getBoundingClientRect().top -
          24,
        behavior: reduced ? "auto" : "smooth",
      });
    },
  };
}

function VisibleIndex({
  host,
  entries,
  locale,
  earlierLabel,
  loadingEarlier,
  onLoadEarlier,
  height,
}: SessionIndexRailProps & { height: number }) {
  const label = indexLabels[locale] ?? indexLabels["en-US"]!;
  const layer = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const popup = useRef<HTMLButtonElement>(null);
  const earlierButton = useRef<HTMLButtonElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocus = useRef<string | typeof earlier | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [focused, setFocused] = useState<string | typeof earlier>();
  const [hovered, setHovered] = useState<string>();
  const [previewId, setPreviewId] = useState<string>();
  const [popupTop, setPopupTop] = useState(16);
  const [track, setTrack] = useState({ top: 0, height: 420 });
  const { active, goto } = useActiveIndex(host, entries, height);
  const activeIndex = Math.max(
    0,
    entries.findIndex((entry) => entry.id === active),
  );
  const focusIndex = entries.findIndex((entry) => entry.id === focused);
  const rovingIndex = focusIndex < 0 ? activeIndex : focusIndex;
  const hoverIndex = entries.findIndex((entry) => entry.id === hovered);
  const showLoading = useDelayedBusy(loadingEarlier);
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;

  function measureTrack() {
    const el = list.current;
    if (!el) return;
    const { scrollTop: top, clientHeight: height } = el;
    setTrack((previous) =>
      previous.top === top && previous.height === height ? previous : { top, height },
    );
  }

  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    measureTrack();
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measureTrack) : undefined;
    observer?.observe(el);
    return () => observer?.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = list.current;
    const focusedElement = document.activeElement;
    if (!el || (focusedElement?.matches(":focus-visible") && el.contains(focusedElement))) return;
    const y = activeIndex * rowHeight;
    if (y < el.scrollTop || y + rowHeight > el.scrollTop + el.clientHeight) {
      el.scrollTop = Math.max(0, y - el.clientHeight / 2);
      measureTrack();
    }
  }, [activeIndex, entries.length]);
  useLayoutEffect(() => {
    if (focused === earlier && !onLoadEarlier) {
      buttons.current.get(entries[activeIndex]!.id)?.focus({ preventScroll: true });
    }
    const target = pendingFocus.current;
    if (target === null) return;
    const button = target === earlier ? earlierButton.current : buttons.current.get(target);
    if (!button) return;
    pendingFocus.current = null;
    button.focus({ preventScroll: true });
  });
  useEffect(() => () => clearTimeout(timer.current), []);

  const preview = entries.find((entry) => entry.id === previewId);
  useLayoutEffect(() => {
    const anchor = preview && buttons.current.get(preview.id);
    if (!anchor || !popup.current || !layer.current) return;
    const anchorTop =
      anchor.getBoundingClientRect().top - layer.current.getBoundingClientRect().top;
    const cardHeight = popup.current.offsetHeight;
    setPopupTop(
      Math.max(16, Math.min(anchorTop + (rowHeight - cardHeight) / 2, height - cardHeight - 16)),
    );
  }, [preview, track.top, height]);

  function show(id: string, immediate: boolean) {
    clearTimeout(timer.current);
    setHovered(id);
    if (immediate || previewId !== undefined) setPreviewId(id);
    else timer.current = setTimeout(() => setPreviewId(id), 80);
  }
  function close(delay: number) {
    clearTimeout(timer.current);
    const clear = () => {
      setPreviewId(undefined);
      setHovered(undefined);
    };
    if (delay) timer.current = setTimeout(clear, delay);
    else clear();
  }
  function focus(index: number) {
    const el = list.current;
    const entry = entries[index];
    if (!el || !entry) return;
    const y = index * rowHeight;
    if (y < el.scrollTop) el.scrollTop = y;
    else if (y + rowHeight > el.scrollTop + el.clientHeight)
      el.scrollTop = Math.max(0, y + rowHeight - el.clientHeight);
    measureTrack();
    pendingFocus.current = entry.id;
    setFocused(entry.id);
    show(entry.id, true);
  }

  function onKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" && hovered) {
      event.stopPropagation();
      close(0);
      return;
    }
    const index = focused === earlier ? -1 : rovingIndex;
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    if (event.key === "ArrowUp" && index === 0 && earlierButton.current) {
      earlierButton.current.focus({ preventScroll: true });
      close(0);
    } else {
      focus(
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? entries.length - 1
            : Math.min(
                entries.length - 1,
                Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)),
              ),
      );
    }
  }

  const virtual = entries.length > 200;
  const start = virtual ? Math.max(0, Math.floor(track.top / rowHeight) - 10) : 0;
  const end = virtual
    ? Math.min(entries.length, Math.ceil((track.top + track.height) / rowHeight) + 10)
    : entries.length;
  const mounted = entries.slice(start, end).map((_, offset) => start + offset);
  if (!mounted.includes(rovingIndex)) {
    mounted.push(rovingIndex);
    mounted.sort((a, b) => a - b);
  }
  const totalHeight = entries.length * rowHeight;
  const fade = {
    "--session-index-top": track.top > 0 ? "28px" : "0px",
    "--session-index-bottom": track.top + track.height < totalHeight - 1 ? "28px" : "0px",
  } as CSSProperties;

  return (
    <div
      ref={layer}
      className="session-index-layer"
      style={{ height }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocused(undefined);
          close(120);
        }
      }}
      onKeyDown={onKey}
    >
      <nav aria-label={label} className="session-index" onMouseLeave={() => close(120)}>
        {onLoadEarlier && (
          <button
            ref={earlierButton}
            type="button"
            aria-label={earlierLabel}
            aria-busy={loadingEarlier || undefined}
            aria-disabled={loadingEarlier || undefined}
            tabIndex={focused === earlier ? 0 : -1}
            onFocus={() => setFocused(earlier)}
            onMouseEnter={() => close(0)}
            className={`session-index-earlier focus-visible:ring-3 focus-visible:ring-ring/50 ${showLoading ? "motion-safe:animate-pulse" : ""}`}
            onClick={() => {
              if (!loadingEarlier) void onLoadEarlier();
            }}
          >
            <span />
            <span />
            <span />
          </button>
        )}
        <div ref={list} className="session-index-list" style={fade} onScroll={measureTrack}>
          <div className="relative w-9" style={{ height: totalHeight }}>
            {mounted.map((index) => {
              const entry = entries[index]!;
              const distance = hoverIndex < 0 ? undefined : Math.abs(index - hoverIndex);
              return (
                <button
                  key={entry.id}
                  ref={(button) => {
                    if (button) buttons.current.set(entry.id, button);
                    else buttons.current.delete(entry.id);
                  }}
                  type="button"
                  className="session-index-item focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
                  aria-label={entry.title || label}
                  aria-current={activeIndex === index ? "location" : undefined}
                  tabIndex={focused !== earlier && rovingIndex === index ? 0 : -1}
                  style={{ top: index * rowHeight }}
                  onMouseEnter={() => show(entry.id, false)}
                  onFocus={(event) => {
                    setFocused(entry.id);
                    if (event.currentTarget.matches(":focus-visible")) show(entry.id, true);
                  }}
                  onClick={() => goto(entry, reducedMotion)}
                >
                  <span
                    className="session-index-line"
                    data-kind={entry.kind}
                    data-distance={
                      distance === 0 || (!reducedMotion && distance !== undefined && distance <= 3)
                        ? distance
                        : undefined
                    }
                  />
                </button>
              );
            })}
          </div>
        </div>
      </nav>
      {preview && (preview.title || preview.reply) && (
        <button
          type="button"
          tabIndex={-1}
          ref={popup}
          data-session-index-preview=""
          className="pointer-events-auto absolute left-14 z-25 w-80 rounded-xl bg-popover px-3.5 py-3 text-left shadow-lg ring-1 ring-border/80 dark:bg-[color-mix(in_srgb,var(--popover)_93%,var(--foreground))]"
          style={{ top: popupTop }}
          onMouseEnter={() => clearTimeout(timer.current)}
          onMouseLeave={() => close(120)}
          onClick={() => goto(preview, reducedMotion)}
        >
          {preview.title && (
            <span className="block truncate text-[13.5px] font-semibold text-foreground">
              {preview.title}
            </span>
          )}
          {preview.reply && (
            <span className="line-clamp-3 text-[12.5px] leading-[1.52] text-muted-foreground">
              {preview.reply}
            </span>
          )}
        </button>
      )}
    </div>
  );
}
