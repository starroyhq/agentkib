import { useLayoutEffect, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { agentName } from "@agentkib/agent-identity";
import { managedAgentOf, type Live } from "@agentkib/web-client";
import { createPortal } from "react-dom";
import { LoaderCircle, PanelRight } from "lucide-react";
import {
  connectionManagementUnavailableReason,
  isExternalSessionOwnershipReason,
  latestSessionSchedule,
  requestReadStateRefresh,
  resolveSessionProvider,
  SessionActivityButton,
  SessionHeaderSchedulingStatus,
  SessionWriterRestartBadge,
  sessionConnectionPanels,
  sessionContinuationCopy,
  useSessionPlatform,
} from "@agentkib/session-ui";
import { Button } from "@agentkib/ui/button";
import { useSession } from "./conversation/desktop-session-context";
import { sessionConnectionBanner } from "@agentkib/session-ui";
import { sessionDisplayState } from "./conversation/desktop-session-display";
import { webLayoutCopy } from "@agentkib/session-ui";
import { useSessionViewStore } from "./session-view-store";
import { useDelayedBusy, useSessionPanels } from "@agentkib/session-ui";

type ToolbarSlots = {
  files: HTMLElement | null;
  status: HTMLElement | null;
  activity: HTMLElement | null;
};

type ToolbarMarker = {
  tone: "error" | "warning" | "running" | "loading";
  label: string;
  description?: string;
};

function pendingAction(live: Live | undefined) {
  if (!live) return;
  const pending = (kind: "question" | "approval") =>
    live.pendingInteractions?.some(
      (item) => item.kind === kind && item.binding.sessionId === live.sessionId,
    );
  if (
    live.status === "waiting-input" ||
    live.status === "awaiting-input" ||
    live.questions?.length ||
    pending("question")
  )
    return "question";
  if (
    live.status === "awaiting-approval" ||
    live.status === "waiting-approval" ||
    live.approvals?.length ||
    pending("approval")
  )
    return "approval";
}

/** Keep the controls in their session context while rendering in the window toolbar. */
export function ConversationWindowTools({
  filesOpen,
  onFilesOpenChange,
  onStatusInToolbarChange,
}: {
  filesOpen: boolean;
  onFilesOpenChange: (open: boolean) => void;
  onStatusInToolbarChange: (shown: boolean) => void;
}) {
  const session = useSession();
  const { selected, current, access, capabilities, live, locale } = session;
  const setTerminalOpen = useSessionPanels()?.setTerminalOpen;
  const [slots, setSlots] = useState<ToolbarSlots>({ files: null, status: null, activity: null });
  const [retryingFailure, setRetryingFailure] = useState<ToolbarMarker>();
  const platform = useSessionPlatform();
  const provider = resolveSessionProvider(
    current?.id === selected ? current : undefined,
    session.capabilities,
  );
  const terminal = sessionConnectionPanels(provider?.connection?.kind, platform)?.terminal;
  const terminalTitle = terminal?.title(locale);
  const terminalUnavailable = connectionManagementUnavailableReason(access, locale);
  useLayoutEffect(() => {
    if (!selected || !terminalTitle || !setTerminalOpen) return;
    // The toolbar has catalog summaries only. Publish the session view's actual grant.
    const entry = {
      sessionId: selected,
      title: terminalTitle,
      disabledReason: terminalUnavailable,
      open: () => {
        if (!terminalUnavailable) setTerminalOpen(true);
      },
    };
    const view = useSessionViewStore.getState();
    view.registerTerminalEntry(entry);
    return () => view.unregisterTerminalEntry(entry);
  }, [selected, terminalTitle, terminalUnavailable, setTerminalOpen]);
  useLayoutEffect(() => {
    const sync = () => {
      const toolbar = document.querySelector<HTMLElement>("[data-session-window-session]");
      const host = toolbar?.dataset.sessionWindowSession === selected ? toolbar : null;
      const files = host?.querySelector<HTMLElement>("[data-session-window-files-slot]") ?? null;
      const status = host?.querySelector<HTMLElement>("[data-session-window-status-slot]") ?? null;
      const activity =
        host?.querySelector<HTMLElement>("[data-session-window-activity-slot]") ?? null;
      setSlots((previous) =>
        previous.files === files && previous.status === status && previous.activity === activity
          ? previous
          : { files, status, activity },
      );
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-session-window-session"],
    });
    return () => observer.disconnect();
  }, [selected]);
  const status = sessionDisplayState(session);
  const reconnecting = session.streamReconnecting && !session.error;
  const restart = reconnecting ? undefined : status.writerRestart;
  const connected = session.online && !reconnecting;
  const showReconnect = useDelayedBusy(reconnecting, 2_000);
  const showLoading = useDelayedBusy(!!status.loading && !reconnecting);
  const copy = webLayoutCopy[locale];
  const currentLive = live?.sessionId === selected ? live : undefined;
  const externalOwner = isExternalSessionOwnershipReason(
    currentLive?.ownershipReason || currentLive?.reason,
  );
  // Capability replies are retained for presentation across reads. An old denial
  // cannot override the current live release while this read is being verified.
  const staleOwnerWarning =
    provider?.connection?.kind === "terminal-bridge" &&
    status.continuation === "busy" &&
    !session.capabilitiesCurrent &&
    currentLive?.sendEnabled === true &&
    currentLive.executionLocation !== "external" &&
    !externalOwner;
  const banner = sessionConnectionBanner({ ...session, live: currentLive });
  const connectionBanner = banner?.connection ? banner : null;
  const requestFailed = !session.online && !session.incompatible && session.error;
  const restricted =
    status.tone === "warning" ||
    (status.tone === "muted" &&
      (!!status.reason ||
        !!status.degradation ||
        status.continuation === "busy" ||
        status.continuation === "terminal-watch" ||
        status.continuation === "status-unknown"));
  const marker = ((): ToolbarMarker | null => {
    if (requestFailed || (!reconnecting && status.offline && !status.loading))
      return {
        tone: "error",
        label: status.offline && !status.loading ? status.label : copy.offline,
        description: connectionBanner?.body ?? (requestFailed ? session.t.error : undefined),
      };
    if (!session.online && retryingFailure) return retryingFailure;
    if (reconnecting)
      return showReconnect ? { tone: "warning", label: copy.streamReconnecting } : null;
    const waiting = connected ? pendingAction(currentLive) : undefined;
    if (waiting) return { tone: "warning", label: copy[waiting] };
    if ((connected && connectionBanner) || (!status.loading && restricted && !staleOwnerWarning))
      return {
        tone: "warning",
        label: (connected && connectionBanner?.title) || status.label,
        description: connectionBanner?.body,
      };
    // The live owner is already known while the capabilities read is still pending.
    if (
      connected &&
      status.loading &&
      provider?.connection?.kind === "terminal-bridge" &&
      externalOwner
    )
      return {
        tone: "warning",
        label: sessionContinuationCopy(locale).busy(agentName(current?.agent)),
      };
    if (connected && (currentLive?.status === "running" || currentLive?.activity === "compacting"))
      return { tone: "running", label: (!staleOwnerWarning && status.label) || copy.running };
    if (showLoading) return { tone: "loading", label: status.label };
    return null;
  })();
  const statusInToolbar = !!(
    selected &&
    current?.id === selected &&
    managedAgentOf(current.agent) &&
    slots.status &&
    (restart || reconnecting || marker?.label)
  );
  useLayoutEffect(() => {
    onStatusInToolbarChange(statusInToolbar);
  }, [onStatusInToolbarChange, statusInToolbar]);
  if (!selected || current?.id !== selected) return null;
  const canReconnect =
    !session.online && !session.incompatible && (!!session.live || session.error);
  return (
    <>
      {slots.status &&
        createPortal(
          <SessionHeaderSchedulingStatus
            locale={locale}
            live={connected && live?.sessionId === selected ? live : undefined}
            schedule={connected ? latestSessionSchedule(selected, live, capabilities) : undefined}
            orchestration={current.orchestration}
            recheckQuota={() => void session.refresh(false, true)}
          />,
          slots.status,
        )}
      {slots.files && access?.status === "approved" && access.device?.files
        ? createPortal(
            <Button
              variant={filesOpen ? "secondary" : "outline"}
              size="icon"
              aria-label={copy.files}
              title={copy.files}
              aria-expanded={filesOpen}
              onClick={() => onFilesOpenChange(!filesOpen)}
            >
              <PanelRight className="size-4" aria-hidden="true" />
            </Button>,
            slots.files,
          )
        : null}
      {slots.status &&
        restart &&
        createPortal(<SessionWriterRestartBadge label={restart} />, slots.status)}
      {slots.status && statusInToolbar && marker?.label && !restart
        ? createPortal(
            <Popover.Root key={selected}>
              <Popover.Trigger
                render={<Button variant="ghost" size="icon-xs" className="size-6 rounded-full" />}
                aria-label={marker.label}
                openOnHover
              >
                {marker.tone === "running" || marker.tone === "loading" ? (
                  <LoaderCircle
                    aria-hidden="true"
                    className={`size-3 motion-safe:animate-spin ${marker.tone === "running" ? "text-status-running" : "text-muted-foreground"}`}
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    data-connection-tone={marker.tone}
                    className={`size-2 rounded-full ${marker.tone === "error" ? "bg-destructive-icon" : "bg-warning"} ${reconnecting ? "motion-safe:animate-pulse" : ""}`}
                  />
                )}
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner side="bottom" align="start" sideOffset={6} className="z-50">
                  <Popover.Popup
                    initialFocus={(interaction) => interaction === "keyboard"}
                    className="grid min-w-32 max-w-72 gap-2 rounded-lg border bg-popover px-3 py-2.5 text-sm text-popover-foreground shadow-md outline-none"
                  >
                    <Popover.Title className="font-medium">{marker.label}</Popover.Title>
                    {marker.description && marker.description !== marker.label && (
                      <Popover.Description className="text-xs text-muted-foreground">
                        {marker.description}
                      </Popover.Description>
                    )}
                    {canReconnect && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="justify-self-start"
                        onClick={() => {
                          requestReadStateRefresh("desktop-local", selected);
                          // Keep the already confirmed error and its open details during this read.
                          if (marker.tone === "error") setRetryingFailure(marker);
                          void session
                            .refresh(true, true)
                            .finally(() => setRetryingFailure(undefined));
                        }}
                      >
                        {session.t.retry}
                      </Button>
                    )}
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>,
            slots.status,
          )
        : null}
      {slots.activity &&
        createPortal(
          <SessionActivityButton sessionId={selected} locale={locale} Button={Button} />,
          slots.activity,
        )}
    </>
  );
}
