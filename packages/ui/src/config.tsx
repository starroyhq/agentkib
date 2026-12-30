import * as React from "react";

export type UiSurface = "desktop" | "web";

export interface UiConfig {
  surface?: UiSurface;
  closeLabel?: string;
}

export interface UiCloseLabelSource {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => string;
}

export interface UiNativeActionMenuEntry {
  type?: "normal" | "separator" | "checkbox" | "submenu";
  id?: string;
  label?: string;
  enabled?: boolean;
  checked?: boolean;
  accelerator?: string;
  symbol?: string;
  iconDataUrl?: string;
  submenu?: UiNativeActionMenuEntry[];
}

export interface UiNativeActionMenuRequest {
  items: UiNativeActionMenuEntry[];
  x?: number;
  y?: number;
  positioningItem?: number;
}

export interface UiNativeActionMenuSource {
  subscribe?: (listener: () => void) => () => void;
  isActive: () => boolean;
  popup: (request: UiNativeActionMenuRequest) => Promise<string | null>;
}

const UiContext = React.createContext<UiConfig>({});

let defaultCloseLabelSource: UiCloseLabelSource | null = null;
const sourceListeners = new Set<() => void>();

let defaultNativeMenuSource: UiNativeActionMenuSource | null = null;
const nativeMenuListeners = new Set<() => void>();

function subscribeDefaultNativeMenu(listener: () => void) {
  let innerUnsubscribe = defaultNativeMenuSource?.subscribe?.(listener);
  const rebind = () => {
    innerUnsubscribe?.();
    innerUnsubscribe = defaultNativeMenuSource?.subscribe?.(listener);
    listener();
  };
  nativeMenuListeners.add(rebind);
  return () => {
    innerUnsubscribe?.();
    nativeMenuListeners.delete(rebind);
  };
}

function getDefaultNativeMenuActive(): boolean {
  return defaultNativeMenuSource?.isActive() ?? false;
}

export function setUiDefaultNativeActionMenuSource(source: UiNativeActionMenuSource | null) {
  defaultNativeMenuSource = source;
  for (const listener of nativeMenuListeners) listener();
}

function subscribeDefaultCloseLabel(listener: () => void) {
  sourceListeners.add(listener);
  let innerUnsubscribe = defaultCloseLabelSource?.subscribe(listener);
  const rebind = () => {
    innerUnsubscribe?.();
    innerUnsubscribe = defaultCloseLabelSource?.subscribe(listener);
    listener();
  };
  sourceListeners.delete(listener);
  sourceListeners.add(rebind);
  return () => {
    innerUnsubscribe?.();
    sourceListeners.delete(rebind);
  };
}

function getDefaultCloseLabel() {
  return defaultCloseLabelSource?.getSnapshot() ?? "Close";
}

export function setUiDefaultCloseLabelSource(source: UiCloseLabelSource | null) {
  defaultCloseLabelSource = source;
  for (const listener of sourceListeners) listener();
}

export function UiProvider({
  surface,
  closeLabel,
  children,
}: UiConfig & { children: React.ReactNode }) {
  const parent = React.useContext(UiContext);
  const value = React.useMemo<UiConfig>(
    () => ({
      surface: surface ?? parent.surface,
      closeLabel: closeLabel ?? parent.closeLabel,
    }),
    [surface, parent.surface, closeLabel, parent.closeLabel],
  );
  return <UiContext value={value}>{children}</UiContext>;
}

export function useUiSurface(explicit?: UiSurface): UiSurface {
  const config = React.useContext(UiContext);
  return explicit ?? config.surface ?? "desktop";
}

export function useUiCloseLabel(explicit?: string): string {
  const config = React.useContext(UiContext);
  const registered = React.useSyncExternalStore(
    subscribeDefaultCloseLabel,
    getDefaultCloseLabel,
    getDefaultCloseLabel,
  );
  return explicit ?? config.closeLabel ?? registered;
}

export function useUiNativeActionMenu(
  explicitSurface?: UiSurface,
): UiNativeActionMenuSource | undefined {
  const surface = useUiSurface(explicitSurface);
  const active = React.useSyncExternalStore(
    subscribeDefaultNativeMenu,
    getDefaultNativeMenuActive,
    () => false,
  );
  if (surface === "web" || !active || !defaultNativeMenuSource) return undefined;
  return defaultNativeMenuSource;
}
