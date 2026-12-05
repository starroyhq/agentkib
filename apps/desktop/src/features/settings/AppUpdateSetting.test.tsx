// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { AppDialogProvider } from "@/components/AppDialogProvider";
import { api } from "@/core/api";
import { changeLocale, initializeI18n, tr } from "@/core/i18n";
import { AppUpdateSetting } from "./AgentToolsSettings";

vi.mock("@/core/api", () => ({
  api: {
    checkAppUpdate: vi.fn(),
    openExternal: vi.fn(),
    installAppUpdate: vi.fn(),
  },
}));

const availableUpdate = {
  current_version: "0.2.0",
  version: "0.3.0",
  notes: "Safer application updates",
  release_url: "https://github.com/starroyhq/agentkib/releases/tag/v0.3.0",
  install_mode: "in-app" as const,
};

function renderSetting() {
  return render(
    <AppDialogProvider>
      <AppUpdateSetting currentVersion="0.2.0" />
    </AppDialogProvider>,
  );
}

describe("AppUpdateSetting", () => {
  beforeAll(() => initializeI18n("en-US"));
  afterEach(cleanup);
  beforeEach(() => {
    vi.mocked(api.checkAppUpdate).mockReset();
    vi.mocked(api.openExternal).mockReset();
    vi.mocked(api.installAppUpdate).mockReset();
  });

  it("updates the memoized description and buttons when the locale changes", async () => {
    renderSetting();
    // The heading names the version once; no second "Current version" line.
    expect(screen.getByText("AgentKib v0.2.0")).toBeTruthy();
    expect(screen.queryByText("Current version 0.2.0")).toBeNull();

    try {
      await act(() => changeLocale("zh-CN"));
      expect(
        screen.queryByText(tr("settings.updateCurrentVersion", { version: "0.2.0" })),
      ).toBeNull();
      expect(screen.getByRole("button", { name: tr("settings.checkForUpdates") })).toBeTruthy();
    } finally {
      await act(() => changeLocale("en-US"));
    }
  });

  it("locks repeated checks and reports an up-to-date version", async () => {
    let resolveCheck: (value: undefined) => void = () => undefined;
    vi.mocked(api.checkAppUpdate).mockReturnValue(
      new Promise<undefined>((resolve) => {
        resolveCheck = resolve;
      }),
    );
    const user = userEvent.setup();
    renderSetting();

    const button = screen.getByRole("button", { name: "Check for updates" });
    await user.click(button);
    expect((button as HTMLButtonElement).disabled).toBe(true);
    await user.click(button);
    expect(api.checkAppUpdate).toHaveBeenCalledTimes(1);

    resolveCheck(undefined);
    expect(await screen.findByText("You're up to date (0.2.0)")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Release notes" })).toBeNull();
  });

  it("disables stable update checks for development builds", async () => {
    const user = userEvent.setup();
    render(
      <AppDialogProvider>
        <AppUpdateSetting currentVersion="0.4.0" updatesEnabled={false} />
      </AppDialogProvider>,
    );

    expect(screen.getByText("Development builds do not check for stable updates")).toBeTruthy();
    const button = screen.getByRole("button", { name: "Check for updates" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    await user.click(button);
    expect(api.checkAppUpdate).not.toHaveBeenCalled();
  });

  it("shows that Microsoft Store provides updates and omits the update controls", () => {
    render(
      <AppDialogProvider>
        <AppUpdateSetting currentVersion="1.0.0" updatesEnabled={false} updatesManagedByStore />
      </AppDialogProvider>,
    );

    expect(screen.getByText(tr("errors.updateManagedByStore"))).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull();
    expect(screen.queryByText(tr("settings.tools.appState.idle"))).toBeNull();
    expect(api.checkAppUpdate).not.toHaveBeenCalled();
  });

  it("opens the Release page for package-manager installations", async () => {
    vi.mocked(api.checkAppUpdate).mockResolvedValue({
      ...availableUpdate,
      install_mode: "manual",
    });
    vi.mocked(api.openExternal).mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderSetting();

    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    await user.click(await screen.findByRole("button", { name: "Open Release download" }));

    expect(api.openExternal).toHaveBeenCalledWith(availableUpdate.release_url);
    expect(api.installAppUpdate).not.toHaveBeenCalled();
  });

  it("reports an error when a manual Release page cannot be opened", async () => {
    vi.mocked(api.checkAppUpdate).mockResolvedValue({
      ...availableUpdate,
      install_mode: "manual",
    });
    vi.mocked(api.openExternal).mockRejectedValue(new Error("Could not open the Release page"));
    const user = userEvent.setup();
    renderSetting();

    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    await user.click(await screen.findByRole("button", { name: "Open Release download" }));

    expect(await screen.findByText(/Could not open the Release page/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
  });

  it("continues keyboard scrolling on the settings page at the edge of the notes", async () => {
    vi.mocked(api.checkAppUpdate).mockResolvedValue(availableUpdate);
    const { container } = renderSetting();
    container.classList.add("page-scroll-container");
    const scrollPage = vi.fn();
    Object.defineProperties(container, {
      clientHeight: { value: 800 },
      scrollBy: { value: scrollPage },
    });
    await userEvent.setup().click(screen.getByRole("button", { name: "Check for updates" }));
    const notes = await screen.findByRole("region", { name: "Release notes" });
    Object.defineProperties(notes, {
      clientHeight: { value: 160 },
      scrollHeight: { value: 240 },
    });
    fireEvent.keyDown(notes, { key: "PageDown" });
    expect(scrollPage).not.toHaveBeenCalled();
    notes.scrollTop = 80;
    fireEvent.keyDown(notes, { key: "PageDown" });
    expect(scrollPage).toHaveBeenCalledExactlyOnceWith({ top: 800 });
  });

  it("requires confirmation before installing an in-app update", async () => {
    const notes = Array.from({ length: 15 }, (_, index) => `Update ${index + 1}`).join("\n");
    vi.mocked(api.checkAppUpdate).mockResolvedValue({ ...availableUpdate, notes });
    let resolveDownload: () => void = () => undefined;
    const download = new Promise<void>((resolve) => {
      resolveDownload = resolve;
    });
    vi.mocked(api.installAppUpdate).mockImplementation((_version, onProgress) => {
      onProgress({ event: "progress", data: { downloaded: 22, content_length: 100 } });
      return download;
    });
    const user = userEvent.setup();
    renderSetting();

    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    const releaseNotes = await screen.findByRole("region", { name: "Release notes" });
    expect(releaseNotes.tabIndex).toBe(0);
    expect(releaseNotes.textContent).toBe(notes);
    await user.click(screen.getByRole("button", { name: "Download and install" }));
    expect(api.installAppUpdate).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "Confirm" }));

    expect(api.installAppUpdate).toHaveBeenCalledOnce();
    expect(api.installAppUpdate).toHaveBeenCalledWith("0.3.0", expect.any(Function));
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("22");
    expect(await screen.findByRole("region", { name: "Release notes" })).toBe(releaseNotes);
    await act(async () => {
      resolveDownload();
      await download;
    });
    expect(
      await screen.findByText("Update downloaded. Quitting AgentKib to install and restart…"),
    ).toBeTruthy();
    expect(screen.queryByText("You're up to date (0.2.0)")).toBeNull();
  });
});
