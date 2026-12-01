// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  DesktopNotificationPermission,
  DesktopNotificationSettings,
  DesktopNotificationSettingsPatch,
} from "@agentkib/runtime-protocol";
import { initializeI18n } from "@/core/i18n";
import { NotificationPolicySettings } from "./NotificationPolicySettings";

beforeAll(() => initializeI18n("en-US"));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function fixture({
  permission = "authorized",
  desktopEnabled = false,
  enabled = true,
  workerResults = false,
  onlyAway = true,
  quietHours = null,
  phoneRunning = true,
  phoneDevices = 1,
  relayPhase = "ready",
  withWebApi = true,
  failRead = false,
  beforePhoneRead,
  failWrite = false,
  permissionAfterRequest = "authorized",
  platform,
}: {
  permission?: DesktopNotificationPermission;
  desktopEnabled?: boolean;
  enabled?: boolean;
  workerResults?: boolean;
  onlyAway?: boolean;
  quietHours?: { start: string; end: string } | null;
  phoneRunning?: boolean;
  phoneDevices?: number;
  relayPhase?: "disabled" | "ready" | "offline";
  withWebApi?: boolean;
  failRead?: boolean;
  beforePhoneRead?: Promise<void>;
  failWrite?: boolean;
  permissionAfterRequest?: DesktopNotificationPermission;
  platform?: NodeJS.Platform;
} = {}) {
  let state: DesktopNotificationSettings = {
    desktopEnabled,
    permission,
    policy: {
      enabled,
      categories: { approval: true, question: true, completed: true, failed: true },
      workerResults,
      onlyAway,
      quietHours,
    },
  };
  const calls: string[] = [];
  const permissionListeners = new Set<() => void>();
  const onPermissionChanged = vi.fn((listener: () => void) => {
    permissionListeners.add(listener);
    return () => permissionListeners.delete(listener);
  });

  const status = vi.fn(async () => {
    calls.push("status");
    if (failRead) {
      failRead = false;
      throw new Error("read_failed");
    }
    return structuredClone(state);
  });

  const update = vi.fn(async (patch: DesktopNotificationSettingsPatch) => {
    calls.push(`update:${JSON.stringify(patch)}`);
    if (failWrite) throw new Error("write_failed");
    if ("desktopEnabled" in patch && patch.desktopEnabled !== undefined) {
      state = { ...state, desktopEnabled: patch.desktopEnabled };
    } else {
      state = {
        ...state,
        policy: {
          ...state.policy,
          ...patch,
          categories: { ...state.policy.categories, ...patch.categories },
        },
      };
    }
    return structuredClone(state);
  });

  const requestPermission = vi.fn(async () => {
    calls.push("requestPermission");
    state = { ...state, permission: permissionAfterRequest };
    return structuredClone(state);
  });

  const openSettings = vi.fn(async () => {
    calls.push("openSettings");
  });

  const webRequest = vi.fn(async () => {
    if (beforePhoneRead) await beforePhoneRead;
    return {
      running: phoneRunning,
      config: {
        enabled: phoneRunning,
        port: 3000,
        externalOrigin: "",
        experimentalEnabled: false,
      },
      localUrl: "http://127.0.0.1:3000",
      experimentalAvailable: false,
      pending: [],
      devices: Array.from({ length: phoneDevices }, (_, index) => ({
        id: `phone-${index + 1}`,
        name: `Phone ${index + 1}`,
        createdAt: 1,
        lastSeenAt: 1,
      })),
      relay: { phase: relayPhase },
    };
  });

  vi.stubGlobal("agentkibDesktop", {
    ...window.agentkibDesktop,
    platform,
    notifications: {
      status,
      update,
      requestPermission,
      openSettings,
      observeSession: vi.fn(async () => undefined),
      onPermissionChanged,
    },
    ...(withWebApi ? { web: { request: webRequest } } : {}),
  });

  render(<NotificationPolicySettings />);

  return {
    calls,
    status,
    update,
    requestPermission,
    openSettings,
    webRequest,
    // The switches can render before the editor's passive effect subscribes.
    waitForPermissionSubscription: () =>
      waitFor(() => expect(onPermissionChanged).toHaveBeenCalled()),
    emitPermissionChanged: () => permissionListeners.forEach((listener) => listener()),
    replaceState: (next: Partial<DesktopNotificationSettings>) => {
      state = {
        ...state,
        ...next,
        policy: next.policy
          ? {
              ...state.policy,
              ...next.policy,
              categories: { ...state.policy.categories, ...next.policy.categories },
            }
          : state.policy,
      };
    },
  };
}

