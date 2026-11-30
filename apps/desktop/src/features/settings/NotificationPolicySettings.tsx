import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import type {
  DesktopNotificationSettings,
  DesktopNotificationSettingsPatch,
  NotificationCategory,
  NotificationPolicy,
  NotificationPolicyPatch,
} from "@agentkib/runtime-protocol";
import { LoadingSkeleton, subscribeSessionForegroundRefresh } from "@agentkib/session-ui";
import { Button } from "@agentkib/ui/button";
import { Input } from "@agentkib/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/core/useI18n";
import { cn } from "cn";
import type { WebAdminStatus } from "../../../electron/main/web/service";
import {
  SettingsCopy,
  SettingsNotice,
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
  SettingsSection,
} from "./components/SettingsLayout";

const categories: readonly NotificationCategory[] = ["approval", "question", "completed", "failed"];
const defaultHours = { start: "22:00", end: "08:00" };

type RowKey =
  | "desktop"
  | "phone"
  | "onlyAway"
  | NotificationCategory
  | "workerResults"
  | "quietHours"
  | "quietInterval";

type NotificationsBridge = NonNullable<Window["agentkibDesktop"]>["notifications"];

type ReadState =
  | { kind: "ready"; settings: DesktopNotificationSettings; phoneAvailable: boolean }
  | { kind: "unavailable" | "failed" };

function notificationsBridge(): NotificationsBridge | undefined {
  return globalThis.window?.agentkibDesktop?.notifications;
}

function isPhonePushAvailable(status: WebAdminStatus): boolean {
  if (!status.running || status.config?.enabled === false) return false;
  if (status.relay?.phase === "disabled") return false;
  return status.devices.length > 0;
}

async function readPhoneAvailable(): Promise<boolean | undefined> {
  const request = globalThis.window?.agentkibDesktop?.web?.request;
  if (!request) return undefined;
  try {
    return isPhonePushAvailable(await request({ operation: "status" }));
  } catch {
    return undefined;
  }
}

export function NotificationPolicySettings() {
  const { tr } = useI18n();
  return (
    <SettingsPage variant="form">
      <SettingsPageHeader title={tr("settings.section.notifications")} />
      <NotificationSettingsPanel />
    </SettingsPage>
  );
}

function NotificationSettingsPanel() {
  const { tr } = useI18n();
  const [revision, setRevision] = useState(0);
  const [read, setRead] = useState<ReadState>();
  const bridge = notificationsBridge();

  const retry = () => {
    setRead(undefined);
    setRevision((previous) => previous + 1);
  };

  useEffect(() => {
    if (!bridge) {
      setRead({ kind: "unavailable" });
      return;
    }
    let current = true;
    void Promise.all([bridge.status(), readPhoneAvailable()]).then(
      ([settings, available]) => {
        if (current) setRead({ kind: "ready", settings, phoneAvailable: available ?? true });
      },
      () => {
        if (current) setRead({ kind: "failed" });
      },
    );
    return () => {
      current = false;
    };
  }, [bridge, revision]);

  if (read?.kind === "ready" && bridge)
    return (
      <NotificationSettingsEditor
        bridge={bridge}
        initialSettings={read.settings}
        initialPhoneAvailable={read.phoneAvailable}
      />
    );
  if (read?.kind === "failed")
    return (
      <SettingsSection
        title={tr("settings.notifications.channels")}
        target="notifications-channels"
      >
        <SettingsNotice tone="error" role="alert" className="items-center justify-between">
          {tr("settings.notifications.readFailed")}
          <Button variant="outline" size="sm" onClick={retry}>
            {tr("sessions.retry")}
          </Button>
        </SettingsNotice>
      </SettingsSection>
    );
  return (
    <SettingsSection title={tr("settings.notifications.channels")} target="notifications-channels">
      <div className="min-h-48">
        {read?.kind === "unavailable" ? (
          <SettingsNotice role="status">{tr("settings.notifications.unavailable")}</SettingsNotice>
        ) : (
          <LoadingSkeleton label={tr("common.loading")} rows={7} className="px-5 py-3" />
        )}
      </div>
    </SettingsSection>
  );
}

function applyOptimisticPolicy(
  current: Required<NotificationPolicy>,
  patch: NotificationPolicyPatch,
): Required<NotificationPolicy> {
  return {
    ...current,
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.onlyAway !== undefined ? { onlyAway: patch.onlyAway } : {}),
    ...(patch.categories ? { categories: { ...current.categories, ...patch.categories } } : {}),
    ...(patch.quietHours !== undefined ? { quietHours: patch.quietHours } : {}),
    ...(patch.workerResults !== undefined ? { workerResults: patch.workerResults } : {}),
  };
}

