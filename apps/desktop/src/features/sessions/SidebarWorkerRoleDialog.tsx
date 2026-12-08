import { useState } from "react";
import { REMOTE_WORKER_ROLE_CONTRACT } from "@agentkib/runtime-protocol";
import type { WorkerRole, WorkerRoleInput } from "@agentkib/web-client";
import {
  extractProjectAgentFailure,
  projectAgentCopy,
  WorkerRoleEditor,
} from "@agentkib/session-ui";
import { Button } from "@agentkib/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@agentkib/ui/dialog";
import { Input } from "@agentkib/ui/input";
import { Textarea } from "@agentkib/ui/textarea";
import { requestProjectAgentControl } from "./conversation/features/sessions/project-agent-adapter";
import { useI18n } from "@/core/useI18n";

const roleEditorComponents = { Button, Input, Textarea };

export function SidebarWorkerRoleDialog({
  leadSessionId,
  workerSessionId,
  workerName,
  currentRole,
  editable = true,
  onClose,
  onSaved,
}: {
  leadSessionId: string;
  workerSessionId: string;
  workerName: string;
  currentRole?: WorkerRole;
  editable?: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { locale } = useI18n();
  const copy = projectAgentCopy(locale);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string>();

  async function submitRole(role: WorkerRoleInput | null): Promise<boolean> {
    setBusy(true);
    setErrorText(undefined);
    try {
      await requestProjectAgentControl({
        operation: REMOTE_WORKER_ROLE_CONTRACT.controlOperation,
        sessionId: leadSessionId,
        worker: workerSessionId,
        role,
      });
      onSaved();
      return true;
    } catch (error) {
      setErrorText(extractProjectAgentFailure(error, locale).phrase);
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{copy.roleEditTitle(workerName)}</DialogTitle>
        </DialogHeader>
        <WorkerRoleEditor
          locale={locale}
          copy={copy}
          workerName={workerName}
          currentRole={currentRole}
          editable={editable}
          busy={busy}
          layout="dialog"
          components={roleEditorComponents}
          errorNotice={
            errorText ? (
              <p role="alert" className="text-xs text-destructive-text">
                {errorText}
              </p>
            ) : undefined
          }
          onSave={(role) => submitRole(role)}
          onClear={() => submitRole(null)}
          onCancel={onClose}
        />
      </DialogContent>
    </Dialog>
  );
}
