import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import "./session-activity-dock.css";

const preferenceKey = "agentkib.session-activity-dock.preferred";
const subscribers = new Set<() => void>();
let unsaved: boolean | undefined;
function readPreference() {
  try {
    return unsaved ?? localStorage.getItem(preferenceKey) !== "false";
  } catch {
    return unsaved ?? true;
  }
}
function subscribe(listener: () => void) {
  subscribers.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    subscribers.delete(listener);
    window.removeEventListener("storage", listener);
  };
}
function preferDock(value: boolean) {
  try {
    localStorage.setItem(preferenceKey, String(value));
    unsaved = undefined;
  } catch {
    // A restricted Web view can still share the preference for this page's lifetime.
    unsaved = value;
  }
  for (const notify of subscribers) notify();
}

type Mode = "docked" | "floating";

export function useActivityDock(scope: object, available: boolean) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const preferred = useSyncExternalStore(subscribe, readPreference, () => true);
  const [canDock, setCanDock] = useState(false);
  const [yieldFrom, setYieldFrom] = useState<number>();
  const opening = useRef<Animation | null>(null);
  const columnWidth = useRef(0);
  const [floatingScope, setFloatingScope] = useState<object>();
  const floating = available && scope === floatingScope;
  const measure = useCallback((width: number) => {
    columnWidth.current = width;
    if (!opening.current) setCanDock((wide) => width >= (wide ? 816 : 840));
  }, []);

  // Reserve the final width up front. Intermediate frames of the file slide still
  // report a wide column and must not immediately re-open the dock.
  const reserve = useCallback(
    (available: number, size: number, motion: Animation) => {
      if (available - size >= 816) return;
      opening.current = motion;
      setYieldFrom(available);
      setCanDock(false);
      const release = () => {
        if (opening.current !== motion) return;
        opening.current = null;
        setYieldFrom(undefined);
        measure(columnWidth.current);
      };
      void motion.finished?.then(release, release);
    },
    [measure],
  );

  const closeFloating = useCallback(() => setFloatingScope(undefined), []);
  if (floatingScope && !floating) setFloatingScope(undefined);
  useLayoutEffect(() => {
    if (!floating || !canDock) return;
    preferDock(true);
    closeFloating();
  }, [canDock, floating, closeFloating]);

  const mode: Mode | undefined = canDock
    ? available && (preferred || floating)
      ? "docked"
      : undefined
    : floating
      ? "floating"
      : undefined;
  function toggle() {
    if (canDock) preferDock(!preferred);
    else if (floating) {
      closeFloating();
      trigger.current?.focus({ preventScroll: true });
    } else setFloatingScope(scope);
  }
  return {
    id,
    trigger,
    available,
    mode,
    canDock,
    yieldFrom,
    measure,
    reserve,
    toggle,
    closeFloating,
  };
}

type Dock = ReturnType<typeof useActivityDock> & {
  sessionId: string;
  label: string;
  rows: ReactNode;
};
export const ActivityDockContext = createContext<Dock | null>(null);

// Slot A lives inside the transcript. Only the floating surface must clear it.
export function measureActivityInset(node: HTMLDivElement | null) {
  const column = node?.closest<HTMLElement>("#conversation");
  if (!column || !node) return;
  const measure = () => column.style.setProperty("--activity-inset", `${node.offsetHeight}px`);
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(node);
  return () => {
    observer.disconnect();
    column.style.removeProperty("--activity-inset");
  };
}

export function useConversationColumn() {
  const conversation = useRef<HTMLDivElement>(null);
  const measure = useContext(ActivityDockContext)?.measure;
  useLayoutEffect(() => {
    const column = conversation.current;
    if (!column || !measure) return;
    const read = () => measure(column.clientWidth);
    read();
    const observer = new ResizeObserver(read);
    observer.observe(column);
    return () => observer.disconnect();
  }, [measure]);
  return conversation;
}

export function SessionActivitySurface({ previewInset }: { previewInset?: number }) {
  const dock = useContext(ActivityDockContext);

  // Loss of content or authority bypasses exit animation, including its retained DOM.
  if (!dock?.available) return null;
  return <Surface key={dock.sessionId} dock={dock} previewInset={previewInset} />;
}

function Surface({ dock, previewInset }: { dock: Dock; previewInset?: number }) {
  const { mode, trigger, closeFloating } = dock;
  const panel = useRef<HTMLDivElement>(null);
  const [retained, setRetained] = useState(mode);
  if (mode && mode !== retained) setRetained(mode);
  useLayoutEffect(() => {
    if (mode || !retained) return;
    const animations = panel.current?.getAnimations?.() ?? [];
    if (!animations.length) {
      setRetained(undefined);
      return;
    }
    let cancelled = false;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (!cancelled) setRetained(undefined);
    });
    return () => {
      cancelled = true;
    };
  }, [mode, retained]);

  useLayoutEffect(() => {
    if (mode === "floating") panel.current?.focus({ preventScroll: true });
  }, [mode]);

  useLayoutEffect(() => {
    if (mode !== "floating") return;
    const outside = (event: Event) => {
      const target = event.target;
      if (
        target instanceof Node &&
        !panel.current?.contains(target) &&
        !trigger.current?.contains(target)
      )
        closeFloating();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      closeFloating();
      trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("click", outside, true);
    // Handle the topmost float before the adjacent file detail hears Escape.
    window.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("click", outside, true);
      window.removeEventListener("keydown", escape, true);
    };
  }, [mode, trigger, closeFloating]);

  const display = mode ?? retained;
  if (!display) return null;
  const floating = display === "floating";
  return (
    <div
      id={dock.id}
      ref={panel}
      role={floating ? "dialog" : "complementary"}
      aria-modal={floating ? false : undefined}
      aria-label={dock.label}
      aria-hidden={!mode}
      tabIndex={-1}
      inert={!mode}
      data-mode={display}
      data-compressed={!dock.canDock && !floating ? "" : undefined}
      className={floating ? "session-activity-surface shadow-lg" : "session-activity-surface"}
      style={{
        marginRight: previewInset,
        // Resolve against this frame's column width. Mirroring a ResizeObserver value
        // here would shrink the transcript one frame before the dock gives up space.
        ...(!mode &&
          !floating &&
          dock.yieldFrom && {
            width: `clamp(0px, 280px + 100% - ${dock.yieldFrom}px, 280px)`,
            transitionProperty: "opacity",
          }),
      }}
    >
      <div className="flex min-h-0 flex-col">
        <h2 className="flex h-10 shrink-0 items-center px-3 text-xs font-medium">{dock.label}</h2>
        {dock.rows}
      </div>
    </div>
  );
}
