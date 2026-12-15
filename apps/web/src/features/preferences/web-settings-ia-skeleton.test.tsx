// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreferencesDialog, SessionPlatformProvider } from "@agentkib/session-ui";
import { dictionaries, type Locale } from "@/features/conversation/i18n";
import { webSessionPlatform } from "@/features/conversation/session-platform";

describe("P38 Slice 1: Paired Web narrowed settings IA skeleton", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders narrowed Web IA navigation in all 4 locales without desktop-only S3 sections", () => {
    const expectedFull: Record<Locale, string[]> = {
      "zh-CN": ["通用与外观", "会话与编排", "快捷键"],
      "zh-Hant": ["一般與外觀", "對話與編排", "快捷鍵"],
      "ja-JP": ["一般と外観", "会話とオーケストレーション", "ショートカット"],
      "en-US": ["General & Appearance", "Sessions & Orchestration", "Shortcuts"],
    };

    for (const locale of ["zh-CN", "zh-Hant", "ja-JP", "en-US"] as const) {
      const { unmount } = render(
        <SessionPlatformProvider platform={webSessionPlatform}>
          <PreferencesDialog
            labels={dictionaries[locale]}
            locale={locale}
            theme="system"
            accent="neutral"
            accessMode="full"
            onLocaleChange={vi.fn()}
            onThemeChange={vi.fn()}
            onAccentChange={vi.fn()}
            onClose={vi.fn()}
          />
        </SessionPlatformProvider>,
      );

      const nav = screen.getByRole("navigation");
      const labels = [...nav.querySelectorAll("button")].map((btn) => btn.textContent?.trim());
      expect(labels).toEqual(expectedFull[locale]);

      // Desktop-only S3 pages must never appear on Paired Web
      expect(
        screen.queryByText(/工作区与数据|Workspaces & Data|远程与设备|Remote & Devices/i),
      ).toBeNull();
      unmount();
    }
  });

  it("enforces U35/U140 read-only narrowing: hides session mutation controls and shows no desktop-only prompt", () => {
    render(
      <SessionPlatformProvider platform={webSessionPlatform}>
        <PreferencesDialog
          labels={dictionaries["zh-CN"]}
          locale="zh-CN"
          theme="system"
          accent="neutral"
          accessMode="read"
          onLocaleChange={vi.fn()}
          onThemeChange={vi.fn()}
          onAccentChange={vi.fn()}
          onClose={vi.fn()}
        />
      </SessionPlatformProvider>,
    );

    const nav = screen.getByRole("navigation");
    const labels = [...nav.querySelectorAll("button")].map((btn) => btn.textContent?.trim());
    expect(labels).toEqual(["通用与外观", "快捷键"]);
    expect(
      screen.queryByRole("combobox", { name: dictionaries["zh-CN"].sendWhileRunning }),
    ).toBeNull();
    expect(screen.queryByText(/电脑|desktop|computer/i)).toBeNull();
  });

  it("supports alias search, keyboard jump, and 1200ms highlight pulse on Paired Web", () => {
    vi.useFakeTimers();
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({ matches: false })),
    });

    try {
      const onClose = vi.fn();
      render(
        <SessionPlatformProvider platform={webSessionPlatform}>
          <PreferencesDialog
            labels={dictionaries["zh-CN"]}
            locale="zh-CN"
            theme="system"
            accent="neutral"
            accessMode="full"
            onLocaleChange={vi.fn()}
            onThemeChange={vi.fn()}
            onAccentChange={vi.fn()}
            onClose={onClose}
          />
        </SessionPlatformProvider>,
      );

      const targetSection = document.getElementById("web-settings-target-sessions-messaging");
      expect(targetSection).not.toBeNull();
      targetSection!.scrollIntoView = vi.fn();

      const search = screen.getByRole("searchbox");
      fireEvent.change(search, { target: { value: "queue" } });
      fireEvent.keyDown(search, { key: "Enter" });

      expect(targetSection!.scrollIntoView).toHaveBeenCalled();
      expect(targetSection).toHaveAttribute("data-settings-pulse", "active");
      vi.advanceTimersByTime(1201);
      expect(targetSection).not.toHaveAttribute("data-settings-pulse");

      // Pressing Escape with non-empty query clears the search without dismissing the dialog.
      fireEvent.keyDown(search, { key: "Escape" });
      expect((search as HTMLInputElement).value).toBe("");
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });
});
