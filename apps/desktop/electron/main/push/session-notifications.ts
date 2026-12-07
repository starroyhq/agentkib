import { powerMonitor } from "electron";
import type { HomeSession } from "@agentkib/session-catalog";
import {
  parseSessionNotificationInteractions,
  PROJECT_AGENT_URGENT_TODO,
  SESSION_NOTIFICATION_INTERACTIONS_CHANGED,
  type DesktopNotificationPermission,
} from "@agentkib/runtime-protocol";
import type { SupportedLocale } from "../../../src/core/types";
import { registerDesktopNotificationsIpc } from "../ipc/desktop-notifications";
import type { RuntimeHost } from "../runtime-host";
import type { WebAccessService } from "../web/service";
import { createDesktopNotificationPlatform } from "./desktop-notification-platform";
import { createDesktopNotificationStartup } from "./desktop-notification-startup";
import { DesktopProjectAgentNotices } from "./desktop-project-agent-notices";
import { DesktopSessionNotifier } from "./desktop-session-notifier";
import { DesktopNotificationInteractionSource } from "./desktop-notification-interaction-source";
import { PushNotifier, type PushNotifierOptions, type PushTarget } from "./notifier";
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
  const mac = process.platform === "darwin";
  let permission: DesktopNotificationPermission = "unsupported";
  let permissionRead = 0;
  let awaitingPermissionDecision = false;
  let stopped = false;
  const permitted = () => permission === "authorized" || (!mac && permission === "unknown");
  const keepFollowing = () =>
    policy.desktopEnabled() && (permitted() || (mac && permission === "unknown"));
  const desktop = new DesktopSessionNotifier({
    platform,
    enabled: keepFollowing,
    permitted,
    delivery: (kind) => policy.desktopDelivery(kind),
    workerResults: () => policy.read().workerResults,
    workerStatus: options.workerStatus,
    isViewing: options.isViewing,
    silent: away,
    locale: options.locale,
  });
  const projectAgent = new DesktopProjectAgentNotices({
    platform,
    canDeliver: (kind) => permitted() && policy.desktopDelivery(kind),
    async openBlockingTodos(leadSessionId, workspaceId, ids) {
      const open = await remote
        .runtime({
          operation: "user-todo",
          todoAction: "notification-open",
          workspaces: [workspaceId],
          input: { leadSessionId, workspaceId, ids },
        })
        .catch(() => undefined);
      return Array.isArray(open) ? new Set(open) : undefined;
    },
    isViewing: options.isViewing,
    silent: away,
    locale: options.locale,
  });
  const interactions = new DesktopNotificationInteractionSource(remote, (id, evidence, seed) => {
    void desktop.observeInteractions(id, evidence, seed);
  });
  const setPermission = (next: DesktopNotificationPermission) => {
    if (next !== "unknown") awaitingPermissionDecision = false;
    if (permission === next) return;
    permission = next;
    desktop.refresh();
    projectAgent.refresh();
    options.refreshCatalog();
  };
  const permissions = {
    async status() {
      const read = ++permissionRead;
      const result = await platform.status();
      // After the native wait times out the system dialog can still be open.
      const next = awaitingPermissionDecision && result === "not-determined" ? "unknown" : result;
      if (read === permissionRead && !stopped) {
        const resolved = mac && permission === "unknown" && next !== "unknown";
        setPermission(next);
        if (resolved) startup.notifyPermissionChanged();
      }
      return next;
    },
    async requestPermission() {
      const next = await platform.requestPermission();
      permissionRead++;
      if (!stopped) {
        awaitingPermissionDecision = mac && next === "unknown";
        setPermission(next);
      }
      return permission;
    },
    openSettings: platform.openSettings,
  };
  const startup = createDesktopNotificationStartup({ policy, platform: permissions });
  const refreshPermission = () => void permissions.status().catch(() => undefined);
  refreshPermission();
  let checkingPermission = false;
  let nextPermissionCheck = 0;
  const revalidatePermission = () => {
    if (
      stopped ||
      !mac ||
      permission !== "unknown" ||
      !keepFollowing() ||
      checkingPermission ||
      performance.now() < nextPermissionCheck
    )
      return;
    checkingPermission = true;
    nextPermissionCheck = performance.now() + 1000;
    void permissions
      .status()
      .catch(() => undefined)
      .finally(() => {
        checkingPermission = false;
      });
  };
  const runtimeNotification = (method: string, params: unknown) => {
    if (method === PROJECT_AGENT_URGENT_TODO) {
      if (
        !params ||
        typeof params !== "object" ||
        !("sessionId" in params) ||
        !("todoId" in params)
      )
        return;
      const { sessionId, todoId } = params;
      if (
        typeof sessionId === "string" &&
        sessionId.length > 0 &&
        sessionId.length <= 256 &&
        typeof todoId === "string" &&
        todoId.length > 0 &&
        todoId.length <= 256
      ) {
        projectAgent.urgentTodo({ sessionId, todoId });
        revalidatePermission();
        options.refreshCatalog();
      }
      return;
    }
    if (method !== SESSION_NOTIFICATION_INTERACTIONS_CHANGED || !keepFollowing()) return;
    const evidence = parseSessionNotificationInteractions(params);
    if (evidence) {
      interactions.changed(evidence.sessionId, evidence);
      revalidatePermission();
    }
  };
  const runtimeExit = () => {
    interactions.invalidate();
    desktop.invalidateInteractions();
    projectAgent.update(undefined);
    push.update(undefined);
  };
  runtime.on("notification", runtimeNotification);
  runtime.on("exit", runtimeExit);
  const push = new PushNotifier({
    targets: () => remote.pushTargets(),
    recoveringTargets: () => remote.pushRecoveringTargets(),
    deviceId: () => remote.pushDeviceId(),
    send: (input) => remote.pushSend(input),
    trace: options.trace,
    terminalSummary: (target, sessionId, kind, forActivity) =>
      remote.terminalInteractionPushSummary(target, sessionId, kind, forActivity),
    alertContext: (target, session, kind, forActivity) =>
      remote.notificationAlertContext(target, session, kind, forActivity),
    activitySnapshot: (target, sessions, observedStart) =>
      remote.notificationActivityForTarget(target, sessions, observedStart),
    workerResults: () => policy.read().workerResults,
    workerStatus: options.workerStatus,
    delivery: (kind, present, now) => policy.delivery(kind, present, now),
    enabled: () => policy.read().enabled,
    activityStartAllowed: (now) => policy.allowsActivityStart(now),
    computerName: options.computerName,
    present: () => !away(),
    isViewing: options.isViewing,
  });
  const refresh = (resubscribed?: PushTarget) => {
    push.refresh(resubscribed);
    desktop.refresh();
    projectAgent.refresh();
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
      refresh();
    },
  });
  return {
    desktop,
    keepFollowing,
    refresh,
    watchWindow: startup.watchWindow,
    windowFocused() {
      refresh();
      refreshPermission();
    },
    update(sessions: readonly HomeSession[] | undefined) {
      push.update(sessions);
      desktop.update(sessions);
      projectAgent.update(sessions);
      if (keepFollowing()) interactions.update(sessions);
      else interactions.disable();
      if (sessions) revalidatePermission();
    },
    async stop() {
      stopped = true;
      startup.stop();
      projectAgent.stop();
      runtime.off("notification", runtimeNotification);
      runtime.off("exit", runtimeExit);
      interactions.invalidate();
      await Promise.allSettled([push.stop(), desktop.stop()]);
      platform.close();
    },
  };
}
