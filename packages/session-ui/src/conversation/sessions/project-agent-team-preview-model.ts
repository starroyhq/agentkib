import type {
  ProjectAgentTeamPosition,
  ProjectAgentTeamRosterEntry,
  ProjectAgentTeamRule,
  ProjectAgentTeamSettings,
  ProjectAgentTeamSuggestion,
  ProjectAgentTeamSuggestionView,
  ProjectAgentTeamTemplate,
  ProjectAgentTeamTier,
} from "@agentkib/web-client";
import { workerRolePresets } from "../../worker-role-presets";
import { projectAgentTeamCopy } from "./project-agent-team-copy";

export const DEFAULT_PREVIEW_RULE_ID = "cross-layer";
export const QUICK_TIER_ANCHORS = [2, 5, 8] as const;

export interface TeamRoleSummary {
  roleId: string;
  roleLabel: string;
}

export type TeamPreviewPresence =
  | { kind: "vacant" }
  | {
      kind: "occupied";
      status: Exclude<ProjectAgentTeamRosterEntry["status"], "vacant">;
      sessionId: string;
      worker?: string;
      resetsAt?: number;
      temporaryCover?: true;
    };

export interface TeamPreviewNode {
  positionId: string;
  roleId: string;
  roleLabel: string;
  roleDescription: string;
  judgmentLabels: string[];
  suggestion: ProjectAgentTeamSuggestion;
  suggestionStatus?: ProjectAgentTeamSuggestionView["status"];
  change: "retained" | "added";
  presence: TeamPreviewPresence;
  interimDualDuties: TeamRoleSummary[];
}

export type TeamDiagramStage =
  | { kind: "approval"; key: string }
  | { kind: "positions"; key: string; parallel: boolean; nodes: TeamPreviewNode[] };

export interface TeamClosingPosition {
  positionId: string;
  roleId: string;
  roleLabel: string;
  occupied: boolean;
  status: ProjectAgentTeamRosterEntry["status"];
  sessionId?: string;
  worker?: string;
}

export interface TeamLeadPreviewSummary {
  /** Roles outside the previewed tier (and not covered by an in-tier interim dual-duty). */
  plannedOutsideTierRoles: TeamRoleSummary[];
  /** Roles in the previewed tier that currently have a bound specialist without temporaryCover. */
  actualDelegatedRoles: TeamRoleSummary[];
  /** Roles in the previewed tier that are open/newly added or currently under temporaryCover. */
  actualAwaitingSpecialistRoles: TeamRoleSummary[];
  /** Complete set of roles currently covered by Lead in actual presence (outside tier + awaiting specialist). */
  actualLeadCoveredRoles: TeamRoleSummary[];
}

export interface TeamPreviewInput {
  templateId: string | null;
  tier?: number;
  ruleId?: string;
  locale: string;
}

export interface TeamPreviewProjection {
  mode: "free" | "template";
  template?: ProjectAgentTeamTemplate;
  templateLabel?: string;
  tier?: ProjectAgentTeamTier;
  availableTiers: number[];
  quickTiers: number[];
  minWorkers?: number;
  maxWorkers?: number;
  selectedRule?: ProjectAgentTeamRule;
  selectedRuleLabel?: string;
  isDirty: boolean;
  stages: TeamDiagramStage[];
  closingPositions: TeamClosingPosition[];
  leadSummary: TeamLeadPreviewSummary;
}

/**
 * Software development interim dual-duty mapping per P9 §9.2 & Ruling §2.1:
 * - Tiers 2–3: backend (pos-dev-1) covers frontend until frontend joins at tier 4.
 * - Tiers 2–4: reviewer (pos-review) covers qa until qa joins at tier 5.
 */
const INTERIM_DUAL_DUTIES: ReadonlyArray<{ holderRoleId: string; coveredRoleId: string }> = [
  { holderRoleId: "backend", coveredRoleId: "frontend" },
  { holderRoleId: "reviewer", coveredRoleId: "qa" },
];

export function resolveTeamRoleLabel(
  template: ProjectAgentTeamTemplate,
  roleId: string,
  locale: string,
): string {
  if (template.builtin) {
    const preset = workerRolePresets(locale).find(({ id }) => id === roleId);
    if (preset) return preset.label;
  }
  return template.roles.find((role) => role.roleId === roleId)?.label ?? roleId;
}

