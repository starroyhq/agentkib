"use client";

import * as React from "react";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";

import { cn } from "cn";
import { ChevronRightIcon, CheckIcon, LoaderCircleIcon } from "lucide-react";
import {
  useUiNativeActionMenu,
  useUiSurface,
  type UiNativeActionMenuSource,
  type UiSurface,
} from "./config";
import {
  NATIVE_MENU_MAX_ACCELERATOR_LENGTH,
  NATIVE_MENU_MAX_DEPTH,
  NATIVE_MENU_MAX_ID_LENGTH,
  NATIVE_MENU_MAX_ITEMS,
  NATIVE_MENU_MAX_LABEL_LENGTH,
  collectStagedNativeMenuItems,
} from "./native-menu-staging";

export {
  NATIVE_MENU_MAX_ACCELERATOR_LENGTH,
  NATIVE_MENU_MAX_DEPTH,
  NATIVE_MENU_MAX_ID_LENGTH,
  NATIVE_MENU_MAX_ITEMS,
  NATIVE_MENU_MAX_LABEL_LENGTH,
};

/**
 * Initial open uses a short 120ms silent snapshot cap (well below the 300ms silent UI threshold)
 * so immediate local actions (Pin, Mark as read, Copy ID, Open workspace) are never blocked.
 * Explicit user Retry waits for the full capability read window (15.1s > 15s read timeout) and
 * displays an in-place spinner on the trigger once waiting exceeds 300ms.
 */
const CAPABILITY_SNAPSHOT_WAIT_MS = 120;
const CAPABILITY_RETRY_WAIT_MS = 15_100;
const RETRY_SPINNER_DELAY_MS = 300;

interface RegisteredNativeMenuAction {
  invoke: () => void;
  shouldKeepOpen: () => boolean;
}

type NativeMenuActionSnapshotter = () => RegisteredNativeMenuAction;

interface NativeMenuSessionContextValue {
  isOpen: boolean;
  isRetrying: boolean;
  showRetrySpinner: boolean;
  openEpoch: number;
  triggerRef: React.MutableRefObject<HTMLElement | null>;
  getSource: () => UiNativeActionMenuSource | undefined;
  isStillOpen: (epoch: number) => boolean;
  registerAction: (id: string, snapshot: NativeMenuActionSnapshotter) => () => void;
  snapshotActions: () => Map<string, RegisteredNativeMenuAction>;
  setRetrying: (epoch: number, retrying: boolean) => void;
  closeMenu: () => void;
  switchToDom: (epoch: number) => void;
}

const NativeMenuSessionContext = React.createContext<NativeMenuSessionContextValue | null>(null);
const NativeMenuStagingContext = React.createContext(false);
const NativeRadioGroupContext = React.createContext<{
  value?: unknown;
  onValueChange?: (value: never, eventDetails: never) => void;
} | null>(null);

function assignRef<T>(ref: React.Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === "function") ref(value);
  else (ref as React.MutableRefObject<T | null>).current = value;
}

function resolveAnchorCoordinates(
  anchor: MenuPrimitive.Positioner.Props["anchor"],
  triggerEl: HTMLElement | null,
  side: MenuPrimitive.Positioner.Props["side"],
): { x?: number; y?: number } {
  let rect: Pick<DOMRectReadOnly, "left" | "top" | "bottom" | "width" | "height"> | undefined;
  const candidate =
    typeof anchor === "function"
      ? anchor()
      : anchor && typeof anchor === "object" && "current" in anchor
        ? anchor.current
        : anchor;
  if (candidate && typeof candidate === "object" && "getBoundingClientRect" in candidate) {
    rect = candidate.getBoundingClientRect();
  } else if (triggerEl) {
    rect = triggerEl.getBoundingClientRect();
  }
  if (!rect) return {};
  if (rect.width === 0 && rect.height === 0) {
    return { x: Math.round(rect.left), y: Math.round(rect.top) };
  }
  return {
    x: Math.round(rect.left),
    y: Math.round(side === "top" ? rect.top - 4 : rect.bottom + 4),
  };
}

