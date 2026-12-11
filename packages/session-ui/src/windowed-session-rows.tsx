import {
  createContext,
  use,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

const OVERSCAN = 6;
const VIEWPORT = "[data-windowed-session-viewport]";
const RESAMPLE = "windowed-session-resample";
const ROWS_COMMITTED = "windowed-session-rows-committed";
const commitQueued = new WeakSet<HTMLElement>();
const RowRetention = createContext<(() => () => void) | null>(null);

export function useKeepWindowedSessionRow(keep: boolean) {
  const retain = use(RowRetention);
  useLayoutEffect(() => (keep ? retain?.() : undefined), [keep, retain]);
}

export function resampleWindowedSessionRows(viewport: HTMLElement) {
  viewport.dispatchEvent(new Event(RESAMPLE));
}

export function observeWindowedSessionRows(viewport: HTMLElement, onCommit: () => void) {
  viewport.addEventListener(ROWS_COMMITTED, onCommit);
  return () => viewport.removeEventListener(ROWS_COMMITTED, onCommit);
}

export function sessionScrollPosition(element: HTMLElement, scope: string) {
  const viewport = element.getBoundingClientRect();
  return {
    scope,
    scroll: element.scrollTop,
    anchors: Array.from(element.querySelectorAll<HTMLElement>("[data-directory-anchor]"))
      .map((node) => ({ id: node.dataset.directoryAnchor!, box: node.getBoundingClientRect() }))
      .filter(({ box }) => box.height > 0 && box.bottom > viewport.top && box.top < viewport.bottom)
      .map(({ id, box }) => ({ id, top: box.top - viewport.top })),
  };
}

export function restoreSessionScrollAnchor(
  element: HTMLElement,
  previous: ReturnType<typeof sessionScrollPosition> | undefined,
  scope: string,
) {
  if (previous?.scope !== scope || previous.scroll <= 0) return;
  const top = element.getBoundingClientRect().top;
  const nodes = new Map(
    Array.from(element.querySelectorAll<HTMLElement>("[data-directory-anchor]"), (node) => [
      node.dataset.directoryAnchor,
      node,
    ]),
  );
  for (const anchor of previous.anchors) {
    const box = nodes.get(anchor.id)?.getBoundingClientRect();
    if (!box || box.height <= 0) continue;
    const delta = box.top - top - anchor.top;
    if (Math.abs(delta) > 0.5) {
      element.scrollTop += delta;
      resampleWindowedSessionRows(element);
    }
    break;
  }
}

function rowAt(offsets: readonly number[], pixel: number) {
  let lower = 0;
  let upper = offsets.length - 1;
  while (lower < upper) {
    const middle = (lower + upper + 1) >>> 1;
    if (offsets[middle] <= pixel) lower = middle;
    else upper = middle - 1;
  }
  return lower;
}

function WindowedRow({
  children,
  rowKey,
  index,
  estimate,
  offset,
  listSize,
  setRetained,
}: {
  children: ReactNode;
  rowKey: string;
  index: number;
  estimate?: number;
  offset?: number;
  listSize?: number;
  setRetained: (key: string, retained: boolean) => void;
}) {
  const outer = use(RowRetention);
  const count = useRef(0);
  const focusRelease = useRef<(() => void) | undefined>(undefined);
  const dragRelease = useRef<(() => void) | undefined>(undefined);
  const retain = useCallback(() => {
    count.current += 1;
    if (count.current === 1) setRetained(rowKey, true);
    const releaseOuter = outer?.();
    return () => {
      count.current -= 1;
      if (count.current === 0) setRetained(rowKey, false);
      releaseOuter?.();
    };
  }, [outer, rowKey, setRetained]);
  useLayoutEffect(
    () => () => {
      focusRelease.current?.();
      dragRelease.current?.();
      focusRelease.current = undefined;
      dragRelease.current = undefined;
    },
    [retain],
  );
  return (
    <RowRetention.Provider value={retain}>
      <div
        role={listSize === undefined ? "presentation" : "listitem"}
        aria-posinset={listSize === undefined ? undefined : index + 1}
        aria-setsize={listSize}
        data-windowed-session-key={rowKey}
        data-windowed-session-estimate={estimate}
        style={
          offset === undefined
            ? undefined
            : { position: "absolute", top: offset, insetInline: 0, display: "flow-root" }
        }
        onFocusCapture={() => {
          focusRelease.current ??= retain();
        }}
        onBlurCapture={(event) => {
          if (event.currentTarget.contains(event.relatedTarget)) return;
          focusRelease.current?.();
          focusRelease.current = undefined;
        }}
        onDragStartCapture={() => {
          dragRelease.current ??= retain();
        }}
        onDragEndCapture={() => {
          dragRelease.current?.();
          dragRelease.current = undefined;
        }}
      >
        {children}
      </div>
    </RowRetention.Provider>
  );
}

/** Keeps the complete result set while rendering the rows around the viewport. */
export function WindowedSessionRows<Item>({
  id,
  items,
  rowKey,
  estimate,
  viewport,
  enabled,
  revealKey,
  listLabel,
  render,
}: {
  id?: string;
  items: readonly Item[];
  rowKey: (item: Item) => string;
  estimate: number | ((item: Item) => number);
  viewport: RefObject<HTMLElement | null>;
  enabled: boolean;
  revealKey?: string;
  listLabel?: string;
  render: (item: Item, index: number) => ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const measured = useRef(new Map<string, { estimate: number; height: number }>());
  const [measureVersion, setMeasureVersion] = useState(0);
  const [visible, setVisible] = useState<readonly string[]>([]);
  const [retained, setRetainedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const setRetained = useCallback((key: string, keep: boolean) => {
    setRetainedKeys((current) => {
      if (current.has(key) === keep) return current;
      const next = new Set(current);
      if (keep) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const { keys, indexByKey, offsets } = useMemo(() => {
    const keys = items.map(rowKey);
    const offsets = [0];
    if (enabled) {
      for (const [index, item] of items.entries()) {
        const guess = typeof estimate === "number" ? estimate : estimate(item);
        const measurement = measured.current.get(keys[index]);
        const height = measurement?.estimate === guess ? measurement.height : guess;
        offsets.push(offsets[offsets.length - 1] + height);
      }
    }
    return { keys, indexByKey: new Map(keys.map((key, index) => [key, index])), offsets };
  }, [enabled, items, estimate, rowKey, measureVersion]);

  const previousUnwindowedKeys = useRef<readonly string[] | undefined>(undefined);
  const revealed = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    previousUnwindowedKeys.current = enabled ? undefined : keys;
    if (!revealKey) revealed.current = undefined;
    const list = root.current;
    // The child layout effect can run before React assigns the scroll container's ref.
    const scroll = viewport.current ?? list?.closest<HTMLElement>(VIEWPORT);
    if (!list || !scroll || !enabled) return;
    let frame = 0;
    const update = () => {
      const bounds = scroll.getBoundingClientRect();
      const height = scroll.clientHeight;
      if (!height) return;
      const start = bounds.top - list.getBoundingClientRect().top;
      const end = start + height;
      const next =
        end < -160 || start > offsets[offsets.length - 1] + 160
          ? []
          : keys.slice(
              Math.max(0, rowAt(offsets, start) - OVERSCAN),
              Math.min(keys.length, rowAt(offsets, end) + OVERSCAN + 1),
            );
      setVisible((current) =>
        current.length === next.length && current.every((key, index) => key === next[index])
          ? current
          : next,
      );
    };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    const index = revealKey === undefined ? undefined : indexByKey.get(revealKey);
    if (index !== undefined && revealKey !== revealed.current && scroll.clientHeight) {
      revealed.current = revealKey;
      const top =
        offsets[index] + list.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      const bottom = top + offsets[index + 1] - offsets[index];
      if (top < 0) scroll.scrollTop += top;
      else if (bottom > scroll.clientHeight) scroll.scrollTop += bottom - scroll.clientHeight;
      resampleWindowedSessionRows(scroll);
    }
    update();
    scroll.addEventListener("scroll", schedule, { passive: true });
    scroll.addEventListener(RESAMPLE, update);
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    resize?.observe(scroll);
    resize?.observe(list);
    return () => {
      scroll.removeEventListener("scroll", schedule);
      scroll.removeEventListener(RESAMPLE, update);
      resize?.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [enabled, offsets, keys, indexByKey, revealKey, viewport]);

  useLayoutEffect(() => {
    const list = root.current;
    if (!enabled || !list || typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const element = entry.target as HTMLElement;
        const key = element.dataset.windowedSessionKey;
        const height =
          entry.borderBoxSize?.[0]?.blockSize ?? element.getBoundingClientRect().height;
        const guess = Number(element.dataset.windowedSessionEstimate);
        const previous = key ? measured.current.get(key) : undefined;
        if (key && height > 0 && (previous?.height !== height || previous.estimate !== guess)) {
          measured.current.set(key, { estimate: guess, height });
          changed = true;
        }
      }
      if (changed) setMeasureVersion((version) => version + 1);
    });
    for (const item of list.children) resize.observe(item);
    return () => resize.disconnect();
  }, [enabled, items, visible, retained, estimate]);

  useLayoutEffect(() => {
    const scroll = viewport.current ?? root.current?.closest<HTMLElement>(VIEWPORT);
    if (!enabled || !scroll || commitQueued.has(scroll)) return;
    commitQueued.add(scroll);
    queueMicrotask(() => {
      commitQueued.delete(scroll);
      scroll.dispatchEvent(new Event(ROWS_COMMITTED));
    });
  }, [enabled, viewport, visible]);

  // Keep the previous viewport's keys through a reorder. The parent layout effect can
  // still measure its anchor before the next window of rows is rendered.
  const indexes = enabled
    ? [...new Set([...visible, ...retained, ...(previousUnwindowedKeys.current ?? [])])]
        .flatMap((key) => {
          const index = indexByKey.get(key);
          return index === undefined ? [] : [index];
        })
        .sort((a, b) => a - b)
    : keys.map((_, index) => index);
  return (
    <div
      id={id}
      ref={root}
      role={listLabel === undefined ? "presentation" : "list"}
      aria-label={listLabel}
      style={enabled ? { position: "relative", height: offsets[offsets.length - 1] } : undefined}
    >
      {indexes.map((index) => (
        <WindowedRow
          key={keys[index]}
          rowKey={keys[index]}
          index={index}
          estimate={
            enabled ? (typeof estimate === "number" ? estimate : estimate(items[index])) : undefined
          }
          offset={enabled ? offsets[index] : undefined}
          listSize={listLabel === undefined ? undefined : items.length}
          setRetained={setRetained}
        >
          {render(items[index], index)}
        </WindowedRow>
      ))}
    </div>
  );
}