export function resolveTeamRoleDescription(
  template: ProjectAgentTeamTemplate,
  roleId: string,
  locale: string,
): string {
  if (template.builtin) {
    const preset = workerRolePresets(locale).find(({ id }) => id === roleId);
    if (preset) return preset.description;
  }
  return template.roles.find((role) => role.roleId === roleId)?.description ?? "";
}

export function resolveTeamTemplateLabel(
  template: ProjectAgentTeamTemplate,
  locale: string,
): string {
  return template.builtin ? projectAgentTeamCopy(locale).software : template.label;
}

export function resolveTeamRuleLabel(
  template: ProjectAgentTeamTemplate,
  rule: ProjectAgentTeamRule,
  locale: string,
): string {
  if (template.builtin) {
    const localized = projectAgentTeamCopy(locale).builtinRules[rule.ruleId];
    if (localized) return localized;
  }
  return rule.label;
}

/**
 * Picks a fixed rule for diagram staging independent of the selected tier so
 * stepping 2 -> 8 -> 2 never jumps between rules or shuffles existing seats.
 */
export function defaultPreviewRuleId(template: ProjectAgentTeamTemplate): string | undefined {
  if (template.rules.some((rule) => rule.ruleId === DEFAULT_PREVIEW_RULE_ID)) {
    return DEFAULT_PREVIEW_RULE_ID;
  }
  return template.rules[0]?.ruleId;
}

export function pickTemplateTier(
  template: ProjectAgentTeamTemplate,
  preferredWorkers?: number,
): ProjectAgentTeamTier | undefined {
  if (preferredWorkers !== undefined) {
    const exact = template.tiers.find(({ workers }) => workers === preferredWorkers);
    if (exact) return exact;
  }
  return (
    template.tiers.find(({ workers }) => workers === 5) ??
    template.tiers.find(({ workers }) => workers === 2) ??
    template.tiers[0]
  );
}

function emptyLeadSummary(): TeamLeadPreviewSummary {
  return {
    plannedOutsideTierRoles: [],
    actualDelegatedRoles: [],
    actualAwaitingSpecialistRoles: [],
    actualLeadCoveredRoles: [],
  };
}

function closingPositionsForSavedTemplate(
  settings: ProjectAgentTeamSettings,
  nextTemplateId: string | null,
  nextPositionIds: ReadonlySet<string>,
  locale: string,
): TeamClosingPosition[] {
  const savedTemplate = settings.templates.find(
    ({ templateId }) => templateId === settings.team.templateId,
  );
  if (!settings.team.templateId || settings.team.positions.length === 0) return [];
  const sameTemplate = nextTemplateId === settings.team.templateId;
  return settings.team.positions.flatMap((entry) => {
    if (sameTemplate && nextPositionIds.has(entry.positionId)) return [];
    const roleLabel = savedTemplate
      ? resolveTeamRoleLabel(savedTemplate, entry.roleId, locale)
      : entry.roleId;
    return [
      {
        positionId: entry.positionId,
        roleId: entry.roleId,
        roleLabel,
        occupied: Boolean(entry.sessionId),
        status: entry.status,
        sessionId: entry.sessionId,
        worker: entry.worker,
      },
    ];
  });
}

function buildPresence(entry?: ProjectAgentTeamRosterEntry): TeamPreviewPresence {
  if (!entry || !entry.sessionId || entry.status === "vacant") {
    return { kind: "vacant" };
  }
  return {
    kind: "occupied",
    status: entry.status,
    sessionId: entry.sessionId,
    worker: entry.worker,
    resetsAt: entry.resetsAt,
    temporaryCover: entry.temporaryCover,
  };
}

