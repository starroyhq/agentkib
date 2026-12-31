import { useSyncExternalStore } from "react";
import type { DesktopApi, LiquidGlassSettings } from "../../electron/api";
import { desktopApi } from "./desktop";

const INACTIVE_SETTINGS: LiquidGlassSettings = Object.freeze({
  supported: false,
  enabled: false,
  active: false,
});

let currentSettings: LiquidGlassSettings = INACTIVE_SETTINGS;
let initialized = false;
let updateEpoch = 0;
let unsubscribeIpc: (() => void) | undefined;
const listeners = new Set<() => void>();

export function optionalDesktopApi(): DesktopApi | undefined {
  try {
    return desktopApi();
  } catch {
    return undefined;
  }
}

function applyDocumentAttribute(settings: LiquidGlassSettings): void {
  if (typeof document === "undefined") return;
  if (settings.active) {
    document.documentElement.dataset.liquidGlass = "true";
  } else {
    delete document.documentElement.dataset.liquidGlass;
  }
}

function publish(next: LiquidGlassSettings): void {
  if (
    currentSettings.supported === next.supported &&
    currentSettings.enabled === next.enabled &&
    currentSettings.active === next.active
  ) {
    applyDocumentAttribute(currentSettings);
    return;
  }
  currentSettings = Object.freeze({
    supported: Boolean(next.supported),
    enabled: Boolean(next.enabled),
    active: Boolean(next.active),
  });
  applyDocumentAttribute(currentSettings);
  for (const listener of listeners) listener();
}

export function initializeLiquidGlassStore(): void {
  if (initialized) return;
  const desktop = optionalDesktopApi();
  if (!desktop?.shell?.liquidGlass) return;
  initialized = true;
  unsubscribeIpc = desktop.events?.onLiquidGlassChanged?.((settings) => {
    if (settings && typeof settings === "object") {
      updateEpoch += 1;
      publish(settings);
    }
  });
  const queryEpoch = updateEpoch;
  void desktop.shell
    .liquidGlass()
    .then((settings) => {
      if (!initialized || updateEpoch !== queryEpoch) return;
      if (settings && typeof settings === "object") publish(settings);
    })
    .catch(() => undefined);
}

export function resetLiquidGlassStoreForTests(): void {
  unsubscribeIpc?.();
  unsubscribeIpc = undefined;
  initialized = false;
  updateEpoch += 1;
  currentSettings = INACTIVE_SETTINGS;
  listeners.clear();
  if (typeof document !== "undefined") {
    delete document.documentElement.dataset.liquidGlass;
  }
}

export function getLiquidGlassSnapshot(): LiquidGlassSettings {
  initializeLiquidGlassStore();
  return currentSettings;
}

export function subscribeLiquidGlass(listener: () => void): () => void {
  initializeLiquidGlassStore();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLiquidGlass(): LiquidGlassSettings {
  return useSyncExternalStore(
    subscribeLiquidGlass,
    getLiquidGlassSnapshot,
    () => INACTIVE_SETTINGS,
  );
}

export async function setLiquidGlassPreference(enabled: boolean): Promise<LiquidGlassSettings> {
  const setter = optionalDesktopApi()?.shell?.setLiquidGlass;
  if (!setter) return currentSettings;
  updateEpoch += 1;
  const writeEpoch = updateEpoch;
  const updated = await setter(enabled);
  if (!initialized || updateEpoch !== writeEpoch) return currentSettings;
  if (updated && typeof updated === "object") publish(updated);
  return currentSettings;
}
