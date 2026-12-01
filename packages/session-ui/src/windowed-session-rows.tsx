import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";

const OVERSCAN = 6;
const FOCUSABLE_ROW =
  '[data-session-entry], [data-windowed-session-button], button[role="listitem"]';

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

/** Keeps the complete result set and keyboard order while rendering the rows around the viewport. */
export function WindowedSessionRows<Item>({
  items,
  rowKey,
  estimate,
  viewport,
  enabled,
  revealKey,
  render,
}: {
  items: readonly Item[];
  rowKey: (item: Item) => string;
  estimate: number | ((item: Item) => number);
  viewport: RefObject<HTMLElement | null>;
  enabled: boolean;
  revealKey?: string;
  render: (item: Item, index: number) => ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const measured = useRef(new Map<string, { estimate: number; height: number }>());
  const [measureVersion, setMeasureVersion] = useState(0);
  const [window, setWindow] = useState<[number, number]>([0, 0]);
  const [focusIndex, setFocusIndex] = useState<number>();
  const offsets = useMemo(() => {
    const result = [0];
    if (enabled) {
      for (const item of items) {
        const guess = typeof estimate === "number" ? estimate : estimate(item);
        const measurement = measured.current.get(rowKey(item));
        const height = measurement?.estimate === guess ? measurement.height : guess;
        result.push(result[result.length - 1] + height);
      }
    }
    return result;
  }, [enabled, items, estimate, rowKey, measureVersion]);

  useEffect(() => {
    const list = root.current;
    const scroll = viewport.current;
    if (!list || !scroll || !enabled) return;
    let frame = 0;
    const update = () => {
      const bounds = scroll.getBoundingClientRect();
      const height = scroll.clientHeight;
      if (!height) return;
      const start = bounds.top - list.getBoundingClientRect().top;
      const end = start + height;
      const next: [number, number] =
        end < -160 || start > offsets[offsets.length - 1] + 160
          ? [0, 0]
          : [
              Math.max(0, rowAt(offsets, start) - OVERSCAN),
              Math.min(items.length, rowAt(offsets, end) + OVERSCAN + 1),
            ];
      setWindow((current) => (current[0] === next[0] && current[1] === next[1] ? current : next));
    };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    update();
    scroll.addEventListener("scroll", schedule, { passive: true });
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    resize?.observe(scroll);
    resize?.observe(list);
    return () => {
      scroll.removeEventListener("scroll", schedule);
      resize?.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [enabled, offsets, items.length, viewport]);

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
  }, [enabled, items, window, focusIndex, estimate]);

  function scrollTo(index: number) {
    const scroll = viewport.current;
    const list = root.current;
    if (!scroll || !list) return;
    const top =
      offsets[index] + list.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    const bottom = top + offsets[index + 1] - offsets[index];
    if (top < 0) scroll.scrollTop += top;
    else if (bottom > scroll.clientHeight) scroll.scrollTop += bottom - scroll.clientHeight;
  }

  const revealed = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!revealKey) revealed.current = undefined;
    if (!enabled || !viewport.current?.clientHeight || !revealKey || revealed.current === revealKey)
      return;
    const index = items.findIndex((item) => rowKey(item) === revealKey);
    if (index < 0) return;
    revealed.current = revealKey;
    scrollTo(index);
    setWindow([Math.max(0, index - OVERSCAN), Math.min(items.length, index + OVERSCAN + 1)]);
  }, [enabled, offsets, items, revealKey, rowKey, viewport, window]);

  useLayoutEffect(() => {
    if (focusIndex === undefined) return;
    const target = root.current?.querySelector(`[data-windowed-session-index="${focusIndex}"]`);
    (target?.querySelector<HTMLElement>(FOCUSABLE_ROW) ?? undefined)?.focus({
      preventScroll: true,
    });
  }, [focusIndex, window]);

  function moveFocus(event: KeyboardEvent<HTMLDivElement>, index: number) {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      !(event.target instanceof HTMLElement) ||
      !event.target.matches(FOCUSABLE_ROW)
    )
      return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    // The lead's workers remain in the same keyboard sequence.
    if (step === 1 && event.target === event.currentTarget.querySelector(FOCUSABLE_ROW)) {
      const nested = event.currentTarget.querySelector<HTMLElement>(
        "[data-lead-workers-group] " +
          FOCUSABLE_ROW.split(", ").join(", [data-lead-workers-group] "),
      );
      if (nested && nested !== event.target) {
        event.preventDefault();
        nested.focus();
        return;
      }
    }
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : index + step;
    if ((!step && event.key !== "Home" && event.key !== "End") || next < 0 || next >= items.length)
      return;
    event.preventDefault();
    scrollTo(next);
    setFocusIndex(next);
  }

  if (!enabled)
    return items.map((item, index) => (
      <Fragment key={rowKey(item)}>{render(item, index)}</Fragment>
    ));

  const indexes = Array.from(
    { length: Math.max(0, Math.min(items.length, window[1]) - window[0]) },
    (_, index) => index + window[0],
  );
  if (focusIndex !== undefined && focusIndex < items.length && !indexes.includes(focusIndex))
    indexes.push(focusIndex);
  indexes.sort((a, b) => a - b);
  return (
    <div ref={root} style={{ position: "relative", height: offsets[offsets.length - 1] }}>
      {indexes.map((index) => {
        const item = items[index];
        return (
          <div
            key={rowKey(item)}
            role="presentation"
            data-windowed-session-key={rowKey(item)}
            data-windowed-session-index={index}
            data-windowed-session-estimate={
              typeof estimate === "number" ? estimate : estimate(item)
            }
            style={{
              position: "absolute",
              top: offsets[index],
              insetInline: 0,
              display: "flow-root",
            }}
            onKeyDown={(event) => moveFocus(event, index)}
            onBlur={(event) => {
              if (index === focusIndex && !event.currentTarget.contains(event.relatedTarget))
                setFocusIndex(undefined);
            }}
          >
            {render(item, index)}
          </div>
        );
      })}
    </div>
  );
}