function DropdownMenu({
  open,
  defaultOpen,
  onOpenChange,
  nativeMenu = true,
  ...props
}: MenuPrimitive.Root.Props & {
  /** Set to false on rich custom pickers that must stay in-DOM even when macOS 26 NSMenu is active. */
  nativeMenu?: boolean;
}) {
  const nativeSource = useUiNativeActionMenu();
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(Boolean(defaultOpen));
  const [domOverrideEpoch, setDomOverrideEpoch] = React.useState(0);
  const [retryingEpoch, setRetryingEpoch] = React.useState(0);
  const [retrySpinnerEpoch, setRetrySpinnerEpoch] = React.useState(0);
  const triggerRef = React.useRef<HTMLElement | null>(null);
  const actionsRef = React.useRef(new Map<string, NativeMenuActionSnapshotter>());

  const isControlled = open !== undefined;
  const isOpen = isControlled ? Boolean(open) : uncontrolledOpen;

  const prevIsOpenRef = React.useRef(false);
  const openEpochRef = React.useRef(0);
  if (isOpen && !prevIsOpenRef.current) {
    openEpochRef.current += 1;
  }
  prevIsOpenRef.current = isOpen;
  const openEpoch = openEpochRef.current;

  const forceDomForCurrentOpen = isOpen && domOverrideEpoch === openEpoch;
  const useNative = nativeMenu !== false && nativeSource !== undefined && !forceDomForCurrentOpen;
  const isRetrying = useNative && isOpen && retryingEpoch === openEpoch;
  const showRetrySpinner = isRetrying && retrySpinnerEpoch === openEpoch;

  React.useEffect(() => {
    if (!isRetrying) return;
    const timer = setTimeout(() => {
      setRetrySpinnerEpoch(openEpoch);
    }, RETRY_SPINNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isRetrying, openEpoch]);

  const isControlledRef = React.useRef(isControlled);
  isControlledRef.current = isControlled;
  const onOpenChangeRef = React.useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const sourceRef = React.useRef(nativeSource);
  sourceRef.current = nativeSource;
  const isOpenRef = React.useRef(isOpen);
  isOpenRef.current = isOpen;
  const domOverrideEpochRef = React.useRef(domOverrideEpoch);
  domOverrideEpochRef.current = domOverrideEpoch;

  const setNativeOpen = React.useCallback(
    (
      next: boolean,
      eventDetails?: Parameters<NonNullable<MenuPrimitive.Root.Props["onOpenChange"]>>[1],
    ) => {
      if (!isControlledRef.current) setUncontrolledOpen(next);
      onOpenChangeRef.current?.(
        next,
        (eventDetails ?? {
          reason: "none",
          event: new Event("change"),
          cancel: () => undefined,
          allowPropagation: () => undefined,
          isCanceled: false,
          isPropagationAllowed: false,
        }) as never,
      );
    },
    [],
  );

  const registerAction = React.useCallback((id: string, snapshot: NativeMenuActionSnapshotter) => {
    actionsRef.current.set(id, snapshot);
    return () => {
      if (actionsRef.current.get(id) === snapshot) {
        actionsRef.current.delete(id);
      }
    };
  }, []);

  const snapshotActions = React.useCallback(() => {
    const frozen = new Map<string, RegisteredNativeMenuAction>();
    for (const [id, build] of actionsRef.current.entries()) {
      frozen.set(id, build());
    }
    return frozen;
  }, []);
  const setRetrying = React.useCallback((epoch: number, retrying: boolean) => {
    if (!retrying) {
      setRetryingEpoch((current) => (current === epoch ? 0 : current));
      setRetrySpinnerEpoch((current) => (current === epoch ? 0 : current));
      return;
    }
    if (isOpenRef.current && openEpochRef.current === epoch) {
      setRetryingEpoch(epoch);
    }
  }, []);
  const getSource = React.useCallback(() => sourceRef.current, []);
  const isStillOpen = React.useCallback(
    (epoch: number) =>
      isOpenRef.current && openEpochRef.current === epoch && domOverrideEpochRef.current !== epoch,
    [],
  );
  const closeMenu = React.useCallback(() => {
    setRetryingEpoch(0);
    setRetrySpinnerEpoch(0);
    setNativeOpen(false);
  }, [setNativeOpen]);
  const switchToDom = React.useCallback((epoch: number) => {
    if (isOpenRef.current && openEpochRef.current === epoch) {
      setRetryingEpoch(0);
      setRetrySpinnerEpoch(0);
      domOverrideEpochRef.current = epoch;
      setDomOverrideEpoch(epoch);
    }
  }, []);

  const sessionValue = React.useMemo<NativeMenuSessionContextValue | null>(
    () =>
      useNative
        ? {
            isOpen,
            isRetrying,
            showRetrySpinner,
            openEpoch,
            triggerRef,
            getSource,
            isStillOpen,
            registerAction,
            snapshotActions,
            setRetrying,
            closeMenu,
            switchToDom,
          }
        : null,
    [
      useNative,
      isOpen,
      isRetrying,
      showRetrySpinner,
      openEpoch,
      getSource,
      isStillOpen,
      registerAction,
      snapshotActions,
      setRetrying,
      closeMenu,
      switchToDom,
    ],
  );

  if (!useNative) {
    if (forceDomForCurrentOpen) {
      return (
        <NativeMenuSessionContext value={null}>
          <MenuPrimitive.Root
            data-slot="dropdown-menu"
            open={isOpen}
            onOpenChange={(next, details) => {
              if (!isControlledRef.current) setUncontrolledOpen(next);
              onOpenChangeRef.current?.(next, details);
            }}
            {...props}
          />
        </NativeMenuSessionContext>
      );
    }
    return (
      <NativeMenuSessionContext value={null}>
        <MenuPrimitive.Root
          data-slot="dropdown-menu"
          open={open}
          defaultOpen={defaultOpen}
          onOpenChange={onOpenChange}
          {...props}
        />
      </NativeMenuSessionContext>
    );
  }

  return (
    <NativeMenuSessionContext value={sessionValue}>
      <MenuPrimitive.Root
        data-slot="dropdown-menu"
        open={false}
        onOpenChange={(next, details) => {
          if (next) setNativeOpen(true, details);
        }}
        {...props}
      />
    </NativeMenuSessionContext>
  );
}

function DropdownMenuPortal({ ...props }: MenuPrimitive.Portal.Props) {
  const staging = React.useContext(NativeMenuStagingContext);
  if (staging) return <>{props.children}</>;
  return <MenuPrimitive.Portal data-slot="dropdown-menu-portal" {...props} />;
}

function DropdownMenuTrigger({
  ref,
  children,
  disabled,
  ...props
}: MenuPrimitive.Trigger.Props & { ref?: React.Ref<HTMLButtonElement> }) {
  const nativeSession = React.useContext(NativeMenuSessionContext);
  const mergedRef = React.useCallback(
    (node: HTMLButtonElement | null) => {
      assignRef(ref, node);
      if (nativeSession) nativeSession.triggerRef.current = node;
    },
    [ref, nativeSession],
  );
  const retrying = Boolean(nativeSession?.isRetrying);
  const showSpinner = Boolean(nativeSession?.showRetrySpinner);
  return (
    <MenuPrimitive.Trigger
      ref={mergedRef}
      data-slot="dropdown-menu-trigger"
      disabled={disabled || retrying}
      {...(nativeSession
        ? {
            "aria-expanded": nativeSession.isOpen,
            "aria-busy": retrying || undefined,
            "data-popup-open": nativeSession.isOpen ? "" : undefined,
            "data-retrying": retrying ? "" : undefined,
          }
        : {})}
      {...props}
    >
      {showSpinner ? (
        <LoaderCircleIcon
          data-native-menu-retry-spinner=""
          className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
          aria-hidden="true"
        />
      ) : (
        children
      )}
    </MenuPrimitive.Trigger>
  );
}

function DropdownMenuContent({
  anchor,
  align = "start",
  alignOffset = 0,
  side = "bottom",
  sideOffset = 4,
  className,
  positionerClassName,
  surface,
  finalFocus,
  children,
  ...props
}: MenuPrimitive.Popup.Props &
  Pick<
    MenuPrimitive.Positioner.Props,
    "anchor" | "align" | "alignOffset" | "side" | "sideOffset"
  > & {
    positionerClassName?: string;
    surface?: UiSurface;
  }) {
  const resolvedSurface = useUiSurface(surface);
  const nativeSession = React.useContext(NativeMenuSessionContext);
  const inStaging = React.useContext(NativeMenuStagingContext);
  const stagingRef = React.useRef<HTMLDivElement | null>(null);
  const nativeSessionRef = React.useRef(nativeSession);
  nativeSessionRef.current = nativeSession;
  const anchorRef = React.useRef(anchor);
  anchorRef.current = anchor;
  const sideRef = React.useRef(side);
  sideRef.current = side;
  const finalFocusRef = React.useRef(finalFocus);
  finalFocusRef.current = finalFocus;

  const hasNativeSession = nativeSession !== null;
  const nativeOpen = Boolean(nativeSession?.isOpen);
  const nativeEpoch = nativeSession?.openEpoch ?? 0;

  React.useEffect(() => {
    const session = nativeSessionRef.current;
    if (!hasNativeSession || !nativeOpen || !session || inStaging || resolvedSurface === "web") {
      return;
    }
    const container = stagingRef.current;
    if (!container) return;

    let disposed = false;

    const waitIfBusy = (budgetMs: number): Promise<void> => {
      const root = stagingRef.current;
      if (!root || !root.querySelector('[data-busy="true"]')) return Promise.resolve();
      return new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          observer.disconnect();
          resolve();
        };
        const observer = new MutationObserver(() => {
          if (!stagingRef.current?.querySelector('[data-busy="true"]')) finish();
        });
        observer.observe(root, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["data-busy", "data-disabled", "data-capability-error"],
        });
        const timer = setTimeout(finish, budgetMs);
      });
    };

    const waitForRetryCommit = (): Promise<void> =>
      new Promise<void>((resolve) => {
        const root = stagingRef.current;
        if (!root) {
          resolve();
          return;
        }
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          observer.disconnect();
          resolve();
        };
        const observer = new MutationObserver(() => done());
        observer.observe(root, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["data-busy", "data-disabled", "data-capability-error"],
        });
        const timer = setTimeout(done, 16);
      });

    const restoreFinalFocus = (selectedId: string | null) => {
      queueMicrotask(() => {
        const focusProp = finalFocusRef.current;
        if (typeof focusProp === "function") {
          const target = focusProp("menu" as never);
          if (target instanceof HTMLElement) {
            target.focus({ preventScroll: true });
          } else if (
            target === true &&
            selectedId === null &&
            document.activeElement === document.body
          ) {
            session.triggerRef.current?.focus({ preventScroll: true });
          }
        } else if (focusProp && typeof focusProp === "object" && "current" in focusProp) {
          focusProp.current?.focus({ preventScroll: true });
        }
      });
    };

    void (async () => {
      let waitBudgetMs = CAPABILITY_SNAPSHOT_WAIT_MS;
      while (!disposed && session.isStillOpen(nativeEpoch)) {
        await waitIfBusy(waitBudgetMs);
        if (disposed || !session.isStillOpen(nativeEpoch) || !stagingRef.current) return;

        const { items, exceedsBounds } = await collectStagedNativeMenuItems(stagingRef.current);
        if (disposed || !session.isStillOpen(nativeEpoch)) return;

        if (exceedsBounds) {
          // Fallback: Exceeding native IPC menu bounds renders the complete untrimmed DOM menu.
          session.switchToDom(nativeEpoch);
          return;
        }
        if (items.length === 0) {
          session.closeMenu();
          return;
        }

        const source = session.getSource();
        if (!source) {
          // Fallback: Losing the native menu source before popup renders the DOM menu.
          session.switchToDom(nativeEpoch);
          return;
        }

        session.setRetrying(nativeEpoch, false);
        const stagedActions = session.snapshotActions();

        const coords = resolveAnchorCoordinates(
          anchorRef.current,
          session.triggerRef.current,
          sideRef.current,
        );
        let selectedId: string | null = null;
        try {
          selectedId = await source.popup({
            items,
            ...coords,
          });
        } catch {
          selectedId = null;
        }
        if (disposed || !session.isStillOpen(nativeEpoch)) return;

        if (selectedId) {
          const entry = stagedActions.get(selectedId);
          if (entry) {
            const keepOpen = entry.shouldKeepOpen();
            if (keepOpen) {
              session.setRetrying(nativeEpoch, true);
            }
            entry.invoke();
            if (keepOpen && !disposed && session.isStillOpen(nativeEpoch)) {
              await waitForRetryCommit();
              waitBudgetMs = CAPABILITY_RETRY_WAIT_MS;
              continue;
            }
            session.setRetrying(nativeEpoch, false);
          }
        }

        session.closeMenu();
        restoreFinalFocus(selectedId);
        return;
      }
    })();

    return () => {
      disposed = true;
      session.setRetrying(nativeEpoch, false);
    };
  }, [hasNativeSession, nativeOpen, nativeEpoch, inStaging, resolvedSurface]);

  if (inStaging) {
    return <div data-native-menu="sub-content">{children}</div>;
  }

  if (nativeSession && resolvedSurface !== "web") {
    if (!nativeSession.isOpen) return null;
    return (
      <NativeMenuStagingContext value={true}>
        <div ref={stagingRef} hidden aria-hidden="true" data-native-menu-staging="">
          {children}
        </div>
      </NativeMenuStagingContext>
    );
  }

  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner
        anchor={anchor}
        className={cn("isolate z-50 outline-none", positionerClassName)}
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
      >
        <MenuPrimitive.Popup
          data-slot="dropdown-menu-content"
          finalFocus={finalFocus}
          className={cn(
            resolvedSurface === "web"
              ? "z-50 max-h-(--available-height) w-(--anchor-width) min-w-32 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:overflow-hidden data-closed:fade-out-0 data-closed:zoom-out-95"
              : "z-50 max-h-(--available-height) w-(--anchor-width) min-w-36 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-xl bg-popover p-1.5 text-popover-foreground shadow-lg ring-1 ring-border/80 duration-100 outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:overflow-hidden data-closed:fade-out-0 data-closed:zoom-out-95",
            className,
          )}
          {...props}
        >
          {children}
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

