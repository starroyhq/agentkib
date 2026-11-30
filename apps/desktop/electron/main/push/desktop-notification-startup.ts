import type { BrowserWindow, WebContents } from "electron";
import type { DesktopNotificationPermission } from "@agentkib/runtime-protocol";
import type { NotificationPolicyStore } from "./policy";

export function createDesktopNotificationStartup({
  policy,
  platform,
  environment = process.env,
}: {
  policy: NotificationPolicyStore;
  platform: {
    status(): Promise<DesktopNotificationPermission>;
    requestPermission(): Promise<DesktopNotificationPermission>;
  };
  environment?: NodeJS.ProcessEnv;
}) {
  const disabled = Boolean(
    environment.AGENTKIB_BENCHMARK_DATA_DIR ||
    environment.AGENTKIB_BENCHMARK_USER_DATA ||
    environment.AGENTKIB_DEV_ISOLATED === "1" ||
    environment.VITEST === "true",
  );
  let mainWindow: BrowserWindow | undefined;
  let windowReady = false;
  let onboardingReady = false;
  let checking = false;
  let checkAgain = false;
  let checked = false;
  const ready = () =>
    !!mainWindow &&
    !mainWindow.isDestroyed() &&
    windowReady &&
    onboardingReady &&
    mainWindow.isVisible() &&
    !mainWindow.isMinimized();

  const notifyPermissionChanged = () => {
    if (mainWindow && !mainWindow.isDestroyed())
      mainWindow.webContents.send("agentkib:notifications:permission-changed");
  };
  const check = async (): Promise<void> => {
    if (disabled || checked || !policy.desktopEnabled() || !ready()) return;
    if (checking) {
      // Keep the wake if readiness returns while an unused marker is being removed.
      checkAgain = true;
      return;
    }
    checking = true;
    try {
      const permission = await platform.status();
      if (!ready()) return;
      if (permission === "not-determined") {
        checked = await policy.requestDesktopPermissionOnce(ready, async () => {
          await platform.requestPermission();
          notifyPermissionChanged();
        });
      } else {
        checked = permission !== "unknown";
      }
    } finally {
      checking = false;
      if (checkAgain) {
        checkAgain = false;
        await check();
      }
    }
  };

  const wake = () => void check().catch(() => undefined);
  return {
    notifyPermissionChanged,
    watchWindow(window: BrowserWindow) {
      if (disabled) return;
      mainWindow = window;
      windowReady = false;
      onboardingReady = false;
      const resetRenderer = () => {
        if (mainWindow === window) onboardingReady = false;
      };
      window.webContents.on("render-process-gone", resetRenderer);
      window.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) resetRenderer();
      });
      window.once("ready-to-show", () => {
        if (mainWindow !== window) return;
        windowReady = true;
        wake();
      });
      window.on("show", wake);
      window.on("restore", wake);
      window.on("focus", wake);
      window.once("closed", () => {
        if (mainWindow === window) mainWindow = undefined;
      });
    },
    async reportStartupReady(sender: WebContents, ready: boolean) {
      if (sender !== mainWindow?.webContents) return;
      onboardingReady = ready;
      await check();
    },
    stop() {
      mainWindow = undefined;
    },
  };
}
