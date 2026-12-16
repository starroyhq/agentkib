import { useMemo, useState } from "react";
import type {
  ProjectAgentTeamOverview,
  ProjectAgentTeamSettings,
  ProjectAgentTeamTemplate,
} from "@agentkib/web-client";
import { Minus, Plus } from "lucide-react";
import { useSessionPlatform } from "../../session-platform";
import { workerRolePresets } from "../../worker-role-presets";
import { OperationCopy, OperationRow, TOUCH_TARGET } from "./operation-layout";
import { projectAgentTeamCopy } from "./project-agent-team-copy";
import { ProjectAgentTeamDiagram, TeamClosingPositionsCallout } from "./project-agent-team-diagram";
import {
  defaultPreviewRuleId,
  pickTemplateTier,
  projectTeamPreview,
  resolveTeamRoleLabel,
  resolveTeamRuleLabel,
  resolveTeamTemplateLabel,
} from "./project-agent-team-preview-model";
import "./project-agent-team-preview.css";

interface TeamPreviewDraft {
  templateId: string | null;
  tier?: number;
  ruleId?: string;
}

function initialDraftFrom(settings: ProjectAgentTeamSettings): TeamPreviewDraft {
  const savedTemplate = settings.templates.find(
    ({ templateId }) => templateId === settings.team.templateId,
  );
  if (!savedTemplate) {
    return { templateId: null };
  }
  const tier = pickTemplateTier(savedTemplate, settings.team.tier);
  return {
    templateId: savedTemplate.templateId,
    tier: tier?.workers,
    ruleId: defaultPreviewRuleId(savedTemplate),
  };
}

/**
 * Pure-draft 7-tier dynamic preview dialog (P9 D1).
 * Never creates sessions, assigns workers, persists changes, or probes native providers.
 */
