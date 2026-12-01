import { useI18n } from "@/core/useI18n";
import { FolderGit2 } from "lucide-react";
import { Button } from "@agentkib/ui/button";

/** The empty home's ways to add a first workspace, when the getting-started card is closed. */
export function WorkspaceAddActions({
  busy,
  onAddWorkspace,
  onAddRoot,
}: {
  busy: boolean;
  onAddWorkspace: () => Promise<void>;
  onAddRoot: () => Promise<void>;
}) {
  const { tr } = useI18n();
  return (
    <div className="grid gap-3">
      <Button disabled={busy} aria-busy={busy} onClick={() => void onAddWorkspace()}>
        <FolderGit2 size={14} aria-hidden />
        {tr("home.addWorkspace")}
      </Button>
      <Button variant="outline" disabled={busy} onClick={() => void onAddRoot()}>
        {tr("home.addScanRoot")}
      </Button>
    </div>
  );
}
