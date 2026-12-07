import type { Live } from "@agentkib/web-client";
import { useEffect, useState } from "react";
import { useDelayedBusy } from "../../delayed-busy";
import type { InteractionLocale as Locale } from "../../interaction-model";
import { useSessionPlatform, type SessionPlatform } from "../../session-platform";
import {
  OperationCopy,
  OperationGroup,
  OperationRow,
} from "../../conversation/sessions/operation-layout";
import { webLayoutCopy } from "../../conversation/sessions/web-layout-copy";

type BackgroundTasksStatus = {
  enabled: boolean;
  available: boolean;
  reason: "platform-unsupported" | "claude-cli-unavailable" | "claude-cli-too-old" | null;
  minimumVersion: string;
  cliVersion: string | null;
};

const copy: Record<
  Locale,
  {
    toggle: string;
    appliesNextStart: string;
    minVersionTitle: (version: string) => string;
  }
> = {
  "zh-CN": {
    toggle: "允许 Claude Code 在后台运行任务",
    appliesNextStart: "下次启动生效",
    minVersionTitle: (version) => `需要 Claude Code ${version} 或更高版本`,
  },
  "zh-Hant": {
    toggle: "允許 Claude Code 在背景執行工作",
    appliesNextStart: "下次啟動生效",
    minVersionTitle: (version) => `需要 Claude Code ${version} 或更高版本`,
  },
  "ja-JP": {
    toggle: "Claude Code にバックグラウンドでの実行を許可",
    appliesNextStart: "次回起動時に反映",
    minVersionTitle: (version) => `Claude Code ${version} 以上が必要です`,
  },
  "en-US": {
    toggle: "Let Claude Code run tasks in the background",
    appliesNextStart: "Applies on next start",
    minVersionTitle: (version) => `Requires Claude Code ${version} or later`,
  },
};

function statusOf(value: unknown): BackgroundTasksStatus | undefined {
  const status =
    value && typeof value === "object" && "backgroundTasks" in value
      ? (value.backgroundTasks as Partial<BackgroundTasksStatus> | null)
      : null;
  if (
    !status ||
    typeof status.enabled !== "boolean" ||
    typeof status.available !== "boolean" ||
    typeof status.minimumVersion !== "string"
  )
    return undefined;
  return {
    enabled: status.enabled,
    available: status.available,
    reason: status.reason ?? null,
    minimumVersion: status.minimumVersion,
    cliVersion: typeof status.cliVersion === "string" ? status.cliVersion : null,
  };
}

/**
 * Whether Claude Code sessions AgentKib runs on this computer keep background tasks. On by
 * default; a change applies to the next Claude Code process AgentKib starts.
 */
export function ClaudeBackgroundSetting({
  locale,
  unavailableReason,
  live,
  residentManagedProcess,
}: {
  locale: Locale;
  unavailableReason?: string;
  live?: Pick<Live, "executionMode"> | null;
  residentManagedProcess?: boolean;
}) {
  const { desktop } = useSessionPlatform();
  const isResident = residentManagedProcess ?? live?.executionMode === "claude-managed";
  return desktop ? (
    <ClaudeBackgroundTasks
      locale={locale}
      desktop={desktop}
      unavailableReason={unavailableReason}
      residentManagedProcess={isResident}
    />
  ) : null;
}

function ClaudeBackgroundTasks({
  desktop,
  locale,
  unavailableReason,
  residentManagedProcess,
}: {
  desktop: NonNullable<SessionPlatform["desktop"]>;
  locale: Locale;
  unavailableReason?: string;
  residentManagedProcess: boolean;
}) {
  const {
    components: { Switch },
    requestBridge,
  } = desktop;
  const text = copy[locale] ?? copy["en-US"];
  const layout = webLayoutCopy[locale] ?? webLayoutCopy["en-US"];
  const [status, setStatus] = useState<BackgroundTasksStatus | null>();
  const [switching, setSwitching] = useState(false);
  const [toggledWhileResident, setToggledWhileResident] = useState(false);
  const loading = !unavailableReason && status === undefined;
  const loadingSlowly = useDelayedBusy(loading || switching);
  useEffect(() => {
    if (unavailableReason) return;
    let current = true;
    // Older runtimes can omit this optional host setting or fail synchronously.
    void Promise.resolve()
      .then(() => requestBridge({ operation: "background-tasks" }))
      .then(
        (value) => current && setStatus(statusOf(value) ?? null),
        () => current && setStatus(null),
      );
    return () => {
      current = false;
    };
  }, [requestBridge, unavailableReason]);
  const blocked = Boolean(
    unavailableReason || switching || status === undefined || !status?.available,
  );
  const cliTooOldTitle =
    !unavailableReason && status?.reason === "claude-cli-too-old" && status.minimumVersion
      ? text.minVersionTitle(status.minimumVersion)
      : undefined;
  const toggle = (enabled: boolean) => {
    if (blocked) return;
    setSwitching(true);
    void Promise.resolve()
      .then(() => requestBridge({ operation: "background-tasks", enabled }))
      .then(
        (value) => {
          const next = statusOf(value);
          if (next) {
            setStatus(next);
            if (residentManagedProcess && next.available) setToggledWhileResident(true);
          }
        },
        () => undefined,
      )
      .finally(() => setSwitching(false));
  };
  const showNextStartNotice =
    toggledWhileResident && residentManagedProcess && !unavailableReason && status?.available;
  return (
    <OperationGroup title={layout.controls}>
      <OperationRow title={cliTooOldTitle}>
        <OperationCopy
          title={
            <span className={blocked ? "text-muted-foreground" : undefined}>{text.toggle}</span>
          }
        >
          {showNextStartNotice ? <span role="status">{text.appliesNextStart}</span> : null}
        </OperationCopy>
        <Switch
          checked={!unavailableReason && status?.available === true && status.enabled}
          disabled={blocked}
          title={cliTooOldTitle}
          aria-busy={loading || switching || undefined}
          className={loadingSlowly ? "motion-safe:animate-pulse" : undefined}
          aria-label={text.toggle}
          onCheckedChange={toggle}
        />
      </OperationRow>
    </OperationGroup>
  );
}
