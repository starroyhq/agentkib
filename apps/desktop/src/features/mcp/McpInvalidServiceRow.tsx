import type { McpInvalidEntry, McpInvalidEntryTarget } from "@agentkib/runtime-protocol";
import { Badge } from "@agentkib/ui/badge";
import { Button } from "@agentkib/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@agentkib/ui/dropdown-menu";
import { MoreHorizontal } from "lucide-react";
import { useI18n } from "@/core/useI18n";

export function McpInvalidServiceRow({
  entry,
  target,
  scopeName,
  busy,
  onOpen,
  onRemove,
}: {
  entry: McpInvalidEntry;
  target: McpInvalidEntryTarget;
  scopeName: string;
  busy: boolean;
  onOpen: (target: McpInvalidEntryTarget) => void;
  onRemove: (target: McpInvalidEntryTarget, name: string, removesPrivateValues: boolean) => void;
}) {
  const { tr } = useI18n();
  const status = tr("mcp.manage.invalidServer");
  const name = entry.id ?? status;
  return (
    <tr className="border-t">
      <td className="p-3" />
      <td className="min-w-0 p-3">
        {entry.id && <strong>{name}</strong>}
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">{scopeName}</Badge>
          <span className="text-xs text-muted-foreground">{status}</span>
        </div>
      </td>
      <td className="p-3 text-right">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button variant="outline" size="icon" />}
            aria-label={tr("mcp.manage.moreActions", { name })}
          >
            <MoreHorizontal size={16} aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-52">
            <DropdownMenuItem disabled={busy} onClick={() => onOpen(target)}>
              {tr("mcp.manage.openConfiguration")}
            </DropdownMenuItem>
            {entry.canRemove !== false && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  disabled={busy}
                  onClick={() => onRemove(target, name, entry.removesPrivateValues === true)}
                >
                  {tr("common.remove")}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </td>
    </tr>
  );
}
