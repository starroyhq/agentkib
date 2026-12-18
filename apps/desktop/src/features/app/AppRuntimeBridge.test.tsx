// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { changeLocale, initializeI18n } from "@/core/i18n";
import { resetAccentPreferenceSyncForTest } from "@/core/theme";
import { api } from "@/core/api";
import { deferred } from "@/test/deferred";
import {
  dismissOnboardingLocally,
  resetOnboardingPreferenceForTest,
} from "@/features/home/onboarding-preference";
import { useWorkspaceStore } from "@/features/workspace/workspace-store";
import { useAppStore } from "@/stores/app-store";
import type { DesktopRuntimeStatus, QuitRequest } from "../../../electron/api";
import { AppRuntimeBridge, quitWorkNames } from "./AppRuntimeBridge";
import { AppearanceSettings } from "@/features/settings/AppearanceSettings";
import { useSidebarWidthStore } from "./sidebar-width-store";

const { runtimeInfo, addWorkspace, setAccentThemePreference, setSidebarWidthPreference } =
  vi.hoisted(() => ({
    runtimeInfo: vi.fn(),
    addWorkspace: vi.fn(),
    setAccentThemePreference: vi.fn(),
    setSidebarWidthPreference: vi.fn(),
  }));

vi.mock("@/core/api", () => ({
  api: {
    runtime: runtimeInfo,
    addWorkspace,
    setAccentThemePreference,
    setSidebarWidthPreference,
    quitApp: vi.fn(),
    cancelQuit: vi.fn(async () => undefined),
  },
}));

function seedLocalIris(base: string | null) {
  window.localStorage.setItem("agentkib.accent-theme", "violet");
  window.localStorage.setItem(
    "agentkib.accent-theme.local",
    JSON.stringify({ theme: "violet", base }),
  );
}

