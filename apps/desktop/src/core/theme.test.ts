// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACCENT_THEME_IDS,
  accentThemePreference,
  applyAccentTheme,
  applyTheme,
  accentThemeToMigrate,
  cacheAccentTheme,
  cacheEffectiveTheme,
  cachedEffectiveTheme,
  resolveRuntimeAccentTheme,
  systemTheme,
} from "./theme";

function seedLocalIris(base: string | null) {
  window.localStorage.setItem("agentkib.accent-theme", "violet");
  window.localStorage.setItem(
    "agentkib.accent-theme.local",
    JSON.stringify({ theme: "violet", base }),
  );
}

describe("theme runtime", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-accent-theme");
    document.documentElement.style.colorScheme = "";
    window.localStorage.clear();
  });

  it("exposes the 5 unified themes plus Sakura as the 6th theme in canonical order", () => {
    expect(ACCENT_THEME_IDS).toEqual([
      "minimal-neutral",
      "vtron",
      "claude",
      "violet",
      "ocean-breeze",
      "sakura",
    ]);
  });

  it("uses the browser system appearance when no saved preference exists", () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn().mockReturnValue({ matches: true }),
    });

    expect(systemTheme()).toBe("light");
  });

  it("applies the effective theme to native form controls before rendering", () => {
    applyTheme("dark");

    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("defaults fresh Desktop installs to Graphite Neutral (minimal-neutral)", () => {
    expect(accentThemePreference()).toBe("minimal-neutral");
  });

  it("restores a valid saved accent, maps legacy violet without local marker to sakura, and ignores prototype keys", () => {
    window.localStorage.setItem("agentkib.accent-theme", "sakura");
    expect(accentThemePreference()).toBe("sakura");

    // Pre-D22 Desktop builds cached Sakura under the "violet" ID with no local Iris marker.
    window.localStorage.setItem("agentkib.accent-theme", "violet");
    expect(accentThemePreference()).toBe("sakura");
    expect(accentThemeToMigrate(null)).toBe("sakura");

    // Explicit new Iris selection sets the local marker so restarts stay on Iris ("violet").
    seedLocalIris("minimal-neutral");
    expect(accentThemePreference()).toBe("violet");
    expect(accentThemeToMigrate(null)).toBe("violet");

    window.localStorage.clear();
    for (const bad of ["unknown", "constructor", "__proto__", "toString", "hasOwnProperty"]) {
      window.localStorage.setItem("agentkib.accent-theme", bad);
      expect(accentThemePreference()).toBe("minimal-neutral");
      expect(accentThemeToMigrate(null)).toBe("minimal-neutral");
      expect(window.localStorage.getItem("agentkib.accent-theme")).toBe(bad);
    }
  });

  it.each([
    ["black", "minimal-neutral"],
    ["neutral", "minimal-neutral"],
    ["sky", "vtron"],
    ["blue", "vtron"],
    ["claude", "claude"],
    ["terracotta", "claude"],
    ["violet", "sakura"],
    ["emerald", "ocean-breeze"],
    ["teal", "ocean-breeze"],
    ["green", "ocean-breeze"],
    ["sakura", "sakura"],
    ["rose", "sakura"],
  ] as const)("maps saved accent %s to %s without forced reset", (stored, current) => {
    window.localStorage.setItem("agentkib.accent-theme", stored);

    const resolved = accentThemePreference();
    cacheAccentTheme(resolved);

    expect(resolved).toBe(current);
    expect(window.localStorage.getItem("agentkib.accent-theme")).toBe(current);
  });

  it("retains local Iris (violet) choice bound to the current Runtime accent and yields when Runtime changes", () => {
    seedLocalIris("minimal-neutral");
    expect(resolveRuntimeAccentTheme(undefined)).toBe("violet");
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).toBe(
      JSON.stringify({ theme: "violet", base: "minimal-neutral" }),
    );
    expect(resolveRuntimeAccentTheme("minimal-neutral")).toBe("violet");
    expect(resolveRuntimeAccentTheme("vtron")).toBe("vtron");

    // When chosen before the host had a saved preference, bind to the initialized default and keep Iris.
    seedLocalIris(null);
    expect(resolveRuntimeAccentTheme("minimal-neutral")).toBe("violet");
    expect(resolveRuntimeAccentTheme("vtron")).toBe("vtron");
  });

  it("restores the cached host Iris accent without relying on a renderer-only marker", () => {
    cacheAccentTheme("violet");

    expect(window.localStorage.getItem("agentkib.accent-theme")).toBe("iris");
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).toBeNull();
    expect(accentThemePreference()).toBe("violet");
    expect(resolveRuntimeAccentTheme("violet")).toBe("violet");
    expect(accentThemeToMigrate("violet")).toBeUndefined();
  });

  it("applies and caches the selected accent independently", () => {
    applyAccentTheme("ocean-breeze");

    expect(document.documentElement.dataset.accentTheme).toBe("ocean-breeze");
    expect(window.localStorage.getItem("agentkib.accent-theme")).toBeNull();

    cacheAccentTheme("ocean-breeze");
    expect(window.localStorage.getItem("agentkib.accent-theme")).toBe("ocean-breeze");
  });

  it("caches the last explicit theme for non-blocking startup", () => {
    cacheEffectiveTheme("dark", "dark");

    expect(cachedEffectiveTheme()).toBe("dark");
  });

  it("uses the current system theme when the cached preference follows the system", () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn().mockReturnValue({ matches: true }),
    });
    cacheEffectiveTheme("dark", "system");

    expect(cachedEffectiveTheme()).toBe("light");
  });
});
