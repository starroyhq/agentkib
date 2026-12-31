// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { changeLocale, initializeI18n } from "@/core/i18n";
import { resetLiquidGlassStoreForTests } from "@/core/liquid-glass";
import { resolveRuntimeAccentTheme } from "@/core/theme";
import type { RuntimeInfo } from "@/core/types";
import { deferred } from "@/test/deferred";
import { AppearanceSettings } from "./AppearanceSettings";

const { setAccentThemePreference, setThemePreference } = vi.hoisted(() => ({
  setAccentThemePreference: vi.fn(),
  setThemePreference: vi.fn(),
}));

vi.mock("@/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/api")>()),
  api: {
    ...(await importOriginal<typeof import("@/core/api")>()).api,
    setAccentThemePreference,
    setThemePreference,
  },
}));

const runtime = {
  effective_theme: "light",
  theme_preference: "light",
  accent_theme_preference: "vtron",
} as RuntimeInfo;

describe("AppearanceSettings", () => {
  beforeAll(() => initializeI18n("en-US"));
  afterEach(async () => {
    cleanup();
    resetLiquidGlassStoreForTests();
    delete (window as { agentkibDesktop?: unknown }).agentkibDesktop;
    await changeLocale("en-US");
  });
  beforeEach(() => {
    vi.clearAllMocks();
    resetLiquidGlassStoreForTests();
    delete (window as { agentkibDesktop?: unknown }).agentkibDesktop;
    window.localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-accent-theme");
  });

  it("renders the 5 unified themes plus Rose as the 6th without internal codenames or trademarks", () => {
    render(<AppearanceSettings runtime={runtime} onChanged={vi.fn()} />);

    expect(screen.getByRole("button", { name: "Light" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Dark" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Follow System" })).toBeTruthy();
    for (const label of ["Graphite", "Cobalt", "Terracotta", "Iris", "Teal", "Rose"]) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }
    expect(
      screen.queryByRole("button", { name: /VTRON|Minimal Neutral|Claude|Sakura/i }),
    ).toBeNull();
    expect(
      screen.queryByText(
        "Applies a coordinated palette to actions, focus, selections, surfaces, and the sidebar.",
      ),
    ).toBeNull();
  });

  it("renders real dark neutral thumbnails in dark mode with page darker than card (D22 §3.1)", () => {
    render(
      <AppearanceSettings
        runtime={{ ...runtime, effective_theme: "dark", theme_preference: "dark" }}
        onChanged={vi.fn()}
      />,
    );
    const previews = document.querySelectorAll<HTMLElement>(".theme-accent-preview");
    expect(previews).toHaveLength(6);
    for (const preview of previews) {
      expect(preview.dataset.previewMode).toBe("dark");
      expect(preview.style.getPropertyValue("--preview-canvas")).toBe("#111215");
      expect(preview.style.getPropertyValue("--preview-card")).toBe("#191b20");
      expect(preview.style.getPropertyValue("--preview-sidebar")).toBe("#15171b");
    }
  });

  it("persists a backend-stored accent selection", async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn();
    const nextRuntime = { ...runtime, accent_theme_preference: "sakura" } as RuntimeInfo;
    setAccentThemePreference.mockResolvedValue(nextRuntime);
    render(<AppearanceSettings runtime={runtime} onChanged={onChanged} />);

    await user.click(screen.getByRole("button", { name: "Rose" }));

    await waitFor(() => expect(setAccentThemePreference).toHaveBeenCalledWith("sakura"));
    expect(onChanged).toHaveBeenCalledWith(nextRuntime);
    expect(document.documentElement.dataset.accentTheme).toBe("sakura");
    expect(window.localStorage.getItem("agentkib.accent-theme")).toBe("sakura");
  });

  it("persists Iris through the same host setter before applying the accent", async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn();
    const saved = deferred<RuntimeInfo>();
    const next = { ...runtime, accent_theme_preference: "violet" } as RuntimeInfo;
    setAccentThemePreference.mockReturnValue(saved.promise);
    render(<AppearanceSettings runtime={runtime} onChanged={onChanged} />);

    await user.click(screen.getByRole("button", { name: "Iris" }));
    expect(setAccentThemePreference).toHaveBeenCalledExactlyOnceWith("violet");
    expect(onChanged).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.accentTheme).not.toBe("violet");

    saved.resolve(next);
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(next));
    expect(document.documentElement.dataset.accentTheme).toBe("violet");
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).toBeNull();
  });

  it("keeps explicit Iris (violet) when rendered with undefined runtime before the same host preference arrives", () => {
    window.localStorage.setItem("agentkib.accent-theme", "violet");
    const marker = JSON.stringify({ theme: "violet", base: "minimal-neutral" });
    window.localStorage.setItem("agentkib.accent-theme.local", marker);
    const onChanged = vi.fn();
    const { rerender } = render(<AppearanceSettings runtime={undefined} onChanged={onChanged} />);

    expect(screen.getByRole("button", { name: "Iris" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Rose" }).getAttribute("aria-pressed")).toBe("false");
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).toBe(marker);

    rerender(
      <AppearanceSettings
        runtime={{ ...runtime, accent_theme_preference: "minimal-neutral" }}
        onChanged={onChanged}
      />,
    );

    expect(screen.getByRole("button", { name: "Iris" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Graphite" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    expect(resolveRuntimeAccentTheme("minimal-neutral")).toBe("violet");
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).toBe(marker);

    rerender(
      <AppearanceSettings
        runtime={{ ...runtime, accent_theme_preference: "vtron" }}
        onChanged={onChanged}
      />,
    );

    expect(screen.getByRole("button", { name: "Cobalt" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).toBe(marker);
  });

  it("persists a selected appearance mode", async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn();
    const nextRuntime = {
      ...runtime,
      effective_theme: "dark",
      theme_preference: "dark",
    } as RuntimeInfo;
    setThemePreference.mockResolvedValue(nextRuntime);
    render(<AppearanceSettings runtime={runtime} onChanged={onChanged} />);

    await user.click(screen.getByRole("button", { name: "Dark" }));

    await waitFor(() => expect(setThemePreference).toHaveBeenCalledWith("dark"));
    expect(onChanged).toHaveBeenCalledWith(nextRuntime);
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("keeps the previous appearance when saving fails", async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn();
    setAccentThemePreference.mockRejectedValue(new Error("preference write failed"));
    document.documentElement.dataset.accentTheme = "vtron";
    window.localStorage.setItem("agentkib.accent-theme", "vtron");
    render(<AppearanceSettings runtime={runtime} onChanged={onChanged} />);

    await user.click(screen.getByRole("button", { name: "Rose" }));

    expect((await screen.findByRole("alert")).textContent).toContain("preference write failed");
    expect(onChanged).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.accentTheme).toBe("vtron");
    expect(window.localStorage.getItem("agentkib.accent-theme")).toBe("vtron");
  });

  it("renders Liquid Glass (Beta) unchecked and disabled on non-macOS 26+ hosts with an info.circle tooltip and zero inline prose", async () => {
    const user = userEvent.setup();
    await changeLocale("zh-CN");
    render(<AppearanceSettings runtime={runtime} onChanged={vi.fn()} />);

    const toggle = screen.getByRole("switch", { name: "Liquid Glass (Beta)" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.hasAttribute("disabled") || toggle.getAttribute("aria-disabled") === "true").toBe(
      true,
    );
    expect(screen.queryByText(/适用于 macOS Tahoe 26/)).toBeNull();

    const infoTrigger = screen.getByRole("button", {
      name: "适用于 macOS Tahoe 26 及以上版本",
    });
    expect(infoTrigger).not.toBeNull();
    await user.hover(infoTrigger);
    const tip = await screen.findByText("适用于 macOS Tahoe 26 及以上版本");
    expect(tip).toBeTruthy();
    expect(tip.textContent?.endsWith("。")).toBe(false);
  });

  it("enables Liquid Glass (Beta) by default on macOS 26+ and syncs toggle state to document dataset", async () => {
    const user = userEvent.setup();
    let current = { supported: true, enabled: true, active: true };
    const setLiquidGlass = vi.fn(async (enabled: boolean) => {
      current = { supported: true, enabled, active: enabled };
      return current;
    });
    (window as { agentkibDesktop?: unknown }).agentkibDesktop = {
      events: { onLiquidGlassChanged: () => () => undefined },
      shell: {
        liquidGlass: vi.fn(async () => current),
        setLiquidGlass,
      },
    };

    render(<AppearanceSettings runtime={runtime} onChanged={vi.fn()} />);

    const toggle = screen.getByRole("switch", { name: "Liquid Glass (Beta)" });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(document.documentElement.dataset.liquidGlass).toBe("true");

    await user.click(toggle);
    await waitFor(() => expect(setLiquidGlass).toHaveBeenCalledExactlyOnceWith(false));
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(document.documentElement.dataset.liquidGlass).toBeUndefined();
  });

  it("adopts the authoritative shell push on slow startup and ignores an earlier unready liquidGlass query arriving late (F1), while surfacing write failures (S4)", async () => {
    const user = userEvent.setup();
    const initialQuery = deferred<{ supported: boolean; enabled: boolean; active: boolean }>();
    let pushListener:
      | ((settings: { supported: boolean; enabled: boolean; active: boolean }) => void)
      | undefined;
    const setLiquidGlass = vi.fn(async () => {
      throw new Error("Liquid Glass write failed");
    });
    (window as { agentkibDesktop?: unknown }).agentkibDesktop = {
      events: {
        onLiquidGlassChanged: (
          listener: (settings: { supported: boolean; enabled: boolean; active: boolean }) => void,
        ) => {
          pushListener = listener;
          return () => {
            pushListener = undefined;
          };
        },
      },
      shell: {
        liquidGlass: vi.fn(() => initialQuery.promise),
        setLiquidGlass,
      },
    };

    render(<AppearanceSettings runtime={runtime} onChanged={vi.fn()} />);
    const toggle = screen.getByRole("switch", { name: "Liquid Glass (Beta)" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    // Shell finishes initializing and broadcasts authoritative macOS 26+ state before initial query settles.
    pushListener?.({ supported: true, enabled: true, active: true });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(document.documentElement.dataset.liquidGlass).toBe("true");

    // Earlier pre-shell query resolves late with all-false; store must not revert.
    initialQuery.resolve({ supported: false, enabled: false, active: false });
    await Promise.resolve();
    await Promise.resolve();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(document.documentElement.dataset.liquidGlass).toBe("true");

    // Toggling off when persistence fails shows an error alert and preserves the checked state.
    await user.click(toggle);
    expect((await screen.findByRole("alert")).textContent).toContain("Liquid Glass write failed");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(document.documentElement.dataset.liquidGlass).toBe("true");
  });

  it("ignores a delayed setLiquidGlass write-back if a newer high-contrast push arrived while in flight", async () => {
    const user = userEvent.setup();
    const heldWrite = deferred<{ supported: boolean; enabled: boolean; active: boolean }>();
    let pushListener:
      | ((settings: { supported: boolean; enabled: boolean; active: boolean }) => void)
      | undefined;
    const setLiquidGlass = vi.fn(() => heldWrite.promise);
    (window as { agentkibDesktop?: unknown }).agentkibDesktop = {
      events: {
        onLiquidGlassChanged: (
          listener: (settings: { supported: boolean; enabled: boolean; active: boolean }) => void,
        ) => {
          pushListener = listener;
          return () => {
            pushListener = undefined;
          };
        },
      },
      shell: {
        liquidGlass: vi.fn(async () => ({ supported: true, enabled: false, active: false })),
        setLiquidGlass,
      },
    };

    render(<AppearanceSettings runtime={runtime} onChanged={vi.fn()} />);
    const toggle = screen.getByRole("switch", { name: "Liquid Glass (Beta)" });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));

    // User toggles Liquid Glass ON; while IPC reply is still held in flight, host enables High Contrast (enabled:true, active:false).
    const clickPromise = user.click(toggle);
    await waitFor(() => expect(setLiquidGlass).toHaveBeenCalledExactlyOnceWith(true));
    pushListener?.({ supported: true, enabled: true, active: false });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(document.documentElement.dataset.liquidGlass).toBeUndefined();

    // Delayed pre-contrast write-back claims active:true; store must ignore the stale write-back.
    heldWrite.resolve({ supported: true, enabled: true, active: true });
    await clickPromise;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(document.documentElement.dataset.liquidGlass).toBeUndefined();
  });
});
