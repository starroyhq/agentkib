import { cn } from "cn";
import {
  SessionActivityButton,
  SessionHeaderIdentity,
  SessionHeaderSchedulingStatus,
  SessionPanelToolbarEnd,
  useDelayedBusy,
} from "@agentkib/session-ui";
import { isLiveSessionAgent } from "@agentkib/web-client";
import { navigationStyles } from "@/components/navigationStyles";
import {
  ArrowUpRight,
  LoaderCircle,
  MoreHorizontal,
  Plus,
  SlidersHorizontal,
  Terminal,
} from "lucide-react";
import { Button } from "@agentkib/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@agentkib/ui/dropdown-menu";
import { useI18n } from "@/core/useI18n";
import { useOptionalAppNavigationContext } from "@/features/app/AppNavigationContext";
import { AgentIcon } from "@/features/agents/AgentIcon";
import { displaySessionTitle } from "@/features/workspace/session-title";
import { useHistoryContinuation } from "./useHistoryContinuation";
import { useSessionHub } from "./SessionHubContext";
import { hasDesktopConversation } from "@/core/conversation-bridge";
import { useSessionViewStore } from "./session-view-store";
import { getShortcutDefinition, ariaShortcut } from "@/core/keyboard-shortcuts";
import {
  startDesktopNewSession,
  useDesktopNewSessionEntry,
} from "./new-session/desktop-new-session-entry";

export function SessionWindowToolbar({ sidebarVisible = true }: { sidebarVisible?: boolean } = {}) {
  const { locale, tr } = useI18n();
  const hub = useSessionHub();
  const appNav = useOptionalAppNavigationContext();
  const selected = hub.selected;
  const workspace = hub.selectedWorkspace;
  const creating = useSessionViewStore((state) => state.creatingConversation);
  const terminalEntry = useSessionViewStore((state) => state.terminalEntry);
  const desktopConversation = hasDesktopConversation();
  const entry = useDesktopNewSessionEntry(hub);
  const canCreate = entry.state === "ready";
  const showNewSession = canCreate && creating;
  const { canContinue, continueSession, checking } = useHistoryContinuation(
    selected,
    workspace,
    hub.historyRevision,
  );
  const showContinuationSpinner = useDelayedBusy(checking);
  if (!selected || showNewSession)
    return (
      <div className={navigationStyles.appToolbarContent}>
        <div className={navigationStyles.appToolbarBreadcrumb} aria-label={tr("common.breadcrumb")}>
          {tr(showNewSession ? "sessions.newConversation" : "workbench.inboxOverview")}
        </div>
        <div data-session-window-pending-slot className="flex shrink-0 items-center empty:hidden" />
      </div>
    );
  const interactive =
    desktopConversation &&
    !selected.remote &&
    selected.availability === "readable" &&
    isLiveSessionAgent(selected.agent);
  const terminal =
    interactive && terminalEntry?.sessionId === selected.id ? terminalEntry : undefined;
  const primaryActions = canContinue || checking;
  return (
    <div
      data-session-window-session={interactive ? selected.id : undefined}
      className={cn(
        navigationStyles.appToolbarContent,
        "session-window-toolbar gap-2 [&>button]:shrink-0",
      )}
    >
      <div className="flex min-w-0 flex-1 shrink items-center gap-1.5 [-webkit-app-region:drag]">
        <AgentIcon agent={selected.agent} compact />
        <h1
          className="session-window-title min-w-0 truncate text-sm font-semibold"
          title={displaySessionTitle(selected.title, tr)}
        >
          {displaySessionTitle(selected.title, tr)}
        </h1>
        <SessionHeaderIdentity locale={locale} role={selected.orchestration?.role} />
        {interactive ? (
          <div
            data-session-window-status-slot
            className="flex min-w-0 items-center gap-1.5 [-webkit-app-region:no-drag] empty:hidden"
          />
        ) : (
          <SessionHeaderSchedulingStatus locale={locale} orchestration={selected.orchestration} />
        )}
      </div>
      <div className="session-window-actions flex shrink-0 items-center gap-2 empty:hidden">
        {!sidebarVisible && (
          <Button
            variant="outline"
            size="icon"
            className="session-toolbar-circle"
            aria-label={tr("sessions.newConversation")}
            title={tr("sessions.newConversation")}
            aria-keyshortcuts={ariaShortcut(getShortcutDefinition("new-session"))}
            disabled={!canCreate}
            onClick={() =>
              startDesktopNewSession({
                selected: hub.selected,
                select: hub.select,
                guard: appNav?.app.leaveWorkspaceIfActive,
              })
            }
          >
            <Plus size={17} />
          </Button>
        )}
      </div>
      <div data-toolbar-action-capsule="conversation" className="session-toolbar-capsule">
        {interactive && (
          <div
            data-session-window-pending-slot
            className="flex shrink-0 items-center empty:hidden"
          />
        )}
        <div className="session-window-menu flex shrink-0 items-center">
          <DropdownMenu>
            <DropdownMenuTrigger
              className={navigationStyles.appToolbarMore}
              aria-label={tr("common.moreActions")}
              data-dialog-return-focus="true"
              disabled={!primaryActions && !interactive}
            >
              <MoreHorizontal size={18} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-56">
              {primaryActions && (
                <DropdownMenuGroup>
                  {(canContinue || checking) && (
                    <DropdownMenuItem disabled={checking} onClick={continueSession}>
                      {showContinuationSpinner ? (
                        <LoaderCircle
                          className="size-[15px] animate-spin motion-reduce:animate-none"
                          aria-hidden
                        />
                      ) : (
                        <ArrowUpRight size={15} aria-hidden />
                      )}
                      {tr("handoff.create")}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuGroup>
              )}
              {interactive && (
                <>
                  {primaryActions && <DropdownMenuSeparator />}
                  <DropdownMenuGroup>
                    {terminal && (
                      <DropdownMenuItem
                        disabled={!!terminal.disabledReason}
                        onClick={() => {
                          const entry = useSessionViewStore.getState().terminalEntry;
                          if (
                            entry === terminal &&
                            entry.sessionId === selected.id &&
                            !entry.disabledReason
                          )
                            entry.open();
                        }}
                      >
                        <Terminal size={15} />
                        {terminal.title}…
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem
                      onClick={() =>
                        useSessionViewStore.getState().requestPanel(selected.id, "actions")
                      }
                    >
                      <SlidersHorizontal size={15} />
                      {tr("sessions.conversationActions")}…
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {interactive ? (
          <div
            data-session-window-activity-slot
            className="flex shrink-0 items-center empty:hidden"
          />
        ) : (
          <SessionActivityButton
            sessionId={selected.id}
            locale={locale}
            Button={Button}
            variant="ghost"
          />
        )}
      </div>
      {interactive && <SessionPanelToolbarEnd />}
    </div>
  );
}
