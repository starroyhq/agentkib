import { useState } from "react";
import { REMOTE_WORKER_ROLE_CONTRACT } from "@agentkib/runtime-protocol";
import type { WorkerRole, WorkerRoleInput } from "@agentkib/web-client";
import {
  extractProjectAgentFailure,
  projectAgentCopy,
  sanitizeSingleLineRoleLabel,
  validateWorkerRoleDraft,
  WORKER_ROLE_LIMITS,
  workerRolePresets,
} from "@agentkib/session-ui";
import { Button } from "@agentkib/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@agentkib/ui/dialog";
import { Input } from "@agentkib/ui/input";
import { Textarea } from "@agentkib/ui/textarea";
import { requestProjectAgentControl } from "./conversation/features/sessions/project-agent-adapter";
import { useI18n } from "@/core/useI18n";

export function SidebarWorkerRoleDialog({
  leadSessionId,
  workerSessionId,
  workerName,
  currentRole,
  onClose,
  onSaved,
}: {
  leadSessionId: string;
  workerSessionId: string;
  workerName: string;
  currentRole?: WorkerRole;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { locale } = useI18n();
  const copy = projectAgentCopy(locale);
  const presets = workerRolePresets(locale);
  const [label, setLabel] = useState(currentRole?.label ?? "");
  const [description, setDescription] = useState(currentRole?.description ?? "");
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string>();

  const trimmedLabelLen = sanitizeSingleLineRoleLabel(label).trim().length;
  const trimmedDescLen = description.trim().length;
  const validation = validateWorkerRoleDraft(label, description);
  const canSubmit = !busy && validation.valid;
  const canClear = !busy && !!currentRole;

  async function submitRole(role: WorkerRoleInput | null) {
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
      onClose();
    } catch (error) {
      setErrorText(extractProjectAgentFailure(error, locale).phrase);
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
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <span className="text-xs text-muted-foreground">{copy.rolePresetsLabel}</span>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={copy.rolePresetsLabel}>
              {presets.map((preset) => {
                const active =
                  sanitizeSingleLineRoleLabel(label).trim() === preset.label &&
                  description.trim() === preset.description;
                return (
                  <Button
                    key={preset.id}
                    type="button"
                    size="sm"
                    variant={active ? "secondary" : "outline"}
                    disabled={busy}
                    aria-pressed={active}
                    onClick={() => {
                      setLabel(preset.label);
                      setDescription(preset.description);
                    }}
                  >
                    {preset.label}
                  </Button>
                );
              })}
            </div>
          </div>
          <label className="grid gap-1.5">
            <span className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>{copy.roleLabelField}</span>
              <span className="tabular-nums">
                {trimmedLabelLen}/{WORKER_ROLE_LIMITS.labelMax}
              </span>
            </span>
            <Input
              type="text"
              maxLength={WORKER_ROLE_LIMITS.labelMax}
              value={label}
              disabled={busy}
              placeholder={copy.roleLabelPlaceholder}
              onChange={(event) => setLabel(sanitizeSingleLineRoleLabel(event.target.value))}
            />
          </label>
          <label className="grid gap-1.5">
            <span className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>{copy.roleDescriptionField}</span>
              <span className="tabular-nums">
                {trimmedDescLen}/{WORKER_ROLE_LIMITS.descriptionMax}
              </span>
            </span>
            <Textarea
              rows={4}
              maxLength={WORKER_ROLE_LIMITS.descriptionMax}
              value={description}
              disabled={busy}
              placeholder={copy.roleDescriptionPlaceholder}
              onChange={(event) => setDescription(event.target.value)}
              className="min-h-24 resize-y text-sm"
            />
          </label>
          {errorText && (
            <p role="alert" className="text-xs text-destructive-text">
              {errorText}
            </p>
          )}
        </div>
        <DialogFooter>
          {currentRole && (
            <Button
              type="button"
              variant="ghost"
              className="mr-auto text-muted-foreground"
              disabled={!canClear}
              onClick={() => void submitRole(null)}
            >
              {copy.roleClear}
            </Button>
          )}
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            {copy.cancel}
          </Button>
          <Button
            type="button"
            disabled={!canSubmit}
            onClick={() => {
              if (validation.valid) void submitRole(validation.input);
            }}
          >
            {copy.save}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
