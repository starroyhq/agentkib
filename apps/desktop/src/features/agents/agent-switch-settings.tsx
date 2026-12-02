import { useRef, useState, type ReactNode } from "react";
import { PowerOff } from "lucide-react";
import { Badge } from "@agentkib/ui/badge";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Card, CardHeader } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { AGENT_LABELS } from "@/core/agents";
import type { AgentKind } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { AgentIcon } from "./AgentIcon";

const impactOrder = { lead: 0, running: 1, worker: 2 } as const;

type DisableImpact = { id: string; title: string; kind: keyof typeof impactOrder };
type ChangePolicy = () => Promise<DisableConfirmation | void>;
export type DisableConfirmation = {
  objects: readonly DisableImpact[];
  total?: number;
  confirm: ChangePolicy;
};

/** Renderer inputs. The caller owns the authoritative state and revalidates any confirmation. */
export type AgentSwitchSettings = Partial<
  Record<AgentKind, { enabled: boolean; change?: (enabled: boolean) => ReturnType<ChangePolicy> }>
>;

export function useAgentSwitchSettings(settings: AgentSwitchSettings | undefined) {
  const changing = useRef(new Set<AgentKind>());
  const [busy, setBusy] = useState<AgentKind[]>([]);
  const [failed, setFailed] = useState<AgentKind[]>([]);
  const [confirmations, setConfirmations] = useState<
    { agent: AgentKind; request: DisableConfirmation; trigger?: HTMLElement }[]
  >([]);
  const confirmation = confirmations.find(
    ({ agent }) => settings?.[agent]?.enabled && settings[agent]?.change,
  );
  const dismiss = (agent: AgentKind) =>
    setConfirmations((current) => current.filter((entry) => entry.agent !== agent));

  async function submit(agent: AgentKind, operation: ChangePolicy, trigger?: HTMLElement) {
    if (changing.current.has(agent)) return;
    changing.current.add(agent);
    setBusy((current) => [...current, agent]);
    setFailed((current) => current.filter((id) => id !== agent));
    try {
      const request = await operation();
      if (request?.objects.length)
        setConfirmations((current) => [...current, { agent, request, trigger }]);
    } catch {
      setFailed((current) => [...current, agent]);
    } finally {
      changing.current.delete(agent);
      setBusy((current) => current.filter((id) => id !== agent));
    }
  }

  const control = (agent: AgentKind, row = false) => {
    const setting = settings?.[agent];
    if (!setting) return;
    const change = setting.change;
    return (
      <AgentEnableSwitch
        agent={agent}
        checked={setting.enabled}
        row={row}
        disabled={!change || busy.includes(agent) || confirmation?.agent === agent}
        busy={busy.includes(agent)}
        onChange={(enabled, trigger) => {
          if (change) void submit(agent, () => change(enabled), trigger);
        }}
      />
    );
  };
  const dialog = confirmation && (
    <DisableAgentDialog
      key={confirmation.agent}
      agent={confirmation.agent}
      objects={confirmation.request.objects}
      total={confirmation.request.total ?? confirmation.request.objects.length}
      trigger={confirmation.trigger}
      onCancel={() => dismiss(confirmation.agent)}
      onConfirm={() => {
        dismiss(confirmation.agent);
        void submit(confirmation.agent, confirmation.request.confirm, confirmation.trigger);
      }}
    />
  );
  return { control, dialog, failed };
}

function AgentEnableSwitch({
  agent,
  checked,
  row,
  disabled,
  busy,
  onChange,
}: {
  agent: AgentKind;
  checked: boolean;
  row: boolean;
  disabled: boolean;
  busy: boolean;
  onChange: (enabled: boolean, trigger?: HTMLElement) => void;
}) {
  const { tr } = useI18n();
  const control = useRef<HTMLElement>(null);
  return (
    <Switch
      render={<button type="button" />}
      nativeButton
      ref={control}
      data-agent-row-switch={row || undefined}
      className="after:-inset-2 enabled:cursor-pointer"
      checked={checked}
      disabled={disabled}
      aria-busy={busy || undefined}
      aria-label={tr("agents.toggleLabel", { agent: AGENT_LABELS[agent] })}
      onCheckedChange={(next) => onChange(next, control.current ?? undefined)}
    />
  );
}

export function DisabledAgentDetails({ agent, control }: { agent: AgentKind; control: ReactNode }) {
  const { tr } = useI18n();
  return (
    <Card className="min-h-[420px] overflow-hidden rounded-2xl border-border shadow-sm">
      <CardHeader className="flex min-h-[78px] flex-row items-center gap-3 border-b border-border px-5 py-4">
        <span className="shrink-0 opacity-45 grayscale">
          <AgentIcon agent={agent} />
        </span>
        <h2 className="mr-auto min-w-0 truncate text-lg font-semibold text-muted-foreground">
          {AGENT_LABELS[agent]} <Badge variant="outline">{tr("common.disabled")}</Badge>
          {agent === "deepseek-harness" && (
            <Badge variant="outline" className="ml-1">
              {tr("common.beta")}
            </Badge>
          )}
        </h2>
        {control}
      </CardHeader>
      <div className="grid min-h-[300px] place-content-center justify-items-center gap-2 p-6 text-center">
        <span className="grid size-12 place-items-center rounded-xl bg-muted text-muted-foreground">
          <PowerOff size={22} aria-hidden />
        </span>
        <strong className="text-sm font-semibold">{tr("common.disabled")}</strong>
        <span className="text-[13px] text-muted-foreground">{tr("agents.localDataKept")}</span>
      </div>
    </Card>
  );
}

function DisableAgentDialog({
  agent,
  objects,
  total,
  trigger,
  onCancel,
  onConfirm,
}: {
  agent: AgentKind;
  objects: readonly DisableImpact[];
  total: number;
  trigger?: HTMLElement;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { tr } = useI18n();
  const rows = [...objects].sort((left, right) => impactOrder[left.kind] - impactOrder[right.kind]);
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialogContent finalFocus={trigger ? () => trigger : undefined}>
        <AlertDialogTitle>
          {tr("agents.disableConfirm.title", { agent: AGENT_LABELS[agent] })}
        </AlertDialogTitle>
        <ul className="divide-y divide-border overflow-hidden rounded-[10px] border border-border bg-muted/25">
          {rows.slice(0, 3).map(({ id, title, kind }) => (
            <li
              key={`${kind}:${id}`}
              className="flex min-w-0 items-center gap-2 px-2.5 py-2 text-sm"
            >
              <AgentIcon agent={agent} compact />
              <span className="min-w-0 flex-1 truncate">{title}</span>
              <Badge variant="outline" className="shrink-0">
                {kind === "lead"
                  ? tr("sessions.projectAgent")
                  : kind === "running"
                    ? tr("conversation.running")
                    : "Worker"}
              </Badge>
            </li>
          ))}
          {total > 3 && (
            <li className="px-2.5 py-2 text-xs text-muted-foreground tabular-nums">
              {tr("agents.disableConfirm.more", { count: total - 3 })}
            </li>
          )}
        </ul>
        <AlertDialogFooter>
          <AlertDialogCancel>{tr("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>
            {tr("agents.disableConfirm.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
