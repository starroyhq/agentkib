import { useEffect, useState } from "react";
import { Smartphone } from "lucide-react";
import { cn } from "cn";
import { Button } from "@agentkib/ui/button";
import { Switch } from "@/components/ui/switch";
import { desktopApi } from "@/core/desktop";
import { useI18n } from "@/core/useI18n";
import { remotePageCopy } from "@/features/remote/remote-page-copy";
import { remoteAccountCopy } from "@/features/remote/remote-account-copy";
import {
  needsRemoteAccountRelogin,
  OFFICIAL_BROKER_URL,
  RemoteAccountRelogin,
} from "@/features/remote/RemoteAccountRelogin";
import type { DesktopAccountStatus } from "../../../electron/main/account/state";
import type { WebAdminStatus } from "../../../electron/main/web/service";

export interface MenuBarRemoteState {
  configured: boolean;
  active: boolean;
  ready: boolean;
  interrupted: boolean;
  relogin: boolean;
  busy: boolean;
  failed: boolean;
  accountStatus?: DesktopAccountStatus;
  summaryText: string;
  pillLabel: string;
  toggle: (on: boolean) => Promise<void>;
}

/**
 * Shared remote access state for both the compact header status pill and the `⋯` menu row.
 * Stays hidden (`configured: false`) until remote access has been set up (U140).
 */
export function useMenuBarRemote(
  status: WebAdminStatus | undefined,
  onChanged: () => void,
  onOpenSettings: () => void,
): MenuBarRemoteState {
  const { locale, tr } = useI18n();
  const pc = remotePageCopy[locale];
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const relay = status?.config.relay;
  const configured = Boolean(relay?.brokerUrl);
  const official = relay?.brokerUrl?.replace(/\/$/, "") === OFFICIAL_BROKER_URL;
  const [accountStatus, setAccountStatus] = useState<DesktopAccountStatus>();

  useEffect(() => {
    if (!official) return;
    const account = desktopApi().account;
    if (!account) return;
    let current = true;
    let observed = false;
    const release = account.onStatus((value) => {
      observed = true;
      if (current) setAccountStatus(value);
    });
    void account
      .request({ operation: "status" })
      .then((value) => {
        if (current && !observed) setAccountStatus(value);
      })
      .catch(() => undefined);
    return () => {
      current = false;
      release();
    };
  }, [official]);

  const relogin = official && needsRemoteAccountRelogin(accountStatus);
  const active = Boolean(relay?.enabled);
  const phase = status?.relay?.phase;
  const ready = !relogin && active && Boolean(status?.running) && phase === "ready";
  const interrupted = relogin || (active && (phase === "error" || phase === "offline"));
  const state = relogin
    ? remoteAccountCopy[locale].accountSignedOut
    : !active
      ? pc.paused
      : ready
        ? pc.on
        : interrupted
          ? pc.interrupted
          : pc.connecting;

  const online = (status?.devices ?? []).filter((device) => device.online);
  const totalDevices = status?.devices.length ?? 0;
  const presence = !ready
    ? undefined
    : online.length === 1
      ? tr("menubar.deviceOnline", { name: online[0].name })
      : online.length > 1
        ? tr("menubar.devicesOnline", { name: online[0].name, others: online.length - 1 })
        : undefined;
  const devices = ready ? pc.devices.replace("{count}", String(totalDevices)) : undefined;
  const summaryText = presence ?? (devices ? `${state} · ${devices}` : state);

  const countForPill = online.length > 0 ? online.length : totalDevices;
  const pillLabel = interrupted
    ? tr("menubar.remoteInterrupted")
    : ready
      ? countForPill > 0
        ? tr("menubar.remoteCount", { count: countForPill })
        : pc.on
      : !active
        ? pc.paused
        : pc.connecting;

  const toggle = async (on: boolean) => {
    if (!relay?.brokerUrl) return;
    setBusy(true);
    setFailed(false);
    try {
      const result = (await desktopApi().web.request(
        on
          ? {
              operation: "remote-enable",
              brokerUrl: relay.brokerUrl,
              ...(relay.frpcPath ? { frpcPath: relay.frpcPath } : {}),
            }
          : { operation: "relay-stop" },
      )) as { error?: unknown } | undefined;
      if (result?.error) throw new Error(String(result.error));
    } catch {
      // Resuming may need a sign-in or a new code; the remote page walks through it.
      if (on) onOpenSettings();
      else setFailed(true);
    } finally {
      setBusy(false);
      onChanged();
    }
  };

  return {
    configured,
    active,
    ready,
    interrupted,
    relogin,
    busy,
    failed,
    accountStatus,
    summaryText,
    pillLabel,
    toggle,
  };
}