describe("desktop notification settings", () => {
  it("renders the top-level Notifications sections in order without Save or Refresh buttons", async () => {
    fixture({ permission: "authorized", desktopEnabled: true });
    expect(screen.getByRole("heading", { name: "Notifications" })).toBeTruthy();

    await screen.findByRole("switch", { name: "Allow desktop notifications" });

    const switches = screen.getAllByRole("switch").map((element) => {
      const labelledBy = element.getAttribute("aria-labelledby");
      return labelledBy
        ? document.getElementById(labelledBy)?.textContent
        : element.getAttribute("aria-label");
    });
    expect(switches).toEqual([
      "Allow desktop notifications",
      "Push to phone",
      "Push only when away",
      "Approvals",
      "Questions",
      "Completed turns",
      "Failed turns",
      "Worker results",
      "Quiet hours",
    ]);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(
      screen.getByRole("switch", { name: "Worker results" }).getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("commits desktop and phone toggles independently and applies shared single-field patches immediately", async () => {
    const { update, replaceState } = fixture({ permission: "unknown", desktopEnabled: false });
    const user = userEvent.setup();

    const desktopSwitch = await screen.findByRole("switch", {
      name: "Allow desktop notifications",
    });
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("false");

    await user.click(desktopSwitch);
    await waitFor(() => expect(update).toHaveBeenLastCalledWith({ desktopEnabled: true }));
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("true");

    await user.click(screen.getByRole("switch", { name: "Push to phone" }));
    await waitFor(() => expect(update).toHaveBeenLastCalledWith({ enabled: false }));
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("true");
    expect(
      screen.getByRole("switch", { name: "Push only when away" }).hasAttribute("data-disabled"),
    ).toBe(true);

    // Another device turns off completed turns before this device toggles approvals.
    replaceState({
      policy: {
        enabled: false,
        categories: { approval: true, question: true, completed: false, failed: true },
        workerResults: false,
        onlyAway: true,
        quietHours: null,
      },
    });
    await user.click(screen.getByRole("switch", { name: "Approvals" }));
    await waitFor(() =>
      expect(update).toHaveBeenLastCalledWith({ categories: { approval: false } }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "Completed turns" }).getAttribute("aria-checked"),
      ).toBe("false"),
    );

    await user.click(screen.getByRole("switch", { name: "Worker results" }));
    await waitFor(() => expect(update).toHaveBeenLastCalledWith({ workerResults: true }));
    expect(
      screen.getByRole("switch", { name: "Worker results" }).getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("persists desktopEnabled intent before requesting permission when not-determined", async () => {
    const { calls, update, requestPermission } = fixture({
      permission: "not-determined",
      desktopEnabled: false,
      permissionAfterRequest: "authorized",
    });
    const user = userEvent.setup();

    const desktopSwitch = await screen.findByRole("switch", {
      name: "Allow desktop notifications",
    });
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("false");

    await user.click(desktopSwitch);
    await waitFor(() => expect(requestPermission).toHaveBeenCalledOnce());

    expect(update).toHaveBeenCalledWith({ desktopEnabled: true });
    expect(calls.indexOf('update:{"desktopEnabled":true}')).toBeLessThan(
      calls.indexOf("requestPermission"),
    );
    await waitFor(() => expect(desktopSwitch.getAttribute("aria-checked")).toBe("true"));
  });

  it("does not request permission if saving desktopEnabled intent fails", async () => {
    const { requestPermission } = fixture({
      permission: "not-determined",
      desktopEnabled: false,
      failWrite: true,
    });
    const user = userEvent.setup();

    const desktopSwitch = await screen.findByRole("switch", {
      name: "Allow desktop notifications",
    });
    await user.click(desktopSwitch);

    await screen.findByText("Save failed");
    expect(requestPermission).not.toHaveBeenCalled();
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("false");
  });

  it("shows denied desktop notifications as off with Open System Settings and restores saved intent on focus", async () => {
    const { openSettings, status, replaceState, waitForPermissionSubscription } = fixture({
      permission: "denied",
      desktopEnabled: true,
    });
    const user = userEvent.setup();

    const desktopSwitch = await screen.findByRole("switch", {
      name: "Allow desktop notifications",
    });
    await waitForPermissionSubscription();
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("false");
    expect(desktopSwitch.hasAttribute("data-disabled")).toBe(true);

    const openButton = screen.getByRole("button", { name: "Open System Settings" });
    await user.click(openButton);
    expect(openSettings).toHaveBeenCalledOnce();

    // User grants permission in OS System Settings and refocuses the app window.
    replaceState({ permission: "authorized", desktopEnabled: true });
    status.mockClear();
    await act(async () => {
      fireEvent(window, new Event("focus"));
      await status.mock.results[0]!.value;
    });

    expect(desktopSwitch.getAttribute("aria-checked")).toBe("true");
    expect(desktopSwitch.hasAttribute("data-disabled")).toBe(false);
    expect(screen.queryByRole("button", { name: "Open System Settings" })).toBeNull();
  });

  it.each(["authorized", "denied"] as const)(
    "reads back %s after startup authorization even when a foreground read is still pending",
    async (permission) => {
      const {
        status,
        replaceState,
        waitForPermissionSubscription,
        emitPermissionChanged,
        update,
        requestPermission,
      } = fixture({
        permission: "not-determined",
        desktopEnabled: true,
      });
      const desktopSwitch = await screen.findByRole("switch", {
        name: "Allow desktop notifications",
      });
      await waitForPermissionSubscription();
      expect(status).toHaveBeenCalledTimes(2);
      const before = await status.mock.results[0]!.value;
      const foreground = deferred<DesktopNotificationSettings>();
      status.mockReturnValueOnce(foreground.promise);
      fireEvent(window, new Event("focus"));
      expect(status).toHaveBeenCalledTimes(3);

      replaceState({ permission });
      await act(async () => {
        emitPermissionChanged();
        await status.mock.results[3]!.value;
      });
      expect(desktopSwitch.getAttribute("aria-checked")).toBe(String(permission === "authorized"));
      expect(desktopSwitch.hasAttribute("data-disabled")).toBe(permission === "denied");
      await act(async () => foreground.resolve(before));

      expect(desktopSwitch.getAttribute("aria-checked")).toBe(String(permission === "authorized"));
      expect(desktopSwitch.hasAttribute("data-disabled")).toBe(permission === "denied");
      expect(Boolean(screen.queryByRole("button", { name: "Open System Settings" }))).toBe(
        permission === "denied",
      );
      expect(update).not.toHaveBeenCalled();
      expect(requestPermission).not.toHaveBeenCalled();
    },
  );

  it.each(["visible", "hidden"] as const)(
    "reads back a denial that arrived before the permission subscription (%s)",
    async (visibility) => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue(visibility);
      const phoneRead = deferred<void>();
      const { status, replaceState, emitPermissionChanged } = fixture({
        permission: "authorized",
        desktopEnabled: true,
        beforePhoneRead: phoneRead.promise,
      });
      await waitFor(() => expect(status).toHaveBeenCalledOnce());
      expect((await status.mock.results[0]!.value).permission).toBe("authorized");

      replaceState({ permission: "denied" });
      fireEvent(window, new Event("focus"));
      act(emitPermissionChanged);
      expect(status).toHaveBeenCalledOnce();
      await act(async () => phoneRead.resolve());

      const desktopSwitch = await screen.findByRole("switch", {
        name: "Allow desktop notifications",
      });
      await screen.findByRole("button", { name: "Open System Settings" });
      expect(desktopSwitch.getAttribute("aria-checked")).toBe("false");
      expect(status).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps a newer foreground denial when an older permission event finishes last", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const { waitForPermissionSubscription, emitPermissionChanged, replaceState, status } = fixture({
      desktopEnabled: true,
    });
    const desktopSwitch = await screen.findByRole("switch", {
      name: "Allow desktop notifications",
    });
    await waitForPermissionSubscription();
    const before = await status.mock.results[0]!.value;
    expect(status).toHaveBeenCalledTimes(2);
    fireEvent(window, new Event("focus"));
    expect(status).toHaveBeenCalledTimes(2);
    const older = deferred<DesktopNotificationSettings>();
    status.mockReturnValueOnce(older.promise);
    act(emitPermissionChanged);
    expect(status).toHaveBeenCalledTimes(3);
    replaceState({ permission: "denied" });
    visibility.mockReturnValue("visible");
    fireEvent(window, new Event("focus"));
    await screen.findByRole("button", { name: "Open System Settings" });
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("false");

    await act(async () => older.resolve(before));
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("button", { name: "Open System Settings" })).toBeTruthy();
  });

  it("applies an in-flight authorization when an unrelated policy save fails", async () => {
    const { waitForPermissionSubscription, emitPermissionChanged, status, update } = fixture({
      permission: "not-determined",
      desktopEnabled: true,
      failWrite: true,
    });
    const desktopSwitch = await screen.findByRole("switch", {
      name: "Allow desktop notifications",
    });
    await waitForPermissionSubscription();
    const awaySwitch = screen.getByRole("switch", { name: "Push only when away" });
    const before = await status.mock.results[0]!.value;
    const permissionRead = deferred<DesktopNotificationSettings>();
    status.mockReturnValueOnce(permissionRead.promise);
    act(emitPermissionChanged);

    fireEvent.click(awaySwitch);
    await screen.findByText("Save failed");
    expect(update).toHaveBeenCalledExactlyOnceWith({ onlyAway: false });
    expect(awaySwitch.getAttribute("aria-checked")).toBe("true");
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("false");

    await act(async () => permissionRead.resolve({ ...before, permission: "authorized" }));
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("true");
    expect(awaySwitch.getAttribute("aria-checked")).toBe("true");
  });

  it("keeps explicit permission when an earlier event finishes during the save", async () => {
    const {
      waitForPermissionSubscription,
      emitPermissionChanged,
      requestPermission,
      status,
      update,
    } = fixture({
      permission: "not-determined",
    });
    const desktopSwitch = await screen.findByRole("switch", {
      name: "Allow desktop notifications",
    });
    await waitForPermissionSubscription();
    const before = await status.mock.results[0]!.value;
    const older = deferred<DesktopNotificationSettings>();
    status.mockReturnValueOnce(older.promise);
    act(emitPermissionChanged);

    const saving = deferred<DesktopNotificationSettings>();
    update.mockReturnValueOnce(saving.promise);
    const asked = deferred<void>();
    const prompted = { ...before, desktopEnabled: true, permission: "authorized" } as const;
    requestPermission.mockImplementationOnce(async () => {
      asked.resolve();
      return prompted;
    });
    fireEvent.click(desktopSwitch);
    await act(async () => {
      older.resolve({ ...before, permission: "denied" });
      saving.resolve({ ...before, desktopEnabled: true });
      await asked.promise;
    });
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("button", { name: "Open System Settings" })).toBeNull();
  });

  it("keeps macOS notifications off until a temporarily unknown permission is verified", async () => {
    const { waitForPermissionSubscription, emitPermissionChanged, replaceState, status } = fixture({
      permission: "unknown",
      desktopEnabled: true,
      platform: "darwin",
    });
    const desktopSwitch = await screen.findByRole("switch", {
      name: "Allow desktop notifications",
    });
    await waitForPermissionSubscription();
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("false");
    expect(desktopSwitch.hasAttribute("data-disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Open System Settings" })).toBeNull();

    replaceState({ permission: "authorized" });
    await act(async () => {
      emitPermissionChanged();
      await status.mock.results.at(-1)!.value;
    });
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("true");
    expect(desktopSwitch.hasAttribute("data-disabled")).toBe(false);
  });

  it("shows the desktop notifications switch off and disabled when unsupported", async () => {
    fixture({ permission: "unsupported", desktopEnabled: true });

    const desktopSwitch = await screen.findByRole("switch", {
      name: "Allow desktop notifications",
    });
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("false");
    expect(desktopSwitch.hasAttribute("data-disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Open System Settings" })).toBeNull();
    expect(screen.getByRole("switch", { name: "Push to phone" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Approvals" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Worker results" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Quiet hours" })).toBeTruthy();
  });

  it("disables phone-only rows when remote is off or no phone is paired while keeping shared rows editable", async () => {
    const { update } = fixture({
      permission: "authorized",
      desktopEnabled: true,
      enabled: true,
      onlyAway: true,
      phoneRunning: false,
      phoneDevices: 0,
      relayPhase: "disabled",
    });
    const user = userEvent.setup();

    const phoneSwitch = await screen.findByRole("switch", { name: "Push to phone" });
    const onlyAwaySwitch = screen.getByRole("switch", { name: "Push only when away" });
    expect(phoneSwitch.getAttribute("aria-checked")).toBe("true");
    expect(phoneSwitch.hasAttribute("data-disabled")).toBe(true);
    expect(onlyAwaySwitch.getAttribute("aria-checked")).toBe("true");
    expect(onlyAwaySwitch.hasAttribute("data-disabled")).toBe(true);

    // Shared categories and quiet hours remain editable.
    const approvalSwitch = screen.getByRole("switch", { name: "Approvals" });
    expect(approvalSwitch.hasAttribute("data-disabled")).toBe(false);
    await user.click(approvalSwitch);
    await waitFor(() =>
      expect(update).toHaveBeenLastCalledWith({ categories: { approval: false } }),
    );

    const quietHoursSwitch = screen.getByRole("switch", { name: "Quiet hours" });
    expect(quietHoursSwitch.hasAttribute("data-disabled")).toBe(false);
    await user.click(quietHoursSwitch);
    await waitFor(() =>
      expect(update).toHaveBeenLastCalledWith({ quietHours: { start: "22:00", end: "08:00" } }),
    );
  });

  it("validates quiet hours locally and applies cross-midnight ranges and clearing immediately", async () => {
    const { update } = fixture();
    const user = userEvent.setup();

    await user.click(await screen.findByRole("switch", { name: "Quiet hours" }));
    await waitFor(() =>
      expect(update).toHaveBeenLastCalledWith({ quietHours: { start: "22:00", end: "08:00" } }),
    );

    const start = screen.getByLabelText<HTMLInputElement>("Quiet hours start");
    expect(start.value).toBe("22:00");
    update.mockClear();

    fireEvent.change(start, { target: { value: "08:00" } });
    await screen.findByText("Start and end must differ");
    expect(update).not.toHaveBeenCalled();

    fireEvent.change(start, { target: { value: "21:30" } });
    await waitFor(() =>
      expect(update).toHaveBeenLastCalledWith({ quietHours: { start: "21:30", end: "08:00" } }),
    );

    await user.click(screen.getByRole("switch", { name: "Quiet hours" }));
    await waitFor(() => expect(update).toHaveBeenLastCalledWith({ quietHours: null }));
  });

  it("retries a failed read and shows inline Save failed while reverting a failed row", async () => {
    fixture({ failRead: true, failWrite: true });
    const user = userEvent.setup();

    await screen.findByText("Could not read notification settings");
    await user.click(screen.getByRole("button", { name: "Retry" }));

    const failedSwitch = await screen.findByRole("switch", { name: "Failed turns" });
    await user.click(failedSwitch);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Save failed");
    expect(failedSwitch.parentElement?.contains(alert)).toBe(true);
    await waitFor(() => expect(failedSwitch.getAttribute("aria-checked")).toBe("true"));
  });

  it("renders unavailable state when the desktop notifications bridge is missing", async () => {
    vi.stubGlobal("agentkibDesktop", undefined);
    render(<NotificationPolicySettings />);
    await screen.findByText("Notification settings unavailable");
  });
});
