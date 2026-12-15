// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreferencesDialog, SessionDialogs, SessionPlatformProvider } from "@agentkib/session-ui";
import { dictionaries, type Locale } from "@/features/conversation/i18n";
import { webSessionPlatform } from "@/features/conversation/session-platform";

type DialogSessionProp = ComponentProps<typeof SessionDialogs>["session"];

function makeDialogSession(access: DialogSessionProp["access"], locale: Locale): DialogSessionProp {
  return {
    access,
    modal: "preferences",
    setModal: vi.fn(),
    t: dictionaries[locale],
    c: {} as DialogSessionProp["c"],
    locale,
    setLocale: vi.fn(),
    theme: "system",
    setTheme: vi.fn(),
    accent: "neutral",
    setAccent: vi.fn(),
    current: undefined,
    live: undefined,
    online: true,
    formatCatalogTime: () => "",
    sourceTitle: () => "",
    liveText: "",
    client: {} as DialogSessionProp["client"],
  };
}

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

  it("F1: enforces real read-only pairing authorization through SessionDialogs without subscribing to or reading send-while-running storage", () => {
    window.localStorage.setItem("agentkib.send-while-running", "queue");
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");

    // Exact shape returned by WebAccessService for CODE_ACCESS_PERMISSIONS.read:
    // accessMode is "full" (workspace scope) while send/settings are false.
    const readOnlyAccess = {
      status: "approved" as const,
      csrfToken: "csrf-read",
      bootId: "boot-read",
      experimentalEnabled: true,
      device: {
        id: "dev-read",
        name: "Read-only Browser",
        accessMode: "full" as const,
        send: false,
        approve: false,
        manage: false,
        files: true,
        attachments: false,
        advancedControl: false,
        organize: false,
        settings: false,
        extendedApproval: false,
      },
    };

    for (const locale of ["zh-CN", "zh-Hant", "ja-JP", "en-US"] as const) {
      getItemSpy.mockClear();
      const view = render(
        <SessionPlatformProvider platform={webSessionPlatform}>
          <SessionDialogs
            agentName={(agent) => agent ?? ""}
            session={makeDialogSession(readOnlyAccess, locale)}
          />
        </SessionPlatformProvider>,
      );

      const nav = screen.getByRole("navigation");
      const navButtons = [...nav.querySelectorAll("button")].map((btn) => btn.textContent?.trim());
      expect(navButtons).toHaveLength(2);
      expect(
        screen.queryByRole("combobox", { name: dictionaries[locale].sendWhileRunning }),
      ).toBeNull();
      expect(screen.queryByText(/回电脑|回電腦|desktop|computer/i)).toBeNull();

      const search = screen.getByRole("searchbox");
      fireEvent.change(search, { target: { value: "queue" } });
      expect([...nav.querySelectorAll("button")]).toHaveLength(0);

      // Must never read or subscribe to agentkib.send-while-running in read-only mode
      expect(
        getItemSpy.mock.calls.filter(([key]) => key === "agentkib.send-while-running"),
      ).toHaveLength(0);
      view.unmount();
    }

    // Contrast with real full-control pairing (send: true, settings: true)
    const fullAccess = {
      ...readOnlyAccess,
      csrfToken: "csrf-full",
      bootId: "boot-full",
      device: {
        ...readOnlyAccess.device,
        id: "dev-full",
        name: "Full Browser",
        send: true,
        approve: true,
        manage: true,
        attachments: true,
        advancedControl: true,
        organize: true,
        settings: true,
        extendedApproval: true,
      },
    };
    render(
      <SessionPlatformProvider platform={webSessionPlatform}>
        <SessionDialogs
          agentName={(agent) => agent ?? ""}
          session={makeDialogSession(fullAccess, "zh-CN")}
        />
      </SessionPlatformProvider>,
    );
    expect(
      screen.getByRole("combobox", { name: dictionaries["zh-CN"].sendWhileRunning }),
    ).toHaveValue("queue");
  });

  it("F2: clears non-empty search on first Escape even after focus moves out of search input, and closes only on second Escape", () => {
    const paths = ["enter-hit", "click-hit", "tab-button", "stay-in-search"] as const;
    for (const focusPath of paths) {
      const onClose = vi.fn();
      const view = render(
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

      const targetSection = document.getElementById("web-settings-target-sessions-messaging")!;
      targetSection.scrollIntoView = vi.fn();
      const search = screen.getByRole("searchbox") as HTMLInputElement;
      search.focus();
      fireEvent.change(search, { target: { value: "queue" } });

      if (focusPath === "enter-hit") {
        fireEvent.keyDown(search, { key: "Enter" });
        expect(document.activeElement).toBe(targetSection);
      } else if (focusPath === "click-hit") {
        const nav = screen.getByRole("navigation");
        fireEvent.click(nav.querySelector("button")!);
        expect(document.activeElement).toBe(targetSection);
      } else if (focusPath === "tab-button") {
        const closeBtn = screen.getByRole("button", { name: dictionaries["zh-CN"].close });
        closeBtn.focus();
        expect(document.activeElement).toBe(closeBtn);
      } else {
        expect(document.activeElement).toBe(search);
      }

      // First Escape on the REAL activeElement clears search and does NOT close the dialog
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      expect(search.value).toBe("");
      expect(onClose).not.toHaveBeenCalled();

      // Second Escape closes the dialog
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      expect(onClose).toHaveBeenCalledOnce();
      view.unmount();
    }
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