export function ProjectAgentTeamPreviewDialog({
  settings,
  locale,
  leadDisplay,
  workerModels,
  agentName,
  onClose,
}: {
  settings: ProjectAgentTeamSettings;
  locale: string;
  leadDisplay?: string;
  workerModels?: ReadonlyMap<string, string>;
  agentName?: (agent: string) => string;
  onClose(): void;
}) {
  const {
    kind,
    historySearch,
    components: { Button, SessionDialog },
  } = useSessionPlatform();
  const touch = kind === "web" ? TOUCH_TARGET : undefined;
  const text = projectAgentTeamCopy(locale);
  const resolveAgentName = agentName ?? historySearch?.agentName ?? ((id: string) => id);

  const [draft, setDraft] = useState<TeamPreviewDraft>(() => initialDraftFrom(settings));

  const projection = useMemo(
    () =>
      projectTeamPreview(settings, {
        templateId: draft.templateId,
        tier: draft.tier,
        ruleId: draft.ruleId,
        locale,
      }),
    [draft.ruleId, draft.templateId, draft.tier, locale, settings],
  );

  const selectTemplate = (template: ProjectAgentTeamTemplate) => {
    const nextTier = pickTemplateTier(template, draft.tier);
    setDraft({
      templateId: template.templateId,
      tier: nextTier?.workers,
      ruleId: defaultPreviewRuleId(template),
    });
  };

  const stepTier = (delta: -1 | 1) => {
    if (!projection.tier || projection.availableTiers.length === 0) return;
    const currentIndex = projection.availableTiers.indexOf(projection.tier.workers);
    if (currentIndex < 0) return;
    const nextWorkers = projection.availableTiers[currentIndex + delta];
    if (nextWorkers === undefined) return;
    setDraft((current) => ({ ...current, tier: nextWorkers }));
  };

  const selectTier = (workers: number) => {
    if (!projection.availableTiers.includes(workers)) return;
    setDraft((current) => ({ ...current, tier: workers }));
  };

  const currentIndex =
    projection.tier !== undefined ? projection.availableTiers.indexOf(projection.tier.workers) : -1;
  const canStepDown = currentIndex > 0;
  const canStepUp = currentIndex >= 0 && currentIndex < projection.availableTiers.length - 1;

  return (
    <SessionDialog
      title={text.title}
      closeLabel={text.close}
      onClose={onClose}
      className="md:max-w-2xl"
      bodyClassName="space-y-4"
    >
      <div className="team-preview-controls">
        <div className="team-preview-segment" role="group" aria-label={text.title}>
          <Button
            type="button"
            variant={projection.mode === "free" ? "default" : "outline"}
            size="sm"
            className={touch}
            aria-pressed={projection.mode === "free"}
            onClick={() => setDraft({ templateId: null })}
          >
            {text.free}
          </Button>
          {settings.templates.map((template) => {
            const active =
              projection.mode === "template" &&
              projection.template?.templateId === template.templateId;
            return (
              <Button
                key={template.templateId}
                type="button"
                variant={active ? "default" : "outline"}
                size="sm"
                className={touch}
                aria-pressed={active}
                onClick={() => selectTemplate(template)}
              >
                {resolveTeamTemplateLabel(template, locale)}
              </Button>
            );
          })}
        </div>

        {projection.mode === "template" && projection.tier && (
          <div className="team-preview-stepper-group" role="group" aria-label={text.count}>
            <span className="text-xs font-medium text-muted-foreground">{text.count}</span>
            <div className="inline-flex items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={text.fewer}
                className={touch}
                disabled={!canStepDown}
                onClick={() => stepTier(-1)}
              >
                <Minus aria-hidden="true" className="size-3.5" />
              </Button>
              <span
                data-tier-count=""
                className="min-w-7 text-center text-sm font-semibold tabular-nums text-foreground"
              >
                {projection.tier.workers}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={text.more}
                className={touch}
                disabled={!canStepUp}
                onClick={() => stepTier(1)}
              >
                <Plus aria-hidden="true" className="size-3.5" />
              </Button>
            </div>
            {projection.quickTiers.length > 0 && (
              <div className="inline-flex items-center gap-1">
                {projection.quickTiers.map((anchor) => {
                  const active = projection.tier?.workers === anchor;
                  return (
                    <Button
                      key={anchor}
                      type="button"
                      variant={active ? "default" : "outline"}
                      size="sm"
                      className={touch}
                      aria-pressed={active}
                      onClick={() => selectTier(anchor)}
                    >
                      {String(anchor)}
                    </Button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {projection.mode === "template" &&
        projection.template &&
        projection.template.rules.length > 1 && (
          <div
            className="flex flex-wrap items-center gap-1.5 text-xs"
            role="group"
            aria-label={text.exampleRule}
          >
            <span className="font-medium text-muted-foreground">{text.exampleRule}</span>
            {projection.template.rules.map((rule) => {
              const active = projection.selectedRule?.ruleId === rule.ruleId;
              return (
                <Button
                  key={rule.ruleId}
                  type="button"
                  variant={active ? "secondary" : "ghost"}
                  size="sm"
                  className={touch}
                  aria-pressed={active}
                  onClick={() => setDraft((current) => ({ ...current, ruleId: rule.ruleId }))}
                >
                  {resolveTeamRuleLabel(projection.template!, rule, locale)}
                </Button>
              );
            })}
          </div>
        )}

      {projection.mode === "free" ? (
        <div className="grid gap-3" data-team-preview-free="">
          <div className="rounded-lg border border-border bg-card px-3.5 py-3 text-sm font-medium text-foreground">
            {text.free}
          </div>
          <TeamClosingPositionsCallout closingPositions={projection.closingPositions} text={text} />
        </div>
      ) : (
        <ProjectAgentTeamDiagram
          projection={projection}
          locale={locale}
          text={text}
          leadDisplay={leadDisplay}
          agentName={resolveAgentName}
          workerModels={workerModels}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <span
          data-team-preview-badge="draft"
          className="rounded-md bg-muted px-2 py-1 text-xs font-medium text-muted-foreground"
        >
          {text.draftPreview}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={touch}
            disabled={!projection.isDirty}
            onClick={() => setDraft(initialDraftFrom(settings))}
          >
            {text.reset}
          </Button>
          <Button type="button" variant="outline" size="sm" className={touch} onClick={onClose}>
            {text.cancel}
          </Button>
        </div>
      </div>
    </SessionDialog>
  );
}

/**
 * Shared read-only summary entry rendered in both wide and narrow ProjectAgentPanel modes
 * once a capable host supplies overview.team. Strictly displays saved state, never draft state.
 */
export function ProjectAgentTeamSummarySection({
  overview,
  templates,
  locale,
  loading,
  error,
  onOpenPreview,
  onRetry,
}: {
  overview: ProjectAgentTeamOverview;
  templates?: readonly ProjectAgentTeamTemplate[];
  locale: string;
  loading: boolean;
  error?: string;
  onOpenPreview(): void;
  onRetry?(): void;
}) {
  const {
    kind,
    components: { Button },
  } = useSessionPlatform();
  const touch = kind === "web" ? TOUCH_TARGET : undefined;
  const text = projectAgentTeamCopy(locale);

  const currentTemplate = templates?.find(({ templateId }) => templateId === overview.templateId);
  const templateLabel = currentTemplate
    ? resolveTeamTemplateLabel(currentTemplate, locale)
    : overview.templateId === "software-development"
      ? text.software
      : (overview.templateId ?? text.free);

  const badgeLabel =
    overview.templateId && overview.tier !== undefined
      ? `${templateLabel} · ${text.tier(overview.tier)}`
      : text.free;

  const roleLabel = (roleId: string) => {
    if (currentTemplate) return resolveTeamRoleLabel(currentTemplate, roleId, locale);
    if (overview.templateId === "software-development") {
      return workerRolePresets(locale).find(({ id }) => id === roleId)?.label ?? roleId;
    }
    return roleId;
  };

  return (
    <div
      data-operation-card=""
      data-project-agent-team-summary=""
      className="overflow-hidden rounded-xl border border-border/75 bg-card [&>*:last-child]:border-b-0"
    >
      <OperationRow className="min-h-12 items-start justify-between gap-3 py-2.5">
        <OperationCopy title={text.title}>
          <span className="inline-flex rounded-md bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary-text">
            {badgeLabel}
          </span>
          {overview.templateId && overview.boundary && (
            <div className="mt-1.5 grid gap-1 text-xs">
              {(
                [
                  ["delegate", text.delegate],
                  ["cover", text.cover],
                ] as const
              ).map(
                ([key, label]) =>
                  overview.boundary![key].length > 0 && (
                    <div key={key} className="flex flex-wrap items-center gap-1">
                      <span className="text-muted-foreground">{label}</span>
                      {overview.boundary![key].map(({ roleId }) => (
                        <span
                          key={roleId}
                          className="rounded-md bg-muted px-1.5 py-0.5 text-[11px]"
                        >
                          {roleLabel(roleId)}
                        </span>
                      ))}
                    </div>
                  ),
              )}
            </div>
          )}
        </OperationCopy>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={touch}
          disabled={loading}
          onClick={onOpenPreview}
        >
          {text.preview}
        </Button>
      </OperationRow>
      {error && (
        <OperationRow className="min-h-0 justify-between gap-2 py-2">
          <p role="alert" className="min-w-0 flex-1 text-xs text-destructive-text">
            {error}
          </p>
          {onRetry && (
            <Button type="button" variant="outline" size="sm" className={touch} onClick={onRetry}>
              {text.retry}
            </Button>
          )}
        </OperationRow>
      )}
    </div>
  );
}