export function projectTeamPreview(
  settings: ProjectAgentTeamSettings,
  input: TeamPreviewInput,
): TeamPreviewProjection {
  const { templateId, locale } = input;
  const savedTeam = settings.team;

  if (templateId === null) {
    const closingPositions = closingPositionsForSavedTemplate(
      settings,
      null,
      new Set<string>(),
      locale,
    );
    return {
      mode: "free",
      availableTiers: [],
      quickTiers: [],
      isDirty: savedTeam.templateId !== null,
      stages: [],
      closingPositions,
      leadSummary: emptyLeadSummary(),
    };
  }

  const template = settings.templates.find((candidate) => candidate.templateId === templateId);
  if (!template) {
    return {
      mode: "free",
      availableTiers: [],
      quickTiers: [],
      isDirty: savedTeam.templateId !== null,
      stages: [],
      closingPositions: [],
      leadSummary: emptyLeadSummary(),
    };
  }

  const availableTiers = template.tiers.map(({ workers }) => workers).sort((a, b) => a - b);
  const quickTiers = QUICK_TIER_ANCHORS.filter((anchor) => availableTiers.includes(anchor));
  const tier = pickTemplateTier(template, input.tier);
  if (!tier) {
    return {
      mode: "free",
      availableTiers: [],
      quickTiers: [],
      isDirty: savedTeam.templateId !== null,
      stages: [],
      closingPositions: [],
      leadSummary: emptyLeadSummary(),
    };
  }
  const tierPositionIds = tier.positions;
  const tierPositionIdSet = new Set(tierPositionIds);
  const sameAsSavedTemplate = savedTeam.templateId === template.templateId;

  const savedByPositionId = new Map<string, ProjectAgentTeamRosterEntry>();
  if (sameAsSavedTemplate) {
    for (const entry of savedTeam.positions) {
      savedByPositionId.set(entry.positionId, entry);
    }
  }

  const suggestionByPositionId = new Map<string, ProjectAgentTeamSuggestionView["status"]>();
  for (const view of settings.suggestions) {
    if (view.templateId === template.templateId) {
      suggestionByPositionId.set(view.positionId, view.status);
    }
  }

  const positionById = new Map<string, ProjectAgentTeamPosition>();
  for (const position of template.positions) {
    positionById.set(position.positionId, position);
  }

  const activePositions = tierPositionIds.flatMap((id) => {
    const found = positionById.get(id);
    return found ? [found] : [];
  });
  const activeRoleIds = new Set(activePositions.map(({ roleId }) => roleId));
  const templateRoleIds = new Set(template.roles.map(({ roleId }) => roleId));

  // Interim dual-duty resolution (2-3 backend covers frontend; 2-4 reviewer covers qa).
  const interimCoveredRoleIds = new Set<string>();
  const dualDutiesByHolder = new Map<string, TeamRoleSummary[]>();
  for (const { holderRoleId, coveredRoleId } of INTERIM_DUAL_DUTIES) {
    if (
      activeRoleIds.has(holderRoleId) &&
      templateRoleIds.has(coveredRoleId) &&
      !activeRoleIds.has(coveredRoleId)
    ) {
      interimCoveredRoleIds.add(coveredRoleId);
      const list = dualDutiesByHolder.get(holderRoleId) ?? [];
      list.push({
        roleId: coveredRoleId,
        roleLabel: resolveTeamRoleLabel(template, coveredRoleId, locale),
      });
      dualDutiesByHolder.set(holderRoleId, list);
    }
  }

  const nodesByPositionId = new Map<string, TeamPreviewNode>();
  const activeNodes: TeamPreviewNode[] = activePositions.map((position) => {
    const savedEntry = savedByPositionId.get(position.positionId);
    const role = template.roles.find(({ roleId }) => roleId === position.roleId);
    const node: TeamPreviewNode = {
      positionId: position.positionId,
      roleId: position.roleId,
      roleLabel: resolveTeamRoleLabel(template, position.roleId, locale),
      roleDescription: resolveTeamRoleDescription(template, position.roleId, locale),
      judgmentLabels: role?.judgments.map(({ label }) => label) ?? [],
      suggestion: position.suggestion,
      suggestionStatus: suggestionByPositionId.get(position.positionId),
      change: savedEntry ? "retained" : "added",
      presence: buildPresence(savedEntry),
      interimDualDuties: dualDutiesByHolder.get(position.roleId) ?? [],
    };
    nodesByPositionId.set(position.positionId, node);
    return node;
  });

  // Rule selection is strictly pinned to the chosen ruleId (defaulting to fixed cross-layer)
  // rather than recalculating by tier coverage, preventing nodes from jumping across tiers.
  const fixedRuleId = input.ruleId ?? defaultPreviewRuleId(template);
  const selectedRule =
    template.rules.find((rule) => rule.ruleId === fixedRuleId) ?? template.rules[0];

  const placedPositionIds = new Set<string>();
  const stages: TeamDiagramStage[] = [];
  if (selectedRule) {
    selectedRule.stages.forEach((stage, stageIndex) => {
      const members = activeNodes.filter(
        (node) => stage.roles.includes(node.roleId) && !placedPositionIds.has(node.positionId),
      );
      for (const member of members) placedPositionIds.add(member.positionId);
      if (members.length > 0) {
        stages.push({
          kind: "positions",
          key: members.map((m) => m.positionId).join("+"),
          parallel: members.length > 1,
          nodes: members,
        });
      } else if (stage.userApproval) {
        stages.push({ kind: "approval", key: `approval-${stageIndex}` });
      }
    });
  }
  for (const node of activeNodes) {
    if (!placedPositionIds.has(node.positionId)) {
      stages.push({
        kind: "positions",
        key: node.positionId,
        parallel: false,
        nodes: [node],
      });
    }
  }

  // Compute fresh draft lead summary (NEVER copying savedTeam.boundary.cover into a draft tier).
  const delegatedRoleIds = new Set<string>();
  for (const node of activeNodes) {
    if (node.presence.kind === "occupied" && node.presence.temporaryCover !== true) {
      delegatedRoleIds.add(node.roleId);
    }
  }

  const plannedOutsideTierRoles: TeamRoleSummary[] = [];
  const actualDelegatedRoles: TeamRoleSummary[] = [];
  const actualAwaitingSpecialistRoles: TeamRoleSummary[] = [];
  const actualLeadCoveredRoles: TeamRoleSummary[] = [];

  for (const role of template.roles) {
    const summary: TeamRoleSummary = {
      roleId: role.roleId,
      roleLabel: resolveTeamRoleLabel(template, role.roleId, locale),
    };
    const inTier = activeRoleIds.has(role.roleId);
    const interimCoveredByRole = INTERIM_DUAL_DUTIES.find(
      ({ coveredRoleId, holderRoleId }) =>
        coveredRoleId === role.roleId &&
        interimCoveredRoleIds.has(coveredRoleId) &&
        activeRoleIds.has(holderRoleId),
    );

    if (inTier) {
      if (delegatedRoleIds.has(role.roleId)) {
        actualDelegatedRoles.push(summary);
      } else {
        actualAwaitingSpecialistRoles.push(summary);
        actualLeadCoveredRoles.push(summary);
      }
    } else if (interimCoveredByRole) {
      // Planned tier assigns this role as interim dual-duty (e.g., backend covers frontend at 2-3).
      // In actual presence, if the holder slot is vacant/temporaryCover, Lead still covers it until staffed.
      if (!delegatedRoleIds.has(interimCoveredByRole.holderRoleId)) {
        actualLeadCoveredRoles.push(summary);
      }
    } else {
      plannedOutsideTierRoles.push(summary);
      actualLeadCoveredRoles.push(summary);
    }
  }

  const closingPositions = closingPositionsForSavedTemplate(
    settings,
    template.templateId,
    tierPositionIdSet,
    locale,
  );

  return {
    mode: "template",
    template,
    templateLabel: resolveTeamTemplateLabel(template, locale),
    tier,
    availableTiers,
    quickTiers,
    minWorkers: availableTiers[0],
    maxWorkers: availableTiers[availableTiers.length - 1],
    selectedRule,
    selectedRuleLabel: selectedRule
      ? resolveTeamRuleLabel(template, selectedRule, locale)
      : undefined,
    isDirty: savedTeam.templateId !== template.templateId || savedTeam.tier !== tier?.workers,
    stages,
    closingPositions,
    leadSummary: {
      plannedOutsideTierRoles,
      actualDelegatedRoles,
      actualAwaitingSpecialistRoles,
      actualLeadCoveredRoles,
    },
  };
}