function DropdownMenuGroup({ ...props }: MenuPrimitive.Group.Props) {
  const staging = React.useContext(NativeMenuStagingContext);
  if (staging) return <div>{props.children}</div>;
  return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />;
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: MenuPrimitive.GroupLabel.Props & {
  inset?: boolean;
}) {
  const staging = React.useContext(NativeMenuStagingContext);
  if (staging) {
    const ariaLabel = (props as { "aria-label"?: string })["aria-label"];
    const title = (props as { title?: string }).title;
    return (
      <div data-native-menu="label" aria-label={ariaLabel} title={title}>
        {props.children}
      </div>
    );
  }
  return (
    <MenuPrimitive.GroupLabel
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn(
        "px-1.5 py-1 text-xs font-medium text-muted-foreground data-inset:pl-7",
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  disabled,
  closeOnClick,
  onClick,
  children,
  ...props
}: MenuPrimitive.Item.Props & {
  inset?: boolean;
  variant?: "default" | "destructive";
}) {
  const staging = React.useContext(NativeMenuStagingContext);
  const nativeSession = React.useContext(NativeMenuSessionContext);
  const itemId = React.useId();
  const capabilityError = Boolean(
    (props as { "data-capability-error"?: boolean })["data-capability-error"],
  );
  const onClickRef = React.useRef(onClick);
  onClickRef.current = onClick;
  const disabledRef = React.useRef(disabled);
  disabledRef.current = disabled;
  const capabilityErrorRef = React.useRef(capabilityError);
  capabilityErrorRef.current = capabilityError;
  const closeOnClickRef = React.useRef(closeOnClick);
  closeOnClickRef.current = closeOnClick;

  React.useLayoutEffect(() => {
    if (!staging || !nativeSession) return;
    return nativeSession.registerAction(itemId, () => {
      const capturedOnClick = onClickRef.current;
      const capturedDisabled = Boolean(disabledRef.current || capabilityErrorRef.current);
      const capturedKeepOpen = closeOnClickRef.current === false;
      return {
        shouldKeepOpen: () => capturedKeepOpen,
        invoke: () => {
          if (capturedDisabled) return;
          const syntheticEvent = {
            preventDefault: () => undefined,
            stopPropagation: () => undefined,
            defaultPrevented: false,
            currentTarget: nativeSession.triggerRef.current,
            target: nativeSession.triggerRef.current,
          };
          capturedOnClick?.(syntheticEvent as never);
        },
      };
    });
  }, [staging, nativeSession, itemId]);

  if (staging) {
    const busy = Boolean((props as { "aria-busy"?: boolean })["aria-busy"]);
    const shortcut = (props as { "data-shortcut"?: string })["data-shortcut"];
    const ariaLabel = (props as { "aria-label"?: string })["aria-label"];
    const title = (props as { title?: string }).title;
    return (
      <div
        data-native-menu="item"
        data-item-id={itemId}
        data-disabled={disabled ? "true" : undefined}
        data-busy={busy ? "true" : undefined}
        data-capability-error={capabilityError ? "true" : undefined}
        data-shortcut={shortcut}
        aria-label={ariaLabel}
        title={title}
      >
        {children}
      </div>
    );
  }

  return (
    <MenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      disabled={disabled}
      closeOnClick={closeOnClick}
      onClick={onClick}
      className={cn(
        "group/dropdown-menu-item relative flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-inset:pl-7 data-[variant=destructive]:text-destructive-text data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive-text dark:data-[variant=destructive]:focus:bg-destructive/20 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 data-[variant=destructive]:*:[svg]:text-destructive-icon",
        className,
      )}
      {...props}
    >
      {children}
    </MenuPrimitive.Item>
  );
}

function DropdownMenuSub({ ...props }: MenuPrimitive.SubmenuRoot.Props) {
  const staging = React.useContext(NativeMenuStagingContext);
  if (staging) return <div data-native-menu="submenu">{props.children}</div>;
  return <MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" {...props} />;
}

function DropdownMenuSubTrigger({
  className,
  inset,
  disabled,
  children,
  ...props
}: MenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean;
}) {
  const staging = React.useContext(NativeMenuStagingContext);
  if (staging) {
    const ariaLabel = (props as { "aria-label"?: string })["aria-label"];
    const title = (props as { title?: string }).title;
    return (
      <div
        data-native-menu="sub-trigger"
        data-disabled={disabled ? "true" : undefined}
        aria-label={ariaLabel}
        title={title}
      >
        {children}
      </div>
    );
  }
  return (
    <MenuPrimitive.SubmenuTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      disabled={disabled}
      className={cn(
        "flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-inset:pl-7 data-popup-open:bg-accent data-popup-open:text-accent-foreground data-open:bg-accent data-open:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto" />
    </MenuPrimitive.SubmenuTrigger>
  );
}

function DropdownMenuSubContent({
  align = "start",
  alignOffset = -3,
  side = "right",
  sideOffset = 0,
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuContent>) {
  const staging = React.useContext(NativeMenuStagingContext);
  if (staging) {
    return <div data-native-menu="sub-content">{props.children}</div>;
  }
  return (
    <DropdownMenuContent
      data-slot="dropdown-menu-sub-content"
      className={cn(
        "w-auto min-w-[96px] rounded-lg bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10 duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
        className,
      )}
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      {...props}
    />
  );
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  disabled,
  closeOnClick,
  onCheckedChange,
  onClick,
  inset,
  ...props
}: MenuPrimitive.CheckboxItem.Props & {
  inset?: boolean;
}) {
  const staging = React.useContext(NativeMenuStagingContext);
  const nativeSession = React.useContext(NativeMenuSessionContext);
  const itemId = React.useId();
  const checkedRef = React.useRef(checked);
  checkedRef.current = checked;
  const onCheckedChangeRef = React.useRef(onCheckedChange);
  onCheckedChangeRef.current = onCheckedChange;
  const onClickRef = React.useRef(onClick);
  onClickRef.current = onClick;
  const disabledRef = React.useRef(disabled);
  disabledRef.current = disabled;
  const closeOnClickRef = React.useRef(closeOnClick);
  closeOnClickRef.current = closeOnClick;

  React.useLayoutEffect(() => {
    if (!staging || !nativeSession) return;
    return nativeSession.registerAction(itemId, () => {
      const capturedDisabled = Boolean(disabledRef.current);
      const capturedKeepOpen = closeOnClickRef.current === false;
      const capturedOnClick = onClickRef.current;
      const capturedOnCheckedChange = onCheckedChangeRef.current;
      const capturedChecked = Boolean(checkedRef.current);
      return {
        shouldKeepOpen: () => capturedKeepOpen,
        invoke: () => {
          if (capturedDisabled) return;
          const syntheticEvent = {
            preventDefault: () => undefined,
            stopPropagation: () => undefined,
          };
          capturedOnClick?.(syntheticEvent as never);
          capturedOnCheckedChange?.(!capturedChecked, {
            reason: "item-press",
            event: new Event("click"),
            cancel: () => undefined,
            allowPropagation: () => undefined,
            isCanceled: false,
            isPropagationAllowed: false,
          } as never);
        },
      };
    });
  }, [staging, nativeSession, itemId]);

  if (staging) {
    const ariaLabel = (props as { "aria-label"?: string })["aria-label"];
    const title = (props as { title?: string }).title;
    return (
      <div
        data-native-menu="checkbox"
        data-item-id={itemId}
        data-checked={checked ? "true" : undefined}
        data-disabled={disabled ? "true" : undefined}
        aria-label={ariaLabel}
        title={title}
      >
        {children}
      </div>
    );
  }

  return (
    <MenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      data-inset={inset}
      disabled={disabled}
      closeOnClick={closeOnClick}
      onCheckedChange={onCheckedChange}
      onClick={onClick}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md py-1 pr-8 pl-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      checked={checked}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-checkbox-item-indicator"
      >
        <MenuPrimitive.CheckboxItemIndicator>
          <CheckIcon />
        </MenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  );
}

function DropdownMenuRadioGroup({
  value,
  onValueChange,
  children,
  ...props
}: MenuPrimitive.RadioGroup.Props) {
  const staging = React.useContext(NativeMenuStagingContext);
  if (staging) {
    return (
      <NativeRadioGroupContext
        value={{
          value,
          onValueChange: onValueChange as never,
        }}
      >
        <div>{children}</div>
      </NativeRadioGroupContext>
    );
  }
  return (
    <MenuPrimitive.RadioGroup
      data-slot="dropdown-menu-radio-group"
      value={value}
      onValueChange={onValueChange}
      {...props}
    >
      {children}
    </MenuPrimitive.RadioGroup>
  );
}

function DropdownMenuRadioItem({
  className,
  children,
  value,
  disabled,
  closeOnClick,
  onClick,
  inset,
  ...props
}: MenuPrimitive.RadioItem.Props & {
  inset?: boolean;
}) {
  const staging = React.useContext(NativeMenuStagingContext);
  const nativeSession = React.useContext(NativeMenuSessionContext);
  const radioGroup = React.useContext(NativeRadioGroupContext);
  const itemId = React.useId();
  const radioRef = React.useRef(radioGroup);
  radioRef.current = radioGroup;
  const valueRef = React.useRef(value);
  valueRef.current = value;
  const onClickRef = React.useRef(onClick);
  onClickRef.current = onClick;
  const disabledRef = React.useRef(disabled);
  disabledRef.current = disabled;
  const closeOnClickRef = React.useRef(closeOnClick);
  closeOnClickRef.current = closeOnClick;

  React.useLayoutEffect(() => {
    if (!staging || !nativeSession) return;
    return nativeSession.registerAction(itemId, () => {
      const capturedDisabled = Boolean(disabledRef.current);
      const capturedKeepOpen = closeOnClickRef.current === false;
      const capturedOnClick = onClickRef.current;
      const capturedOnValueChange = radioRef.current?.onValueChange;
      const capturedValue = valueRef.current;
      return {
        shouldKeepOpen: () => capturedKeepOpen,
        invoke: () => {
          if (capturedDisabled) return;
          capturedOnClick?.({
            preventDefault: () => undefined,
            stopPropagation: () => undefined,
          } as never);
          capturedOnValueChange?.(
            capturedValue as never,
            {
              reason: "item-press",
              event: new Event("click"),
              cancel: () => undefined,
              allowPropagation: () => undefined,
              isCanceled: false,
              isPropagationAllowed: false,
            } as never,
          );
        },
      };
    });
  }, [staging, nativeSession, itemId]);

  if (staging) {
    const isChecked = radioGroup !== null && radioGroup.value === value;
    const ariaLabel = (props as { "aria-label"?: string })["aria-label"];
    const title = (props as { title?: string }).title;
    return (
      <div
        data-native-menu="checkbox"
        data-item-id={itemId}
        data-checked={isChecked ? "true" : undefined}
        data-disabled={disabled ? "true" : undefined}
        aria-label={ariaLabel}
        title={title}
      >
        {children}
      </div>
    );
  }

  return (
    <MenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      data-inset={inset}
      value={value}
      disabled={disabled}
      closeOnClick={closeOnClick}
      onClick={onClick}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md py-1 pr-8 pl-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-radio-item-indicator"
      >
        <MenuPrimitive.RadioItemIndicator>
          <CheckIcon />
        </MenuPrimitive.RadioItemIndicator>
      </span>
      {children}
    </MenuPrimitive.RadioItem>
  );
}

function DropdownMenuSeparator({ className, ...props }: MenuPrimitive.Separator.Props) {
  const staging = React.useContext(NativeMenuStagingContext);
  if (staging) return <div data-native-menu="separator" />;
  return (
    <MenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn("-mx-1 my-1 h-px bg-border", className)}
      {...props}
    />
  );
}

function DropdownMenuShortcut({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(
        "ml-auto text-xs tracking-widest text-muted-foreground group-focus/dropdown-menu-item:text-accent-foreground",
        className,
      )}
      {...props}
    />
  );
}

export {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
};