function applyOptimisticPatch(
  current: DesktopNotificationSettings,
  patch: DesktopNotificationSettingsPatch,
): DesktopNotificationSettings {
  if ("desktopEnabled" in patch && patch.desktopEnabled !== undefined) {
    return { ...current, desktopEnabled: patch.desktopEnabled };
  }
  return { ...current, policy: applyOptimisticPolicy(current.policy, patch) };
}

function isValidQuietHours(hours: { start: string; end: string }): boolean {
  return Boolean(hours.start && hours.end && hours.start !== hours.end);
}

function NotificationSettingsEditor({
  bridge,
  initialSettings,
  initialPhoneAvailable,
}: {
  bridge: NotificationsBridge;
  initialSettings: DesktopNotificationSettings;
  initialPhoneAvailable: boolean;
}) {
  const { tr } = useI18n();
  const [settings, setSettings] = useState(initialSettings);
  const [phoneAvailable, setPhoneAvailable] = useState(initialPhoneAvailable);
  const [hoursDraft, setHoursDraft] = useState<{ start: string; end: string } | null>(
    initialSettings.policy.quietHours,
  );
  const [failedRow, setFailedRow] = useState<RowKey | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [requestingPermission, setRequestingPermission] = useState(false);
  const confirmedRef = useRef(initialSettings);
  const permissionVersion = useRef({ requested: 0, confirmed: 0 });
  const policyVersion = useRef(0);
  const pendingRef = useRef(0);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const mountedRef = useRef(true);
  const startId = useId();
  const endId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const invalidHours = hoursDraft !== null && !isValidQuietHours(hoursDraft);
  const hasInvalidHoursRef = useRef(invalidHours);
  hasInvalidHoursRef.current = invalidHours;

  const confirmSettings = useCallback((updated: DesktopNotificationSettings, version: number) => {
    // A newer request can fail before observing permission. Only a reply can supersede evidence.
    if (version < permissionVersion.current.confirmed) {
      confirmedRef.current = { ...updated, permission: confirmedRef.current.permission };
    } else {
      permissionVersion.current.confirmed = version;
      confirmedRef.current = updated;
    }
    return confirmedRef.current;
  }, []);

  useEffect(() => {
    let active = true;
    let reading = false;
    const refreshPermission = () => {
      const version = ++permissionVersion.current.requested;
      void bridge
        .status()
        .then(({ permission }) => {
          if (!active) return;
          const confirmed = confirmSettings({ ...confirmedRef.current, permission }, version);
          setSettings((current) =>
            current.permission === confirmed.permission
              ? current
              : { ...current, permission: confirmed.permission },
          );
        })
        .catch(() => undefined);
    };
    const stopPermission = bridge.onPermissionChanged?.(refreshPermission);
    // Authorization may finish between the initial status read and this subscription.
    if (initialSettings.permission === "not-determined" || initialSettings.permission === "unknown")
      refreshPermission();

    const stopForeground = subscribeSessionForegroundRefresh(() => {
      if (reading || pendingRef.current > 0 || hasInvalidHoursRef.current) return;
      reading = true;
      const version = ++permissionVersion.current.requested;
      const policyReadVersion = policyVersion.current;
      void Promise.all([bridge.status().catch(() => undefined), readPhoneAvailable()])
        .then(([latest, latestPhoneAvailable]) => {
          if (!active || pendingRef.current > 0 || hasInvalidHoursRef.current) return;
          if (latest && policyReadVersion === policyVersion.current) {
            const current = confirmSettings(latest, version);
            setSettings(current);
            setHoursDraft(current.policy.quietHours);
          }
          if (latestPhoneAvailable !== undefined) {
            setPhoneAvailable(latestPhoneAvailable);
          }
        })
        .finally(() => {
          reading = false;
        });
    });
    return () => {
      active = false;
      stopForeground();
      stopPermission?.();
    };
  }, [bridge, confirmSettings, initialSettings.permission]);

  const enqueue = (task: () => Promise<void>) => {
    policyVersion.current += 1;
    pendingRef.current += 1;
    setPendingCount(pendingRef.current);
    queueRef.current = queueRef.current
      .then(async () => {
        try {
          await task();
        } finally {
          pendingRef.current -= 1;
          if (mountedRef.current) setPendingCount(pendingRef.current);
        }
      })
      .catch(() => undefined);
  };

  const commitPatch = (row: RowKey, patch: DesktopNotificationSettingsPatch) => {
    setFailedRow(null);
    setSettings((current) => applyOptimisticPatch(current, patch));
    if (!("desktopEnabled" in patch) && patch.quietHours !== undefined) {
      setHoursDraft(patch.quietHours);
    }
    enqueue(async () => {
      try {
        const version = ++permissionVersion.current.requested;
        const updated = confirmSettings(await bridge.update(patch), version);
        if (!mountedRef.current) return;
        if (pendingRef.current === 1) {
          setSettings(updated);
          if (!hasInvalidHoursRef.current) setHoursDraft(updated.policy.quietHours);
        }
      } catch {
        if (!mountedRef.current) return;
        setFailedRow(row);
        if (pendingRef.current === 1) {
          setSettings(confirmedRef.current);
          setHoursDraft(confirmedRef.current.policy.quietHours);
        }
      }
    });
  };

  const toggleDesktop = (next: boolean) => {
    if (
      settings.permission === "denied" ||
      settings.permission === "unsupported" ||
      requestingPermission
    )
      return;
    if (settings.permission === "not-determined") {
      if (!next) return;
      setFailedRow(null);
      setRequestingPermission(true);
      enqueue(async () => {
        try {
          const saveVersion = ++permissionVersion.current.requested;
          confirmSettings(await bridge.update({ desktopEnabled: true }), saveVersion);
          const promptVersion = ++permissionVersion.current.requested;
          const prompted = confirmSettings(await bridge.requestPermission(), promptVersion);
          if (!mountedRef.current) return;
          if (pendingRef.current === 1) {
            setSettings(prompted);
            if (!hasInvalidHoursRef.current) setHoursDraft(prompted.policy.quietHours);
          }
        } catch {
          if (!mountedRef.current) return;
          setFailedRow("desktop");
          if (pendingRef.current === 1) {
            setSettings(confirmedRef.current);
            setHoursDraft(confirmedRef.current.policy.quietHours);
          }
        } finally {
          if (mountedRef.current) setRequestingPermission(false);
        }
      });
      return;
    }
    commitPatch("desktop", { desktopEnabled: next });
  };

  const changeQuietTime = (field: "start" | "end", value: string) => {
    if (!hoursDraft) return;
    const next = { ...hoursDraft, [field]: value };
    setHoursDraft(next);
    setFailedRow((current) => (current === "quietInterval" ? null : current));
    if (isValidQuietHours(next)) {
      commitPatch("quietInterval", { quietHours: next });
    }
  };

  const rowError = (row: RowKey) =>
    failedRow === row ? tr("settings.notifications.saveFailed") : undefined;

  const { policy, permission } = settings;
  const desktopBlocked =
    permission === "denied" ||
    permission === "unsupported" ||
    (permission === "unknown" && window.agentkibDesktop?.platform === "darwin");
  const desktopChecked =
    permission === "not-determined"
      ? requestingPermission
      : !desktopBlocked && settings.desktopEnabled;
  const desktopDisabled = desktopBlocked || requestingPermission;
  const phoneDisabled = !phoneAvailable;
  const onlyAwayDisabled = phoneDisabled || !policy.enabled;

  return (
    <div className="grid gap-5" aria-busy={pendingCount > 0}>
      <SettingsSection
        title={tr("settings.notifications.channels")}
        target="notifications-channels"
      >
        <NotificationSwitch
          label={tr("settings.notifications.desktop")}
          checked={desktopChecked}
          disabled={desktopDisabled}
          muted={permission === "unsupported"}
          error={rowError("desktop")}
          action={
            permission === "denied" ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2.5 text-xs"
                onClick={() => void bridge.openSettings().catch(() => undefined)}
              >
                {tr("settings.notifications.openSystemSettings")}
                <ExternalLink size={12} aria-hidden />
              </Button>
            ) : undefined
          }
          onChange={toggleDesktop}
        />
        <NotificationSwitch
          label={tr("settings.notifications.phone")}
          checked={policy.enabled}
          disabled={phoneDisabled}
          muted={phoneDisabled}
          error={rowError("phone")}
          onChange={(enabled) => commitPatch("phone", { enabled })}
        />
        <NotificationSwitch
          label={tr("settings.notifications.onlyAway")}
          checked={policy.onlyAway}
          disabled={onlyAwayDisabled}
          muted={onlyAwayDisabled}
          error={rowError("onlyAway")}
          onChange={(onlyAway) => commitPatch("onlyAway", { onlyAway })}
        />
      </SettingsSection>

      <SettingsSection
        title={tr("settings.notifications.categories")}
        target="notifications-categories"
      >
        {categories.map((category) => (
          <NotificationSwitch
            key={category}
            label={tr(`settings.notifications.${category}`)}
            checked={policy.categories[category]}
            disabled={false}
            error={rowError(category)}
            onChange={(checked) => commitPatch(category, { categories: { [category]: checked } })}
          />
        ))}
        <NotificationSwitch
          label={tr("settings.notifications.workerResults")}
          checked={policy.workerResults}
          disabled={false}
          error={rowError("workerResults")}
          onChange={(workerResults) => commitPatch("workerResults", { workerResults })}
        />
      </SettingsSection>

      <SettingsSection
        title={tr("settings.notifications.quietHours")}
        target="notifications-quiet-hours"
      >
        {/* The section already names it: the switch row only says on. */}
        <NotificationSwitch
          label={tr("settings.notifications.quietHoursOn")}
          accessibleName={tr("settings.notifications.quietHours")}
          checked={hoursDraft !== null}
          disabled={false}
          error={rowError("quietHours")}
          onChange={(checked) =>
            commitPatch("quietHours", {
              quietHours: checked ? (confirmedRef.current.policy.quietHours ?? defaultHours) : null,
            })
          }
        />
        {hoursDraft && (
          <SettingsRow className="min-h-14">
            <Label htmlFor={startId} className="text-sm font-medium">
              {tr("settings.notifications.quietInterval")}
            </Label>
            <div className="flex min-w-0 items-center justify-end gap-2.5">
              {invalidHours ? (
                <span
                  role="status"
                  className="whitespace-nowrap text-xs font-medium text-amber-700 dark:text-amber-300"
                >
                  {tr("settings.notifications.invalidHours")}
                </span>
              ) : failedRow === "quietInterval" ? (
                <span
                  role="alert"
                  className="whitespace-nowrap text-xs font-medium text-destructive-text"
                >
                  {tr("settings.notifications.saveFailed")}
                </span>
              ) : null}
              <div className="flex items-center gap-2">
                <Input
                  id={startId}
                  type="time"
                  value={hoursDraft.start}
                  aria-label={tr("settings.notifications.start")}
                  aria-invalid={invalidHours || undefined}
                  className="h-9 w-auto min-w-[136px] tabular-nums"
                  onChange={(event) => changeQuietTime("start", event.target.value)}
                />
                <span aria-hidden className="text-muted-foreground">
                  –
                </span>
                <Input
                  id={endId}
                  type="time"
                  value={hoursDraft.end}
                  aria-label={tr("settings.notifications.end")}
                  aria-invalid={invalidHours || undefined}
                  className="h-9 w-auto min-w-[136px] tabular-nums"
                  onChange={(event) => changeQuietTime("end", event.target.value)}
                />
              </div>
            </div>
          </SettingsRow>
        )}
      </SettingsSection>
    </div>
  );
}

function NotificationSwitch({
  label,
  checked,
  disabled,
  muted = false,
  error,
  action,
  accessibleName,
  onChange,
}: {
  label: string;
  /** The switch's name where the visible label leans on its section title. */
  accessibleName?: string;
  checked: boolean;
  disabled: boolean;
  muted?: boolean;
  error?: string;
  action?: ReactNode;
  onChange: (checked: boolean) => void;
}) {
  const labelId = useId();
  return (
    <SettingsRow className="min-h-14">
      <SettingsCopy>
        <strong id={labelId} className={cn(muted && "text-muted-foreground")}>
          {label}
        </strong>
      </SettingsCopy>
      <div className="flex items-center justify-end gap-3">
        {error && (
          <span
            role="alert"
            className="whitespace-nowrap text-xs font-medium text-destructive-text"
          >
            {error}
          </span>
        )}
        {action}
        <Switch
          aria-labelledby={accessibleName ? undefined : labelId}
          aria-label={accessibleName}
          checked={checked}
          disabled={disabled}
          onCheckedChange={onChange}
        />
      </div>
    </SettingsRow>
  );
}