describe("AppRuntimeBridge", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    window.localStorage.clear();
    resetOnboardingPreferenceForTest();
    resetAccentPreferenceSyncForTest();
    document.documentElement.removeAttribute("data-accent-theme");
    useAppStore.getState().reset();
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
    useSidebarWidthStore.setState(useSidebarWidthStore.getInitialState());
    await initializeI18n("zh-CN");
  });

  it("reports notification startup readiness after onboarding stops blocking", async () => {
    const onboarding = {
      version: 1,
      acknowledged_version: 0,
      doctor_completed: false,
      repairable_count: 0,
      repair_applied: false,
    };
    const runtime = {
      effective_theme: "light",
      effective_locale: "zh-CN",
      accent_theme_preference: "vtron",
      onboarding,
    };
    const loaded = deferred<typeof runtime>();
    runtimeInfo.mockReturnValue(loaded.promise);
    const reportStartupReady = vi.fn(async () => undefined);
    vi.stubGlobal("agentkibDesktop", {
      ...window.agentkibDesktop,
      notifications: { reportStartupReady },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (atHome: boolean) => (
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge atHome={atHome} />
        </AppDialogProvider>
      </QueryClientProvider>
    );
    const rendered = render(view(true));
    expect(reportStartupReady.mock.calls).toEqual([[false]]);

    await act(async () => loaded.resolve(runtime));
    expect(useAppStore.getState().runtime?.onboarding).toEqual(onboarding);
    expect(reportStartupReady.mock.calls).toEqual([[false]]);

    rendered.rerender(view(false));
    expect(reportStartupReady.mock.calls).toEqual([[false], [true]]);
    rendered.rerender(view(true));
    expect(reportStartupReady.mock.calls).toEqual([[false], [true], [false]]);

    act(() => dismissOnboardingLocally(onboarding.version));
    expect(reportStartupReady.mock.calls).toEqual([[false], [true], [false], [true]]);

    const nextOnboarding = { ...onboarding, version: 2 };
    act(() => {
      const current = useAppStore.getState().runtime!;
      useAppStore.getState().setRuntime({ ...current, onboarding: nextOnboarding });
    });
    expect(reportStartupReady.mock.calls).toEqual([[false], [true], [false], [true], [false]]);

    act(() => {
      const current = useAppStore.getState().runtime!;
      useAppStore.getState().setRuntime({
        ...current,
        onboarding: { ...nextOnboarding, acknowledged_version: nextOnboarding.version },
      });
    });
    expect(reportStartupReady.mock.calls).toEqual([
      [false],
      [true],
      [false],
      [true],
      [false],
      [true],
    ]);
  });

  it.each([
    [true, "AgentKib is applying a change plan. Wait for it to finish before quitting.", "OK"],
    [false, "Discard unsaved workspace drafts and quit AgentKib?", "Cancel"],
  ])(
    "uses the new locale for quit prompts without leaking subscriptions (applying: %s)",
    async (applyingChanges, description, dismiss) => {
      runtimeInfo.mockResolvedValue({
        effective_theme: "light",
        effective_locale: "zh-CN",
        accent_theme_preference: "vtron",
      });
      window.agentkibDesktop!.runtime.status = vi
        .fn()
        .mockResolvedValue({ state: "ready", restartCount: 0 });
      useWorkspaceStore.setState({
        applyingChanges,
        workspaceDrafts: {
          draft: {
            schema_version: 1,
            workspace: { id: "draft", name: "Draft" },
            instructions: { shared: "", scoped: [], platform_overrides: {} },
            skills: [],
            mcp: { config: "" },
            connections: [],
            memories: { require_approval: true },
            adapters: {},
          },
        },
      });
      const listeners = new Set<(request: QuitRequest) => void>();
      const unsubscribers: ReturnType<typeof vi.fn>[] = [];
      vi.spyOn(window.agentkibDesktop!.events, "onQuitRequested").mockImplementation((listener) => {
        listeners.add(listener);
        const unsubscribe = vi.fn(() => {
          listeners.delete(listener);
        });
        unsubscribers.push(unsubscribe);
        return unsubscribe;
      });
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const mounted = render(
        <QueryClientProvider client={queryClient}>
          <AppDialogProvider>
            <AppRuntimeBridge />
          </AppDialogProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => expect(useAppStore.getState().runtime?.effective_locale).toBe("zh-CN"));
      await act(async () => {
        await changeLocale("en-US");
      });
      expect(listeners.size).toBe(1);
      act(() => {
        listeners.forEach((listener) => listener({ work: [] }));
      });
      expect(await screen.findByText(description)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: dismiss }));
      await waitFor(() => expect(screen.queryByText(description)).toBeNull());
      await act(async () => {
        await changeLocale("ja-JP");
      });
      expect(listeners.size).toBe(1);
      mounted.unmount();
      expect(listeners.size).toBe(0);
      expect(unsubscribers.every((unsubscribe) => unsubscribe.mock.calls.length === 1)).toBe(true);
      expect(api.quitApp).not.toHaveBeenCalled();
    },
  );

  it("reads workspace drafts at quit time instead of on every render", async () => {
    runtimeInfo.mockResolvedValue({
      effective_theme: "light",
      effective_locale: "en-US",
      accent_theme_preference: "vtron",
    });
    await changeLocale("en-US");
    let quit: ((request: QuitRequest) => void) | undefined;
    vi.spyOn(window.agentkibDesktop!.events, "onQuitRequested").mockImplementation((listener) => {
      quit = listener;
      return () => undefined;
    });
    const stringify = vi.spyOn(JSON, "stringify");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(useAppStore.getState().runtime?.effective_locale).toBe("en-US"));
    const manifest = { schema_version: 1 } as never;
    act(() => {
      useWorkspaceStore.setState({ manifest, baselineManifest: "{}" });
    });
    expect(stringify).not.toHaveBeenCalledWith(manifest);

    act(() => quit!({ work: [] }));
    expect(
      await screen.findByText("Discard unsaved workspace drafts and quit AgentKib?"),
    ).toBeTruthy();
    expect(stringify).toHaveBeenCalledWith(manifest);
  });

  it("names the work a quit would stop and quits only once the person confirms", async () => {
    runtimeInfo.mockResolvedValue({
      effective_theme: "light",
      effective_locale: "en-US",
      accent_theme_preference: "vtron",
    });
    await changeLocale("en-US");
    let quit: ((request: QuitRequest) => void) | undefined;
    vi.spyOn(window.agentkibDesktop!.events, "onQuitRequested").mockImplementation((listener) => {
      quit = listener;
      return () => undefined;
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(useAppStore.getState().runtime?.effective_locale).toBe("en-US"));
    const work = [
      { title: "Fix login", agent: "codex" },
      // An untitled session goes by its Agent's name.
      { title: "", agent: "deepseek-harness" },
    ];
    const text =
      "Running or waiting for you in AgentKib (2): “Fix login”, “DeepSeek Harness”. Quitting AgentKib stops them.";

    act(() => quit!({ work }));
    expect(await screen.findByText(text)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText(text)).toBeNull());
    expect(api.quitApp).not.toHaveBeenCalled();

    act(() => quit!({ work }));
    fireEvent.click(await screen.findByRole("button", { name: "Quit anyway" }));
    await waitFor(() => expect(api.quitApp).toHaveBeenCalledOnce());
  });

  it.each([true, false])(
    "uses the saved quit work default %s for each confirmation",
    async (resumeByDefault) => {
      runtimeInfo.mockResolvedValue({
        effective_theme: "light",
        effective_locale: "en-US",
        accent_theme_preference: "vtron",
      });
      await changeLocale("en-US");
      let quit: ((request: QuitRequest) => void) | undefined;
      vi.spyOn(window.agentkibDesktop!.events, "onQuitRequested").mockImplementation((listener) => {
        quit = listener;
        return () => undefined;
      });
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={queryClient}>
          <AppDialogProvider>
            <AppRuntimeBridge />
          </AppDialogProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => expect(useAppStore.getState().runtime?.effective_locale).toBe("en-US"));
      const work = [
        { title: "Fix login", agent: "claude", resumable: true },
        {
          title: "Unsupported runner",
          agent: "deepseek-harness",
          resumable: false,
          reason: codes.quitWorkQueueUnconfirmed,
        },
      ];
      const checkboxName = "Continue these tasks the next time AgentKib opens";
      act(() => quit!({ work, ticket: "first", resumeByDefault }));
      const first = await screen.findByRole("checkbox", { name: checkboxName });
      expect(first).toHaveAttribute("aria-checked", String(resumeByDefault));
      const unsupported = screen.getByRole("checkbox", { name: "Unsupported runner" });
      expect(unsupported).toHaveAttribute("aria-disabled", "true");
      expect(unsupported).toHaveAttribute("aria-checked", "false");
      expect(screen.getByText("Outcome unconfirmed")).toBeVisible();
      fireEvent.click(first);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(api.cancelQuit).toHaveBeenCalledWith("first"));
      expect(api.quitApp).not.toHaveBeenCalled();

      act(() => quit!({ work, ticket: "second", resumeByDefault }));
      const second = await screen.findByRole("checkbox", { name: checkboxName });
      expect(second).toHaveAttribute("aria-checked", String(resumeByDefault));
      fireEvent.click(second);
      fireEvent.click(screen.getByRole("button", { name: "Quit anyway" }));
      await waitFor(() =>
        expect(api.quitApp).toHaveBeenCalledWith({
          ticket: "second",
          resume: !resumeByDefault,
        }),
      );
    },
  );

  it("asks before quitting when preparation times out without a ticket", async () => {
    runtimeInfo.mockResolvedValue({
      effective_theme: "light",
      effective_locale: "en-US",
      accent_theme_preference: "vtron",
    });
    await changeLocale("en-US");
    let quit: ((request: QuitRequest) => void) | undefined;
    vi.spyOn(window.agentkibDesktop!.events, "onQuitRequested").mockImplementation((listener) => {
      quit = listener;
      return () => undefined;
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(useAppStore.getState().runtime?.effective_locale).toBe("en-US"));
    const timeout = { work: [], reason: codes.deadlineExceeded };
    act(() => quit!(timeout));
    const prompt = "Task preparation timed out";
    expect(await screen.findByRole("alertdialog", { name: prompt })).toBeVisible();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(api.quitApp).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog", { name: prompt })).toBeNull());
    expect(api.quitApp).not.toHaveBeenCalled();

    act(() => quit!(timeout));
    fireEvent.click(await screen.findByRole("button", { name: "Quit anyway" }));
    await waitFor(() => expect(api.quitApp).toHaveBeenCalledExactlyOnceWith());
  });

  it("quits without asking when nothing runs in AgentKib", async () => {
    runtimeInfo.mockResolvedValue({
      effective_theme: "light",
      effective_locale: "en-US",
      accent_theme_preference: "vtron",
    });
    let quit: ((request: QuitRequest) => void) | undefined;
    vi.spyOn(window.agentkibDesktop!.events, "onQuitRequested").mockImplementation((listener) => {
      quit = listener;
      return () => undefined;
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(useAppStore.getState().runtime?.effective_locale).toBe("en-US"));
    act(() => quit!({ work: [] }));
    await waitFor(() => expect(api.quitApp).toHaveBeenCalledOnce());
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("lists at most three sessions in the locale's style", () => {
    const work = ["A", "B", "C", "D"].map((title) => ({ title, agent: "codex" }));
    expect(quitWorkNames(work, "zh-CN")).toBe("「A」、「B」、「C」…");
    expect(quitWorkNames(work.slice(0, 2), "en-US")).toBe("“A”, “B”");
  });

  it("synchronizes Runtime information when legacy workspace migration fails", async () => {
    window.localStorage.setItem("agentkib.project", "/missing/legacy-workspace");
    addWorkspace.mockRejectedValue(new Error("legacy workspace missing"));
    runtimeInfo.mockResolvedValue({
      effective_theme: "light",
      effective_locale: "zh-CN",
      accent_theme_preference: "vtron",
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(addWorkspace).toHaveBeenCalledWith("/missing/legacy-workspace"));
    await waitFor(() => expect(runtimeInfo).toHaveBeenCalledOnce());
    expect(useAppStore.getState().runtime).toMatchObject({ effective_locale: "zh-CN" });
    expect(window.localStorage.getItem("agentkib.project")).toBe("/missing/legacy-workspace");
  });

  it.each([undefined, "new workspace error"])(
    "clears only its own startup error after Runtime recovery (new message: %s)",
    async (newMessage) => {
      let statusListener: ((status: DesktopRuntimeStatus) => void) | undefined;
      const retry = vi.fn().mockResolvedValue(undefined);
      const desktop = window.agentkibDesktop!;
      desktop.events.onRuntimeStatus = vi.fn((listener) => {
        statusListener = listener;
        return () => undefined;
      });
      desktop.runtime.status = vi.fn().mockResolvedValue({
        state: "failed",
        restartCount: 3,
        error: "fixture startup failure",
      });
      desktop.runtime.retry = retry;
      runtimeInfo.mockRejectedValue(new Error("fixture startup failure"));
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

      render(
        <QueryClientProvider client={queryClient}>
          <AppDialogProvider>
            <AppRuntimeBridge />
          </AppDialogProvider>
        </QueryClientProvider>,
      );

      const notice = await screen.findByRole("alert");
      expect(notice.textContent).toContain("本地 Runtime 启动失败");
      // One notice, without the Runtime's own error text, and no second banner.
      expect(notice.textContent).not.toContain("fixture startup failure");
      await waitFor(() => expect(runtimeInfo).toHaveBeenCalled());
      expect(useWorkspaceStore.getState().message).toBe("");
      fireEvent.click(screen.getByRole("button", { name: "重试" }));
      await waitFor(() => expect(retry).toHaveBeenCalledOnce());

      runtimeInfo.mockResolvedValue({
        effective_theme: "light",
        effective_locale: "zh-CN",
        accent_theme_preference: "vtron",
      });
      if (newMessage) useWorkspaceStore.getState().setMessage(newMessage);
      await act(async () => statusListener?.({ state: "ready", restartCount: 0 }));
      await waitFor(() => expect(runtimeInfo).toHaveBeenCalledTimes(2));
      expect(useAppStore.getState().runtime).toMatchObject({ effective_locale: "zh-CN" });
      expect(useWorkspaceStore.getState().message).toBe(newMessage ?? "");
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );

  it("clears the old startup error when focus successfully synchronizes Runtime", async () => {
    window.agentkibDesktop!.runtime.status = vi
      .fn()
      .mockResolvedValue({ state: "ready", restartCount: 0 });
    runtimeInfo.mockRejectedValue(new Error("fixture startup failure"));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(useWorkspaceStore.getState().message).toContain("fixture startup failure"),
    );
    // A failed refresh must keep the diagnostic until the Runtime actually recovers.
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(runtimeInfo).toHaveBeenCalledTimes(2));
    expect(useWorkspaceStore.getState().message).toContain("fixture startup failure");
    runtimeInfo.mockResolvedValue({
      effective_theme: "light",
      effective_locale: "zh-CN",
      accent_theme_preference: "vtron",
    });
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(useWorkspaceStore.getState().message).toBe(""));
  });

  it("migrates a legacy cached accent when Runtime has no preference", async () => {
    window.localStorage.setItem("agentkib.accent-theme", "black");
    runtimeInfo.mockResolvedValue({
      effective_theme: "light",
      effective_locale: "zh-CN",
      accent_theme_preference: null,
    });
    setAccentThemePreference.mockResolvedValue({
      effective_theme: "light",
      effective_locale: "zh-CN",
      accent_theme_preference: "minimal-neutral",
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(setAccentThemePreference).toHaveBeenCalledWith("minimal-neutral"));
    expect(useAppStore.getState().runtime).toMatchObject({
      accent_theme_preference: "minimal-neutral",
    });
    expect(document.documentElement.dataset.accentTheme).toBe("minimal-neutral");
    expect(window.localStorage.getItem("agentkib.accent-theme")).toBe("minimal-neutral");
  });

  it("uses the Runtime accent as authoritative over the startup cache", async () => {
    window.localStorage.setItem("agentkib.accent-theme", "sakura");
    runtimeInfo.mockResolvedValue({
      effective_theme: "light",
      effective_locale: "zh-CN",
      accent_theme_preference: "ocean-breeze",
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(document.documentElement.dataset.accentTheme).toBe("ocean-breeze"));
    expect(setAccentThemePreference).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("agentkib.accent-theme")).toBe("ocean-breeze");
  });

  it("persists Graphite Neutral (minimal-neutral) on fresh Desktop installs without overwriting existing users", async () => {
    runtimeInfo.mockResolvedValue({
      effective_theme: "light",
      effective_locale: "zh-CN",
      accent_theme_preference: null,
    });
    setAccentThemePreference.mockResolvedValue({
      effective_theme: "light",
      effective_locale: "zh-CN",
      accent_theme_preference: "minimal-neutral",
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(setAccentThemePreference).toHaveBeenCalledWith("minimal-neutral"));
    expect(document.documentElement.dataset.accentTheme).toBe("minimal-neutral");
  });

  it("preserves an existing user's saved vtron preference instead of force-switching to minimal-neutral", async () => {
    runtimeInfo.mockResolvedValue({
      effective_theme: "dark",
      effective_locale: "zh-CN",
      accent_theme_preference: "vtron",
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(document.documentElement.dataset.accentTheme).toBe("vtron"));
    expect(setAccentThemePreference).not.toHaveBeenCalled();
  });

  it("migrates a legacy Desktop violet cache without local Iris marker to sakura when Runtime has no saved accent", async () => {
    window.localStorage.setItem("agentkib.accent-theme", "violet");
    runtimeInfo.mockResolvedValue({
      effective_theme: "light",
      effective_locale: "zh-CN",
      accent_theme_preference: null,
    });
    setAccentThemePreference.mockResolvedValue({
      effective_theme: "light",
      effective_locale: "zh-CN",
      accent_theme_preference: "sakura",
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(setAccentThemePreference).toHaveBeenCalledWith("sakura"));
    expect(document.documentElement.dataset.accentTheme).toBe("sakura");
    expect(window.localStorage.getItem("agentkib.accent-theme")).toBe("sakura");
  });

  it.each(["minimal-neutral", null] as const)(
    "migrates an explicit local Iris selection when the host preference is %s",
    async (base) => {
      seedLocalIris(base);
      const updated = {
        effective_theme: "dark",
        effective_locale: "zh-CN",
        accent_theme_preference: "violet",
      };
      runtimeInfo.mockResolvedValue({ ...updated, accent_theme_preference: base });
      const write = deferred<typeof updated>();
      setAccentThemePreference.mockReturnValue(write.promise);
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

      const mount = () =>
        render(
          <QueryClientProvider client={queryClient}>
            <AppDialogProvider>
              <AppRuntimeBridge />
            </AppDialogProvider>
          </QueryClientProvider>,
        );
      const first = mount();

      await waitFor(() =>
        expect(setAccentThemePreference).toHaveBeenCalledExactlyOnceWith("violet"),
      );
      expect(window.localStorage.getItem("agentkib.accent-theme.local")).not.toBeNull();
      write.resolve(updated);
      await waitFor(() =>
        expect(useAppStore.getState().runtime?.accent_theme_preference).toBe("violet"),
      );
      expect(window.localStorage.getItem("agentkib.accent-theme.local")).toBeNull();
      expect(document.documentElement.dataset.accentTheme).toBe("violet");

      first.unmount();
      runtimeInfo.mockResolvedValue(updated);
      document.documentElement.removeAttribute("data-accent-theme");
      mount();
      await waitFor(() => expect(document.documentElement.dataset.accentTheme).toBe("violet"));
      expect(setAccentThemePreference).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps the Iris migration retryable when the host write fails", async () => {
    seedLocalIris("vtron");
    const current = {
      effective_theme: "dark",
      effective_locale: "zh-CN",
      accent_theme_preference: "vtron",
    };
    runtimeInfo.mockResolvedValue(current);
    setAccentThemePreference
      .mockRejectedValueOnce(new Error("fixture accent persistence failure"))
      .mockResolvedValue({ ...current, accent_theme_preference: "violet" });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(useWorkspaceStore.getState().message).toContain("fixture accent persistence failure"),
    );
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).not.toBeNull();
    fireEvent(window, new Event("focus"));
    await waitFor(() =>
      expect(useAppStore.getState().runtime?.accent_theme_preference).toBe("violet"),
    );
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).toBeNull();
    expect(useWorkspaceStore.getState().message).toBe("");
  });

  it("preserves a host accent that changed after the local Iris selection", async () => {
    seedLocalIris("vtron");
    runtimeInfo.mockResolvedValue({
      effective_theme: "dark",
      effective_locale: "zh-CN",
      accent_theme_preference: "sakura",
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(document.documentElement.dataset.accentTheme).toBe("sakura"));
    expect(setAccentThemePreference).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).toBeNull();
  });

  it("restores sidebar width and rejects a focus response older than the completed save", async () => {
    const initial = {
      effective_theme: "light",
      effective_locale: "zh-CN",
      accent_theme_preference: "vtron",
      sidebar_width_preference: 300,
    };
    runtimeInfo.mockResolvedValue(initial);
    window.agentkibDesktop!.runtime.status = vi
      .fn()
      .mockResolvedValue({ state: "ready", restartCount: 0 });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(useSidebarWidthStore.getState().width).toBe(300));
    let resolve!: (value: typeof initial) => void;
    runtimeInfo.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    fireEvent(window, new Event("focus"));
    setSidebarWidthPreference.mockResolvedValue({ ...initial, sidebar_width_preference: 360 });
    await act(async () => {
      await useSidebarWidthStore.getState().save(360);
    });
    await act(async () => resolve(initial));
    expect(useSidebarWidthStore.getState().width).toBe(360);
    expect(useAppStore.getState().runtime?.sidebar_width_preference).toBe(360);
  });

  it("does not let an in-flight focus migration overwrite a manual accent selection", async () => {
    seedLocalIris("vtron");
    let persistedAccent = "vtron";
    const baseRuntime = {
      effective_theme: "dark" as const,
      theme_preference: "dark" as const,
      effective_locale: "en-US" as const,
    };
    runtimeInfo.mockImplementation(async () => ({
      ...baseRuntime,
      accent_theme_preference: persistedAccent,
    }));
    setAccentThemePreference.mockRejectedValueOnce(new Error("transient io failure"));

    function Harness() {
      const runtime = useAppStore((state) => state.runtime);
      const setRuntime = useAppStore((state) => state.setRuntime);
      return (
        <>
          <AppRuntimeBridge />
          <AppearanceSettings runtime={runtime} onChanged={setRuntime} />
        </>
      );
    }

    await initializeI18n("en-US");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const mounted = render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <Harness />
        </AppDialogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(useWorkspaceStore.getState().message).toContain("transient io failure"),
    );
    expect(setAccentThemePreference).toHaveBeenCalledExactlyOnceWith("violet");
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).not.toBeNull();

    // Delayed focus read sees stale "vtron", while user clicks Rose before that read returns.
    const focusRead = deferred<typeof baseRuntime & { accent_theme_preference: string }>();
    const manualWrite = deferred<typeof baseRuntime & { accent_theme_preference: string }>();
    runtimeInfo.mockReturnValueOnce(focusRead.promise);
    setAccentThemePreference.mockImplementation((preference: string) => {
      if (preference === "sakura") return manualWrite.promise;
      persistedAccent = preference;
      return Promise.resolve({ ...baseRuntime, accent_theme_preference: preference });
    });

    fireEvent(window, new Event("focus"));
    fireEvent.click(screen.getByRole("button", { name: "Rose" }));
    expect(setAccentThemePreference).toHaveBeenCalledTimes(2);
    expect(setAccentThemePreference).toHaveBeenLastCalledWith("sakura");

    // Stale focus read returns while manual save is in flight: must NOT fire auto-migration.
    await act(async () => {
      focusRead.resolve({ ...baseRuntime, accent_theme_preference: "vtron" });
    });
    expect(setAccentThemePreference).toHaveBeenCalledTimes(2);

    await act(async () => {
      persistedAccent = "sakura";
      manualWrite.resolve({ ...baseRuntime, accent_theme_preference: "sakura" });
    });

    expect(persistedAccent).toBe("sakura");
    expect(useAppStore.getState().runtime?.accent_theme_preference).toBe("sakura");
    expect(document.documentElement.dataset.accentTheme).toBe("sakura");
    expect(window.localStorage.getItem("agentkib.accent-theme")).toBe("sakura");
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).toBeNull();
    expect(useWorkspaceStore.getState().message).toBe("");

    // Simulated restart reads persisted host preference and keeps Rose without extra writes.
    mounted.unmount();
    document.documentElement.removeAttribute("data-accent-theme");
    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <Harness />
        </AppDialogProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(document.documentElement.dataset.accentTheme).toBe("sakura"));
    expect(setAccentThemePreference).toHaveBeenCalledTimes(2);
  });

  it("ignores a stale focus response that settles after a completed manual accent save", async () => {
    seedLocalIris("vtron");
    const baseRuntime = {
      effective_theme: "dark" as const,
      theme_preference: "dark" as const,
      effective_locale: "en-US" as const,
    };
    runtimeInfo.mockResolvedValue({ ...baseRuntime, accent_theme_preference: "vtron" });
    setAccentThemePreference.mockRejectedValueOnce(new Error("transient io failure"));

    function Harness() {
      const runtime = useAppStore((state) => state.runtime);
      const setRuntime = useAppStore((state) => state.setRuntime);
      return (
        <>
          <AppRuntimeBridge />
          <AppearanceSettings runtime={runtime} onChanged={setRuntime} />
        </>
      );
    }

    await initializeI18n("en-US");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <Harness />
        </AppDialogProvider>
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(useWorkspaceStore.getState().message).toContain("transient io failure"),
    );

    const staleFocusRead = deferred<typeof baseRuntime & { accent_theme_preference: string }>();
    runtimeInfo.mockReturnValueOnce(staleFocusRead.promise);
    setAccentThemePreference.mockResolvedValueOnce({
      ...baseRuntime,
      accent_theme_preference: "sakura",
    });

    fireEvent(window, new Event("focus"));
    fireEvent.click(screen.getByRole("button", { name: "Rose" }));
    await waitFor(() =>
      expect(useAppStore.getState().runtime?.accent_theme_preference).toBe("sakura"),
    );

    await act(async () => {
      staleFocusRead.resolve({ ...baseRuntime, accent_theme_preference: "vtron" });
    });

    expect(setAccentThemePreference).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().runtime?.accent_theme_preference).toBe("sakura");
    expect(document.documentElement.dataset.accentTheme).toBe("sakura");
    expect(window.localStorage.getItem("agentkib.accent-theme")).toBe("sakura");
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).toBeNull();
  });

  it("preserves Iris migration evidence when a competing manual save fails and retries on next focus", async () => {
    seedLocalIris("vtron");
    const baseRuntime = {
      effective_theme: "dark" as const,
      theme_preference: "dark" as const,
      effective_locale: "en-US" as const,
    };
    runtimeInfo.mockResolvedValue({ ...baseRuntime, accent_theme_preference: "vtron" });
    setAccentThemePreference.mockRejectedValueOnce(new Error("initial io failure"));

    function Harness() {
      const runtime = useAppStore((state) => state.runtime);
      const setRuntime = useAppStore((state) => state.setRuntime);
      return (
        <>
          <AppRuntimeBridge />
          <AppearanceSettings runtime={runtime} onChanged={setRuntime} />
        </>
      );
    }

    await initializeI18n("en-US");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <Harness />
        </AppDialogProvider>
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(useWorkspaceStore.getState().message).toContain("initial io failure"),
    );

    const focusRead = deferred<typeof baseRuntime & { accent_theme_preference: string }>();
    const manualWrite = deferred<typeof baseRuntime & { accent_theme_preference: string }>();
    runtimeInfo.mockReturnValueOnce(focusRead.promise);
    setAccentThemePreference.mockReturnValueOnce(manualWrite.promise);

    fireEvent(window, new Event("focus"));
    fireEvent.click(screen.getByRole("button", { name: "Rose" }));
    await act(async () => {
      focusRead.resolve({ ...baseRuntime, accent_theme_preference: "vtron" });
    });
    expect(setAccentThemePreference).toHaveBeenCalledTimes(2);

    await act(async () => {
      manualWrite.reject(new Error("manual write failed"));
    });
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).not.toBeNull();

    // Next focus can still retry and complete the preserved Iris migration.
    setAccentThemePreference.mockResolvedValueOnce({
      ...baseRuntime,
      accent_theme_preference: "violet",
    });
    fireEvent(window, new Event("focus"));
    await waitFor(() =>
      expect(useAppStore.getState().runtime?.accent_theme_preference).toBe("violet"),
    );
    expect(setAccentThemePreference).toHaveBeenLastCalledWith("violet");
    expect(document.documentElement.dataset.accentTheme).toBe("violet");
    expect(window.localStorage.getItem("agentkib.accent-theme")).toBe("iris");
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).toBeNull();
    expect(useWorkspaceStore.getState().message).toBe("");
  });

  it("ignores an out-of-order migration completion after a manual accent selection starts", async () => {
    seedLocalIris("vtron");
    const baseRuntime = {
      effective_theme: "dark" as const,
      theme_preference: "dark" as const,
      effective_locale: "en-US" as const,
    };
    runtimeInfo.mockResolvedValue({ ...baseRuntime, accent_theme_preference: "vtron" });
    setAccentThemePreference.mockRejectedValueOnce(new Error("initial io failure"));

    function Harness() {
      const runtime = useAppStore((state) => state.runtime);
      const setRuntime = useAppStore((state) => state.setRuntime);
      return (
        <>
          <AppRuntimeBridge />
          <AppearanceSettings runtime={runtime} onChanged={setRuntime} />
        </>
      );
    }

    await initializeI18n("en-US");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <Harness />
        </AppDialogProvider>
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(useWorkspaceStore.getState().message).toContain("initial io failure"),
    );

    const migrationWrite = deferred<typeof baseRuntime & { accent_theme_preference: string }>();
    const manualWrite = deferred<typeof baseRuntime & { accent_theme_preference: string }>();
    setAccentThemePreference
      .mockReturnValueOnce(migrationWrite.promise)
      .mockReturnValueOnce(manualWrite.promise);

    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(setAccentThemePreference).toHaveBeenCalledTimes(2));
    expect(setAccentThemePreference).toHaveBeenLastCalledWith("violet");

    // User clicks Rose while auto-migration write is still in flight.
    fireEvent.click(screen.getByRole("button", { name: "Rose" }));
    expect(setAccentThemePreference).toHaveBeenCalledTimes(3);
    expect(setAccentThemePreference).toHaveBeenLastCalledWith("sakura");

    await act(async () => {
      manualWrite.resolve({ ...baseRuntime, accent_theme_preference: "sakura" });
    });
    await act(async () => {
      migrationWrite.resolve({ ...baseRuntime, accent_theme_preference: "violet" });
    });

    expect(useAppStore.getState().runtime?.accent_theme_preference).toBe("sakura");
    expect(document.documentElement.dataset.accentTheme).toBe("sakura");
    expect(window.localStorage.getItem("agentkib.accent-theme")).toBe("sakura");
    expect(window.localStorage.getItem("agentkib.accent-theme.local")).toBeNull();
  });

  it("clears only its own accent migration error after recovery without dismissing newer notices", async () => {
    seedLocalIris("vtron");
    const current = {
      effective_theme: "dark",
      effective_locale: "zh-CN",
      accent_theme_preference: "vtron",
    };
    runtimeInfo.mockResolvedValue(current);
    setAccentThemePreference
      .mockRejectedValueOnce(new Error("fixture accent persistence failure"))
      .mockResolvedValue({ ...current, accent_theme_preference: "violet" });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AppDialogProvider>
          <AppRuntimeBridge />
        </AppDialogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(useWorkspaceStore.getState().message).toContain("fixture accent persistence failure"),
    );

    act(() => {
      useWorkspaceStore.getState().setMessage("newer workspace action error");
    });

    fireEvent(window, new Event("focus"));
    await waitFor(() =>
      expect(useAppStore.getState().runtime?.accent_theme_preference).toBe("violet"),
    );
    expect(useWorkspaceStore.getState().message).toBe("newer workspace action error");
  });
});
