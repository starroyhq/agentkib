import { create } from "zustand";
import { api } from "@/core/api";
import { localizeMessage } from "@/core/i18n";
import { useAppStore } from "@/stores/app-store";
import type { RuntimeInfo } from "@/core/types";

export const DEFAULT_SIDEBAR_WIDTH = 274;
export const MIN_SIDEBAR_WIDTH = 240;
export const MAX_SIDEBAR_WIDTH = 380;
const PRIOR_MAX_SIDEBAR_WIDTH = 400;

export function clampSidebarWidth(value: number) {
  return Number.isFinite(value)
    ? Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(value)))
    : DEFAULT_SIDEBAR_WIDTH;
}

function parseStoredWidth(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_SIDEBAR_WIDTH &&
    value <= PRIOR_MAX_SIDEBAR_WIDTH
    ? Math.min(MAX_SIDEBAR_WIDTH, value)
    : null;
}

interface SidebarWidthState {
  width: number;
  savedWidth: number;
  hasSavedWidth: boolean;
  hydrated: boolean;
  dragging: boolean;
  saving: boolean;
  revision: number;
  error: string;
  hydrate: (value: unknown, revision: number) => void;
  beginResize: () => boolean;
  preview: (width: number) => void;
  cancelResize: () => void;
  save: (width: number, options?: { defaultWidth?: number }) => Promise<void>;
  clearError: () => void;
}

export function resolveSettingsSidebarWidth(
  state: Pick<SidebarWidthState, "dragging" | "saving" | "hasSavedWidth">,
  visibleWidth: number,
  maxWidth: number,
  defaultWidth = 256,
): number {
  return state.dragging || state.saving || state.hasSavedWidth
    ? visibleWidth
    : Math.min(defaultWidth, maxWidth);
}

// Kept outside the route tree: navigation cannot discard an in-flight save.
// preferences.json is authoritative; there is no Chromium-only width preference.
export const useSidebarWidthStore = create<SidebarWidthState>((set, get) => ({
  width: DEFAULT_SIDEBAR_WIDTH,
  savedWidth: DEFAULT_SIDEBAR_WIDTH,
  hasSavedWidth: false,
  hydrated: false,
  dragging: false,
  saving: false,
  revision: 0,
  error: "",
  hydrate: (value, revision) => {
    const state = get();
    if (state.revision !== revision || state.saving || state.dragging) return;
    const explicit = parseStoredWidth(value);
    const width = explicit ?? DEFAULT_SIDEBAR_WIDTH;
    set({ width, savedWidth: width, hasSavedWidth: explicit !== null, hydrated: true });
  },
  beginResize: () => {
    const state = get();
    if (!state.hydrated || state.saving || state.dragging) return false;
    set({ dragging: true, revision: state.revision + 1, error: "" });
    return true;
  },
  preview: (width) => {
    if (get().dragging) set({ width: clampSidebarWidth(width) });
  },
  cancelResize: () => {
    if (get().dragging)
      set((state) => ({
        dragging: false,
        width: state.savedWidth,
        revision: state.revision + 1,
      }));
  },
  save: async (value, options) => {
    const state = get();
    if (!state.hydrated || state.saving) return;
    const width = clampSidebarWidth(value);
    const currentEffectiveSaved = state.hasSavedWidth
      ? state.savedWidth
      : (options?.defaultWidth ?? DEFAULT_SIDEBAR_WIDTH);
    if (width === currentEffectiveSaved) {
      set({
        dragging: false,
        width: state.hasSavedWidth ? width : state.savedWidth,
        revision: state.revision + 1,
        error: "",
      });
      return;
    }
    set({ dragging: false, width, saving: true, revision: state.revision + 1, error: "" });
    try {
      const runtime = await api.setSidebarWidthPreference(width);
      if (runtime.sidebar_width_preference !== width)
        throw new Error("Sidebar width was not saved");
      set({ width, savedWidth: width, hasSavedWidth: true });
      useAppStore
        .getState()
        .setRuntime((current) =>
          current ? { ...current, sidebar_width_preference: width } : current,
        );
    } catch (error) {
      set({ width: state.savedWidth, error: localizeMessage(error) });
    } finally {
      set((current) => ({ saving: false, revision: current.revision + 1 }));
    }
  },
  clearError: () => set({ error: "" }),
}));

export function synchronizeSidebarWidth(runtime: RuntimeInfo, revision: number): RuntimeInfo {
  const state = useSidebarWidthStore.getState();
  if (state.revision !== revision || state.saving || state.dragging) {
    return {
      ...runtime,
      sidebar_width_preference: state.hasSavedWidth ? state.savedWidth : null,
    };
  }
  state.hydrate(runtime.sidebar_width_preference, revision);
  return runtime;
}
