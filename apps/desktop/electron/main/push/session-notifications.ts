import { powerMonitor } from "electron";
import type { HomeSession } from "@agentkib/session-catalog";
import {
  parseSessionNotificationInteractions,
  SESSION_NOTIFICATION_INTERACTIONS_CHANGED,
  type DesktopNotificationPermission,
} from "@agentkib/runtime-protocol";
import type { SupportedLocale } from "../../../src/core/types";
import { registerDesktopNotificationsIpc } from "../ipc/desktop-notifications";
import type { RuntimeHost } from "../runtime-host";
import type { WebAccessService } from "../web/service";
import { createDesktopNotificationPlatform } from "./desktop-notification-platform";
import { createDesktopNotificationStartup } from "./desktop-notification-startup";
import { DesktopSessionNotifier } from "./desktop-session-notifier";
import { DesktopNotificationInteractionSource } from "./desktop-notification-interaction-source";
import { PushNotifier, type PushNotifierOptions } from "./notifier";
import type { NotificationPolicyStore } from "./policy";

export function createSessionNotifications(
  runtime: Pick<RuntimeHost, "on" | "off">,
  options: {
    remote: WebAccessService;
    policy: NotificationPolicyStore;
    workerStatus: NonNullable<PushNotifierOptions["workerStatus"]>;
    computerName: NonNullable<PushNotifierOptions["computerName"]>;
    trace: PushNotifierOptions["trace"];
    locale(): SupportedLocale;
    isViewing(id: string): boolean;
    open(id: string): void;
    handle: Parameters<typeof registerDesktopNotificationsIpc>[0];
    observeSession: NonNullable<
      Parameters<typeof registerDesktopNotificationsIpc>[1]["onSessionObserved"]
    >;
    refreshCatalog(): void;
  },
) {
  const { remote, policy } = options;
  const away = () => {
    const state = powerMonitor.getSystemIdleState(120);
    return state === "idle" || state === "locked";
  };
  const platform = createDesktopNotificationPlatform((id) => {
    desktop.click(id);
    options.open(id);
  });
  let permission: DesktopNotificationPermission = "unsupported";
  let permissionRead = 0;
  const desktopEnabled = () =>
    policy.desktopEnabled() &&
    (permission === "authorized" || (permission === "unknown" && process.platform !== "darwin"));
  const desktop = new DesktopSessionNotifier({
    platform,
    enabled: desktopEnabled,
    delivery: (kind) => policy.desktopDelivery(kind),
    workerResults: () => policy.read().workerResults,
    workerStatus: options.workerStatus,
    isViewing: options.isViewing,
    silent: away,
    locale: options.locale,
  });
  const interactions = new DesktopNotificationInteractionSource(remote, (id, evidence, seed) => {
    void desktop.observeInteractions(id, evidence, seed);
  });
  const setPermission = (next: DesktopNotificationPermission) => {
    if (permission === next) return;
    permission = next;
    desktop.refresh();
    options.refreshCatalog();
  };
  const permissions = {
    async status() {
      const read = ++permissionRead;
      const next = await platform.status();
      if (read === permissionRead) setPermission(next);
      return next;
    },
    async requestPermission() {
      const next = await platform.requestPermission();
      permissionRead++;
      setPermission(next);
      return next;
    },
    openSettings: platform.openSettings,
  };
  const startup = createDesktopNotificationStartup({ policy, platform: permissions });
  const refreshPermission = () => void permissions.status().catch(() => undefined);
  refreshPermission();
  const runtimeNotification = (method: string, params: unknown) => {
    if (method !== SESSION_NOTIFICATION_INTERACTIONS_CHANGED || !desktopEnabled()) return;
    const evidence = parseSessionNotificationInteractions(params);
    if (evidence) interactions.changed(evidence.sessionId, evidence);
  };
  const runtimeExit = () => {
    interactions.invalidate();
    desktop.invalidateInteractions();
  };
  runtime.on("notification", runtimeNotification);
  runtime.on("exit", runtimeExit);
  const push = new PushNotifier({
    targets: () => remote.pushTargets(),
    recoveringTargets: () => remote.pushRecoveringTargets(),
    deviceId: () => remote.pushDeviceId(),
    send: (input) => remote.pushSend(input),
    trace: options.trace,
    terminalSummary: (target, sessionId, kind) =>
      remote.terminalInteractionPushSummary(target, sessionId, kind),
    alertContext: (target, session, kind) => remote.notificationAlertContext(target, session, kind),
    activitySnapshot: (target, sessions) => remote.notificationActivityForTarget(target, sessions),
    workerResults: () => policy.read().workerResults,
    workerStatus: options.workerStatus,
    delivery: (kind, present, now) => policy.delivery(kind, present, now),
    enabled: () => policy.read().enabled,
    activityStartAllowed: (now) => policy.allowsActivityStart(now),
    computerName: options.computerName,
    present: () => !away(),
  });
  const refresh = () => {
    push.refresh();
    desktop.refresh();
  };
  remote.onPushChanged(refresh);
  registerDesktopNotificationsIpc(options.handle, {
    policy,
    platform: permissions,
    onStartupReady: startup.reportStartupReady,
    onChanged: () => {
      refresh();
      options.refreshCatalog();
    },
    onSessionObserved: (event, id) => {
      options.observeSession(event, id);
      desktop.refresh();
    },
  });
  return {
    desktop,
    desktopEnabled,
    refresh,
    watchWindow: startup.watchWindow,
    windowFocused() {
      desktop.refresh();
      refreshPermission();
    },
    update(sessions: readonly HomeSession[] | undefined) {
      push.update(sessions);
      desktop.update(sessions);
      if (desktopEnabled()) interactions.update(sessions);
      else interactions.disable();
    },
    async stop() {
      startup.stop();
      runtime.off("notification", runtimeNotification);
      runtime.off("exit", runtimeExit);
      interactions.invalidate();
      await Promise.allSettled([push.stop(), desktop.stop()]);
      platform.close();
    },
  };
}
