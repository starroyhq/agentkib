// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  DEFAULT_WEB_ACCENT,
  normalizeWebAccent,
  PreferencesDialog,
  readWebAccent,
  SessionContinuationDot,
  SessionGroupActivity,
  SessionPlatformProvider,
  useAppearance,
  WEB_ACCENT_STORAGE_KEY,
  WEB_ACCENT_THEME_IDS,
  writeWebAccent,
} from "@agentkib/session-ui";
import { dictionaries, type Locale } from "@/features/conversation/i18n";
import { webSessionPlatform } from "@/features/conversation/session-platform";

function AppearanceHarness({
  locale = "zh-CN",
  theme = "light",
  accent,
}: {
  locale?: Locale;
  theme?: string;
  accent?: string;
}) {
  useAppearance(locale, theme, accent);
  return null;
}

describe("D22 unified Web themes and decoupled running status", () => {
  afterEach(cleanup);
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.removeAttribute("data-accent");
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.classList.remove("dark");
  });

  it("exposes the 5 unified themes plus Sakura as the 6th theme with Graphite Neutral default", () => {
    expect(WEB_ACCENT_THEME_IDS).toEqual([
      "neutral",
      "blue",
      "terracotta",
      "violet",
      "teal",
      "sakura",
    ]);
    expect(DEFAULT_WEB_ACCENT).toBe("neutral");
    expect(readWebAccent()).toBe("neutral");
  });

  it.each([
    ["neutral", "neutral"],
    ["minimal-neutral", "neutral"],
    ["blue", "blue"],
    ["vtron", "blue"],
    ["terracotta", "terracotta"],
    ["violet", "violet"],
    ["iris", "violet"],
    ["teal", "teal"],
    ["green", "teal"],
    ["ocean-breeze", "teal"],
    ["sakura", "sakura"],
    ["rose", "sakura"],
    ["unknown", "neutral"],
    ["constructor", "neutral"],
    ["__proto__", "neutral"],
    ["toString", "neutral"],
    ["hasOwnProperty", "neutral"],
  ] as const)("maps persisted Web accent %s to %s", (stored, expected) => {
    expect(normalizeWebAccent(stored)).toBe(expected);
    window.localStorage.setItem(WEB_ACCENT_STORAGE_KEY, stored);
    expect(readWebAccent()).toBe(expected);
  });

  it("renders all 6 unified theme names in PreferencesDialog across all 4 locales", () => {
    const expectedLabels: Record<Locale, string[]> = {
      "zh-CN": ["石墨中性", "钴蓝", "陶土橙", "靛紫", "雾青", "樱粉"],
      "zh-Hant": ["石墨中性", "鈷藍", "陶土橙", "靛紫", "霧青", "櫻粉"],
      "en-US": ["Graphite", "Cobalt", "Terracotta", "Iris", "Teal", "Rose"],
      "ja-JP": ["グラファイト", "コバルト", "テラコッタ", "アイリス", "ティール", "ローズ"],
    };
    for (const locale of ["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const) {
      const onAccentChange = vi.fn();
      const { unmount } = render(
        <SessionPlatformProvider platform={webSessionPlatform}>
          <PreferencesDialog
            labels={dictionaries[locale]}
            locale={locale}
            theme="system"
            accent="neutral"
            onLocaleChange={vi.fn()}
            onThemeChange={vi.fn()}
            onAccentChange={onAccentChange}
            onClose={vi.fn()}
          />
        </SessionPlatformProvider>,
      );
      const select = screen.getByRole("combobox", { name: dictionaries[locale].accent });
      const options = [...select.querySelectorAll("option")].map((opt) => ({
        value: opt.value,
        text: opt.textContent,
      }));
      expect(options.map((o) => o.value)).toEqual([
        "neutral",
        "blue",
        "terracotta",
        "violet",
        "teal",
        "sakura",
      ]);
      expect(options.map((o) => o.text)).toEqual(expectedLabels[locale]);
      fireEvent.change(select, { target: { value: "terracotta" } });
      expect(onAccentChange).toHaveBeenCalledWith("terracotta");
      unmount();
    }
  });

  it("applies normalized data-accent and persists Web accent preference", () => {
    writeWebAccent("teal");
    expect(window.localStorage.getItem(WEB_ACCENT_STORAGE_KEY)).toBe("teal");
    render(<AppearanceHarness theme="dark" accent="green" />);
    expect(document.documentElement.dataset.accent).toBe("teal");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it.each(WEB_ACCENT_THEME_IDS)(
    "restores %s from the paired browser's own preference",
    (accent) => {
      writeWebAccent(accent);
      expect(window.localStorage.getItem(WEB_ACCENT_STORAGE_KEY)).toBe(accent);
      render(<AppearanceHarness accent={readWebAccent()} />);
      expect(document.documentElement.dataset.accent).toBe(accent);
    },
  );

  it("renders running spinners and unread dots using locked status-running instead of primary", () => {
    const { container: runningEl } = render(
      <SessionContinuationDot label="运行中" active unread />,
    );
    const mark = runningEl.querySelector("i")!;
    expect(mark.className).toContain("text-status-running");
    expect(mark.className).not.toContain("text-primary");

    const { container: unreadEl } = render(<SessionContinuationDot label="未读" unread />);
    const dot = unreadEl.querySelector("i")!;
    expect(dot.className).toContain("bg-status-running");
    expect(dot.className).not.toContain("bg-primary");

    const { container: groupEl } = render(
      <SessionGroupActivity running={2} waiting={0} label="2 个运行中" />,
    );
    expect(groupEl.innerHTML).toContain("text-status-running-text");
    expect(groupEl.innerHTML).not.toContain("text-primary-text");
  });
});