/** Compact header status capsule: green dot + device count when ready, amber pill when interrupted. */
export function MenuBarRemotePill({
  remote,
  segmented = false,
  onClick,
}: {
  remote: MenuBarRemoteState;
  segmented?: boolean;
  onClick: () => void;
}) {
  const { tr } = useI18n();
  if (!remote.configured) return null;
  return (
    <Button
      variant="bare"
      size="content"
      aria-label={`${tr("menubar.remote")} · ${remote.summaryText}`}
      className={cn(
        segmented
          ? "menubar-header-capsule-segment inline-flex h-full max-w-[5.5rem] shrink-0 items-center gap-1.5 rounded-none pl-2.5 pr-2 text-[11px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
          : "menubar-pill inline-flex h-7 max-w-[5.5rem] shrink-0 items-center gap-1.5 rounded-full px-2 text-[11px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
        remote.interrupted && "menubar-pill-warning",
      )}
      onClick={onClick}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          remote.ready
            ? "bg-[var(--mb-success-dot)]"
            : remote.interrupted
              ? "bg-[var(--mb-waiting)]"
              : "bg-[var(--mb-ink-muted)]",
        )}
      />
      <span className="truncate leading-none">{remote.pillLabel}</span>
    </Button>
  );
}

/** Remote access control inside the top-right `⋯` menu. */
export function MenuBarRemoteMenuItem({
  remote,
  onOpenSettings,
}: {
  remote: MenuBarRemoteState;
  onOpenSettings?: () => void;
}) {
  const { tr } = useI18n();
  if (!remote.configured) return null;
  const label = (
    <>
      <Smartphone aria-hidden="true" size={15} className="shrink-0 text-[var(--mb-ink-muted)]" />
      <div className="grid min-w-0 flex-1 gap-0.5 text-left">
        <span className="truncate text-[13px] font-medium leading-4">{tr("menubar.remote")}</span>
        <span
          className={cn(
            "truncate text-[11px] leading-3.5",
            remote.ready
              ? "text-[var(--mb-success)]"
              : remote.interrupted
                ? "text-[var(--mb-waiting)]"
                : "text-[var(--mb-ink-muted)]",
          )}
        >
          {remote.summaryText}
        </span>
      </div>
    </>
  );
  return (
    <div className="grid gap-1.5 px-2.5 py-2">
      <div className="flex items-center gap-2.5">
        {onOpenSettings ? (
          <Button
            variant="bare"
            size="content"
            className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            onClick={onOpenSettings}
          >
            {label}
          </Button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2.5">{label}</div>
        )}
        <Switch
          checked={remote.active}
          disabled={remote.busy}
          aria-label={tr("menubar.remote")}
          onCheckedChange={(checked) => void remote.toggle(checked)}
        />
      </div>
      {remote.relogin && (
        <div className="flex flex-wrap items-center gap-2 pl-[25px]">
          <RemoteAccountRelogin
            compact
            disabled={remote.busy || !remote.accountStatus?.secureStorage}
          />
        </div>
      )}
      {remote.failed && (
        <p role="alert" className="pl-[25px] text-xs text-[var(--mb-danger-fg)]">
          {tr("menubar.remoteFailed")}
        </p>
      )}
    </div>
  );
}

/** Standalone wrapper retained for isolated menu-item tests. */
export function MenuBarRemote({
  status,
  onChanged,
  onOpenSettings,
}: {
  status: WebAdminStatus;
  onChanged: () => void;
  onOpenSettings: () => void;
}) {
  const remote = useMenuBarRemote(status, onChanged, onOpenSettings);
  return <MenuBarRemoteMenuItem remote={remote} onOpenSettings={onOpenSettings} />;
}
