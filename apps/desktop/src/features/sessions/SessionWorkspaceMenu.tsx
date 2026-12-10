import { useState } from "react";
import { FolderOpen, MoreHorizontal, SlidersHorizontal, SquarePen } from "lucide-react";
import { toast } from "sonner";
import { cn } from "cn";
import { api } from "@/core/api";
import { currentAppPlatform } from "@/core/keyboard-shortcuts";
import type { WorkspaceSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { useOptionalAppNavigationContext } from "@/features/app/AppNavigationContext";
import { Button } from "@agentkib/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@agentkib/ui/dropdown-menu";
import { useSessionHub } from "./SessionHubContext";
import {
  startDesktopNewSession,
  useDesktopNewSessionEntry,
} from "./new-session/desktop-new-session-entry";

export function revealWorkspaceLabelKey() {
  const platform = currentAppPlatform();
  return platform === "macos"
    ? "storage.revealInFinder"
    : platform === "windows"
      ? "storage.revealInExplorer"
      : "storage.openLocation";
}

export function SessionWorkspaceMenu({
  workspace,
  open,
  onOpenChange,
  onMenuOpenChange,
}: {
  workspace: WorkspaceSummary;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onMenuOpenChange?: (open: boolean) => void;
}) {
  const { localizeMessage, tr } = useI18n();
  const hub = useSessionHub();
  const appNav = useOptionalAppNavigationContext();
  const { state: newSessionState } = useDesktopNewSessionEntry(hub);
  const [localOpen, setLocalOpen] = useState(false);
  const menuOpen = open ?? localOpen;
  const setMenuOpen = (next: boolean) => {
    setLocalOpen(next);
    onOpenChange?.(next);
    onMenuOpenChange?.(next);
  };
  const canCreate = newSessionState === "ready";
  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger
        render={
          <Button
            variant="bare"
            size="content"
            type="button"
            aria-label={tr("common.moreActions")}
            title={tr("common.moreActions")}
            data-workspace-menu-trigger={workspace.id}
            className={cn(
              "session-workspace-menu-trigger grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground opacity-0 transition-opacity motion-reduce:transition-none hover:bg-sidebar-accent hover:text-foreground focus-visible:opacity-100 group-hover/workspace:opacity-100 group-has-[:focus-visible]/workspace:opacity-100 data-[popup-open]:opacity-100",
              menuOpen && "bg-sidebar-accent text-foreground opacity-100",
            )}
          />
        }
      >
        <MoreHorizontal size={15} aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52" positionerClassName="z-80">
        <DropdownMenuItem
          data-sidebar-navigate=""
          onClick={() => void appNav?.app.openWorkspace(workspace)}
        >
          <SlidersHorizontal size={14} aria-hidden="true" />
          {tr("workbench.projectSettingsDiagnostics")}
        </DropdownMenuItem>
        <DropdownMenuItem
          data-sidebar-navigate=""
          disabled={!canCreate}
          onClick={() =>
            startDesktopNewSession({
              selected: undefined,
              select: hub.select,
              workspaceId: workspace.id,
              guard: appNav?.app.leaveWorkspaceIfActive,
            })
          }
        >
          <SquarePen size={14} aria-hidden="true" />
          {tr("sessions.newConversation")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onClick={() =>
            void api
              .openWorkspaceStoragePath(workspace.id, "")
              .catch((error: unknown) => toast.error(localizeMessage(error)))
          }
        >
          <FolderOpen size={14} aria-hidden="true" />
          {tr(revealWorkspaceLabelKey())}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
