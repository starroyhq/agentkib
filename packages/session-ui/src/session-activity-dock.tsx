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

function hasOpenModal() {
  return Boolean(
    document.querySelector(
      ':is([aria-modal="true"], dialog[open], [data-slot="dialog-content"][data-open], [role="alertdialog"][data-open]):not([hidden], [inert], [data-closed])',
    ),
  );
}

export function useActivityDock(scope: object, available: boolean) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const preferred = useSyncExternalStore(subscribe, readPreference, () => true);
  const [canDock, setCanDock] = useState(false);
  const [yieldFrom, setYieldFrom] = useState<number>();
  const eligible = useRef(false);
  const opening = useRef<{ motion: Animation; wasEligible: boolean } | undefined>(undefined);
  const openFloat = useRef<object | undefined>(undefined);
  const [floatingScope, setFloatingScope] = useState<object>();
  const floating = available && scope === floatingScope;
  const updateEligibility = useCallback((width: number, wasEligible = eligible.current) => {
    eligible.current = width >= (wasEligible ? 816 : 840);
    setCanDock(eligible.current);
    return eligible.current;
  }, []);
  const measure = useCallback(
    (width: number) => {
      if (!opening.current) updateEligibility(width);
    },
    [updateEligibility],
  );

  // Only the final allocation participates in hysteresis while files slide in.
  const reserve = useCallback(
    (available: number, size: number, motion: Animation) => {
      if (opening.current?.motion !== motion) {
        const entrance = { motion, wasEligible: eligible.current };
        opening.current = entrance;
        const release = () => {
          if (opening.current !== entrance) return;
          opening.current = undefined;
          setYieldFrom(undefined);
        };
        void motion.finished.then(release, release);
      }
      // Match clientWidth once the split settles, even when its percentage rounds to a fraction.
      const fits = updateEligibility(Math.round(available - size), opening.current.wasEligible);
      setYieldFrom(fits ? undefined : available);
    },
    [updateEligibility],
  );

  const closeFloating = useCallback(() => {
    if (!openFloat.current) return false;
    openFloat.current = undefined;
    setFloatingScope(undefined);
    return true;
  }, []);
  useLayoutEffect(() => {
    if (!floating || hasOpenModal()) closeFloating();
    else if (canDock && openFloat.current === scope && closeFloating()) preferDock(true);
  }, [canDock, floating, scope, closeFloating]);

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
      if (closeFloating()) trigger.current?.focus({ preventScroll: true });
    } else if (!hasOpenModal()) {
      openFloat.current = scope;
      setFloatingScope(scope);
    }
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
      if (hasOpenModal()) {
        closeFloating();
        return;
      }
      if (!closeFloating()) return;
      event.preventDefault();
      event.stopPropagation();
      trigger.current?.focus({ preventScroll: true });
    };
    const modal = new MutationObserver(() => {
      if (hasOpenModal()) closeFloating();
    });
    modal.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-modal", "data-open", "data-closed", "hidden", "inert", "open"],
    });
    let previewFocus: number | undefined;
    const blur = () => {
      window.clearTimeout(previewFocus);
      // A sandboxed frame's pointer events stay in its document. Once focus settles,
      // the parent can tell it entered the preview without inspecting its contents.
      previewFocus = window.setTimeout(() => {
        if (
          document.activeElement?.matches(
            "iframe:is([data-artifact-html-preview], [data-session-web-preview])",
          )
        )
          closeFloating();
      });
    };
    window.addEventListener("blur", blur);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("click", outside, true);
    // Handle the topmost float before the adjacent file detail hears Escape.
    window.addEventListener("keydown", escape, true);
    return () => {
      modal.disconnect();
      window.clearTimeout(previewFocus);
      window.removeEventListener("blur", blur);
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
