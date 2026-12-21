import {
  assertReadResultSession,
  bindReadRefusal,
  deliverSessionJson,
  hasStagedRead,
  observeReadDelivery,
  readFromSession,
  sessionRequiresReadDelivery,
  type SessionReadDelivery,
  type RefreshReadDelivery,
} from "./read-delivery";
import {
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ROUTE_BASE,
  SESSION_RESOURCE_LIMIT,
  managedAgentOf,
  projectModelAvailability,
  projectModelChoiceAvailability,
  sessionProviderCapabilities,
  sessionProviderDeclaration,
  type ManagedAgent,
  type SessionProviderCapabilities,
} from "@agentkib/runtime-protocol";
import { projectContextUsage } from "@agentkib/backend/context-usage";
import { isAbsolute } from "node:path";
import { ArtifactError } from "./artifacts";
import { accessLevelOf } from "./accounts-admin";
import { hasPendingRows } from "./session-control-reasons";
import { HttpError } from "./http-error";
import { protectedReadRefusal } from "./read-request-errors";
import { settleClaudeAttachments } from "./claude-attachment-receipts";
import { ScopedSessionReadError, type ScopedSessionRead } from "./session-read-exit";
import * as sessionReads from "./session-read-routes";
import {
  isCodexMode,
  projectClaudeCapabilities,
  projectCodexCapabilities,
  sessionDeleteRequiresManage,
  type QueueEntry,
} from "./session-capability-projection";
import { projectMessageTextLimit, type ConversationResponse } from "./conversation-transport";
import { snapshotField } from "./catalog-stream";
import {
  CLAUDE_OBSERVED_PERMISSION_MODES,
  knownPermissionMode,
  projectPermissionModes,
} from "./permission-catalog";
import {
  type WebDevice,
  type Availability,
  type ContextResourceReference,
  type ContextResourceScope,
  type RememberedContextResource,
  digest,
  WORKSPACE_SCOPED_MODES,
} from "./service-types";
import {
  isOwnerWaitQueueEntry,
  codexScope,
  lanCodexScopeAllowed,
  queueScope,
  ownerWaitQueue,
  pendingInteractionDescriptions,
} from "./session-history";
import { artifactsFor } from "./server-lifecycle";
import type { WebAccessService } from "./service";

/** Context picker entries that keep an ID; the least recently listed ones go first. */
const CONTEXT_ARTIFACT_LIMIT = 20_000;

export function optionalString(value: unknown, max = 256) {
  return typeof value === "string" && value.trim() && value.length <= max ? value : undefined;
}

function projectAvailability(value: unknown): Availability {
  if (value && typeof value === "object") {
    const item = value as { available?: unknown; reason?: unknown };
    return {
      available: item.available === true,
      ...(optionalString(item.reason) ? { reason: optionalString(item.reason) } : {}),
    };
  }
  return { available: value === true };
}

function projectUsage(raw: unknown) {
  return projectContextUsage(raw);
}

export function projectUsageFields(
  svc: WebAccessService,
  snapshot: Record<string, unknown>,
  device?: WebDevice,
) {
  const projected = { ...snapshot };
  // The enclosing GET/SSE admission already checks the session's workspace.
  // Usage is an observation: it does not depend on send readiness or unknown outcomes.
  const permitted = svc.isFullAccess(device) && device?.advancedControl === true;
  const raw = Object.hasOwn(snapshot, "usage")
    ? snapshot.usage
    : "tokenUsage" in snapshot
      ? { available: true, tokenUsage: snapshot.tokenUsage, revision: snapshot.revision }
      : undefined;
  delete projected.tokenUsage;
  delete projected.usage;
  if (permitted && raw !== undefined) {
    const usage =
      projectContextUsage(raw) ??
      (raw === null ? { available: false, state: "unavailable" as const } : undefined);
    if (usage)
      projected.usage =
        snapshot.activity === "compacting"
          ? projectContextUsage({ ...usage, state: "pending" })
          : usage;
  }
  return projected;
}

/**
 * `permission` is display-only data about the mode a Claude session runs in. This is the edge
 * to browsers, so only the documented closed shape passes: anything else is dropped, never
 * repaired, and unknown keys are not copied.
 */
function projectPermission(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { mode, previous, possiblyAuto } = raw as Record<string, unknown>;
  if (mode !== null && !CLAUDE_OBSERVED_PERMISSION_MODES.has(mode as string)) return undefined;
  if (previous !== undefined && previous !== true) return undefined;
  if (possiblyAuto !== undefined && possiblyAuto !== true) return undefined;
  // `previous` is an earlier report, so it needs a mode; the hint marks an unknown mode only.
  if (previous === true && mode === null) return undefined;
  if (possiblyAuto === true && mode !== null) return undefined;
  return {
    mode: mode as string | null,
    ...(previous === true ? { previous: true as const } : {}),
    ...(possiblyAuto === true ? { possiblyAuto: true as const } : {}),
  };
}

export function projectPermissionField(snapshot: Record<string, unknown>) {
  if (!Object.hasOwn(snapshot, "permission")) return snapshot;
  const { permission: raw, ...rest } = snapshot;
  const permission = projectPermission(raw);
  return permission ? { ...rest, permission } : rest;
}

export function projectSessionProvider(value: unknown): SessionProviderCapabilities | undefined {
  if (!value || typeof value !== "object") return;
  const { create, models, contextUsage, composer, history, operations, pendingInteractions } =
    value as Partial<SessionProviderCapabilities>;
  if (
    (create?.mode !== "empty" && create?.mode !== "with-first-message") ||
    (create.catalogScope !== "host" && create.catalogScope !== "workspace") ||
    (models?.selection !== "independent" && models?.selection !== "variants") ||
    (contextUsage !== "live" && contextUsage !== "last-request" && contextUsage !== "unsupported")
  )
    return;
  return {
    history: { readState: history?.readState === true },
    operations: { execution: operations?.execution === true },
    create: {
      mode: create.mode,
      catalogScope: create.catalogScope,
      attachments: create.attachments === true,
      serviceTiers: create.serviceTiers === true,
      ...(typeof create.modelPicker === "boolean" ? { modelPicker: create.modelPicker } : {}),
      ...(typeof create.permissionPicker === "boolean"
        ? { permissionPicker: create.permissionPicker }
        : {}),
      ...(create.agentPresets === true ? { agentPresets: true } : {}),
      ...(create.verifyStartupModel === true ? { verifyStartupModel: true } : {}),
      ...(create.planMode === "mode" || create.planMode === "permissionMode"
        ? { planMode: create.planMode }
        : {}),
      ...(create.workspaceResources === true ? { workspaceResources: true } : {}),
      ...(create.goal === true ? { goal: true } : {}),
      ...(create.goal === true && create.goalBudget === "rounds" ? { goalBudget: "rounds" } : {}),
    },
    models: {
      selection: models.selection,
      modelDefault: models.modelDefault === true,
      effortDefault: models.effortDefault === true,
      clearEffort: models.clearEffort === true,
      fastTierIds: Array.isArray(models.fastTierIds)
        ? models.fastTierIds.slice(0, 32).filter((tier) => optionalString(tier, 128) !== undefined)
        : [],
      ...(models.prepare === true ? { prepare: true } : {}),
      ...(models.nativePicker === true ? { nativePicker: true } : {}),
    },
    contextUsage,
    ...(composer &&
    ["modelPicker", "permissionPicker", "attachments", "workspaceResources", "plan", "goal"].every(
      (key) => typeof composer[key as keyof typeof composer] === "boolean",
    )
      ? {
          composer: {
            modelPicker: composer.modelPicker,
            permissionPicker: composer.permissionPicker,
            attachments: composer.attachments,
            workspaceResources: composer.workspaceResources,
            plan: composer.plan,
            goal: composer.goal,
          },
        }
      : {}),
    ...(pendingInteractions?.approval === true || pendingInteractions?.question === true
      ? {
          pendingInteractions: {
            ...(pendingInteractions.approval === true ? { approval: true as const } : {}),
            ...(pendingInteractions.question === true ? { question: true as const } : {}),
          },
        }
      : {}),
  };
}

function optionRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function optionIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
}

function projectCreationModel(value: unknown) {
  const row = optionRecord(value);
  if (!row) return value;
  const {
    availability: _availability,
    blockedSelections: _blockedSelections,
    variants,
    ...fields
  } = row;
  const projectedVariants = Array.isArray(variants)
    ? variants.map((entry: unknown) => {
        const variant = optionRecord(entry);
        if (!variant) return entry;
        const { availability, blockedSelections: _blockedSelections, ...fields } = variant;
        const decision = projectModelAvailability(availability);
        return { ...fields, ...(decision && { availability: decision }) };
      })
    : variants;
  return {
    ...fields,
    ...(variants !== undefined && { variants: projectedVariants }),
    ...projectModelChoiceAvailability(row, {
      efforts: optionIds(row.efforts),
      serviceTierIds: optionIds(row.serviceTierIds),
      retainedVariants: Array.isArray(projectedVariants) ? projectedVariants.length : 0,
    }),
  };
}

export function projectNewSessionOptions(
  svc: WebAccessService,
  options: unknown,
  device: WebDevice,
) {
  const {
    models,
    defaults,
    nextTurnModelAvailability: _nextTurn,
    ...fields
  } = optionRecord(options) ?? {};
  const defaultRow = optionRecord(defaults);
  const projected = {
    ...fields,
    ...(models !== undefined && {
      models: Array.isArray(models) ? models.map(projectCreationModel) : models,
    }),
    ...(defaults !== undefined && {
      defaults: defaultRow
        ? {
            ...defaultRow,
            modelAvailability: projectModelAvailability(defaultRow.modelAvailability),
          }
        : defaults,
    }),
  };
  const provider = projectSessionProvider(fields.provider);
  if (!provider) return projected;
  const { planMode, workspaceResources, goal, goalBudget, ...create } = provider.create;
  const advanced =
    device.manage === true && device.advancedControl === true && svc.isFullAccess(device);
  return {
    ...projected,
    provider: {
      ...provider,
      create: {
        ...create,
        ...(planMode && (planMode !== "mode" || device.settings === true) ? { planMode } : {}),
        ...(workspaceResources && advanced && device.files === true ? { workspaceResources } : {}),
        ...(goal && advanced ? { goal, ...(goalBudget ? { goalBudget } : {}) } : {}),
      },
    },
  };
}

export function projectSettings(raw: unknown, usage: unknown, fullAccess: boolean) {
  const data =
    raw && typeof raw === "object"
      ? (raw as {
          available?: unknown;
          executionMode?: unknown;
          provider?: unknown;
          status?: unknown;
          settings?: {
            current?: Record<string, unknown>;
            selected?: Record<string, unknown>;
            applicationStatus?: unknown;
            defaults?: Record<string, unknown>;
            writable?: Record<string, unknown>;
          };
          current?: Record<string, unknown>;
          selected?: Record<string, unknown>;
          historicalSettings?: Record<string, unknown>;
          historicalUsage?: unknown;
          nextTurnModelAvailability?: unknown;
          applicationStatus?: unknown;
          defaults?: Record<string, unknown>;
          writable?: Record<string, unknown>;
          collaborationModes?: unknown;
          models?: unknown;
          policies?: unknown;
          serviceTiers?: unknown;
          permissionModes?: unknown;
          revision?: unknown;
          writeScope?: unknown;
          reason?: unknown;
        })
      : {};
  const current = data.current ?? data.settings?.current;
  const selected = data.selected ?? data.settings?.selected;
  const applicationStatus = data.applicationStatus ?? data.settings?.applicationStatus;
  const nextTurnModelAvailability = projectModelAvailability(data.nextTurnModelAvailability);
  const defaults = data.defaults ?? data.settings?.defaults;
  const writable = data.writable ?? data.settings?.writable;
  const provider = projectSessionProvider(data.provider);
  const devin = data.executionMode === "devin-print";
  const contextLimit = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
  const stringList = (value: unknown, max = 32) =>
    Array.isArray(value)
      ? [
          ...new Set(
            value
              .map((entry) => optionalString(entry, 128))
              .filter((entry): entry is string => !!entry),
          ),
        ].slice(0, max)
      : [];
  const tierIds = (value: unknown) =>
    Array.isArray(value)
      ? [
          ...new Set(
            value
              .map((entry) =>
                entry && typeof entry === "object"
                  ? optionalString((entry as Record<string, unknown>).id, 128)
                  : optionalString(entry, 128),
              )
              .filter((entry): entry is string => !!entry),
          ),
        ].slice(0, 32)
      : [];
  const models = Array.isArray(data.models)
    ? data.models.slice(0, devin ? 256 : 64).flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const model = value as Record<string, unknown>;
        const id = optionalString(model.id, 128);
        if (!id) return [];
        const name = optionalString(model.name, 256);
        const resolvedModel =
          data.executionMode === "claude-managed"
            ? optionalString(model.resolvedModel, 128)
            : undefined;
        const defaultEffort = optionalString(model.defaultEffort ?? model.default_effort, 128);
        // The provider an agent lists the model under (DeepSeek Harness).
        const group = optionalString(model.group, 256);
        const maxContextTokens =
          provider || devin ? contextLimit(model.maxContextTokens) : undefined;
        const variants =
          (provider?.models.selection === "variants" || (!provider && devin)) &&
          Array.isArray(model.variants)
            ? model.variants.slice(0, 128).flatMap((entry) => {
                if (!entry || typeof entry !== "object") return [];
                const variant = entry as Record<string, unknown>;
                const id = optionalString(variant.id, 128);
                if (!id) return [];
                const availability = projectModelAvailability(variant.availability);
                return [
                  {
                    id,
                    name: optionalString(variant.name, 256),
                    effort: optionalString(variant.effort, 128),
                    serviceTierId: optionalString(variant.serviceTierId, 128),
                    maxContextTokens: contextLimit(variant.maxContextTokens),
                    ...(availability && { availability }),
                  },
                ];
              })
            : undefined;
        const efforts = stringList(model.efforts);
        const serviceTierIds = tierIds(
          model.serviceTierIds ?? model.serviceTiers ?? model.service_tiers,
        );
        return [
          {
            id,
            ...(name ? { name } : {}),
            ...(group ? { group } : {}),
            ...(resolvedModel ? { resolvedModel } : {}),
            efforts,
            ...(defaultEffort ? { defaultEffort } : {}),
            serviceTierIds,
            ...(maxContextTokens ? { maxContextTokens } : {}),
            ...(variants?.length ? { variants } : {}),
            ...projectModelChoiceAvailability(model, {
              efforts,
              serviceTierIds,
              retainedVariants: variants?.length ?? 0,
            }),
          },
        ];
      })
    : [];
  const policies = Array.isArray(data.policies)
    ? data.policies.slice(0, 32).flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const policy = value as Record<string, unknown>;
        const id = optionalString(policy.id, 128);
        if (!id) return [];
        const name = optionalString(policy.name, 256) ?? id;
        const description = optionalString(policy.description, 1024);
        return [{ id, name, ...(description ? { description } : {}) }];
      })
    : [];
  const rawServiceTiers = [
    ...(Array.isArray(data.serviceTiers) ? data.serviceTiers : []),
    ...(Array.isArray(data.models)
      ? data.models.flatMap((model) => {
          if (!model || typeof model !== "object") return [];
          const { serviceTierOptions, serviceTiers } = model as Record<string, unknown>;
          const values = serviceTierOptions ?? serviceTiers;
          return Array.isArray(values) ? values : [];
        })
      : []),
  ];
  const serviceTiers = new Map(
    rawServiceTiers.slice(0, 256).flatMap((value) => {
      if (!value || typeof value !== "object") return [];
      const tier = value as Record<string, unknown>;
      const id = optionalString(tier.id, 128);
      if (!id) return [];
      const name = optionalString(tier.name, 256) ?? id;
      const description = optionalString(tier.description, 1024);
      return [[id, { id, name, ...(description ? { description } : {}) }] as const];
    }),
  );
  const codex = isCodexMode(data.executionMode);
  if (codex) {
    // The native settings catalog can list only IDs for a model's service tiers.
    const fastTierIds =
      provider?.models.fastTierIds ?? sessionProviderCapabilities("codex")?.models.fastTierIds;
    for (const id of new Set(models.flatMap((model) => model.serviceTierIds))) {
      if (serviceTiers.size >= 32) break;
      if (!serviceTiers.has(id))
        serviceTiers.set(id, { id, name: fastTierIds?.includes(id) ? "Fast" : id });
    }
  }
  const value = (source: Record<string, unknown> | undefined, key: string, fallback?: string) =>
    optionalString(source?.[key] ?? (fallback ? source?.[fallback] : undefined), 128);
  const projectValues = (current: Record<string, unknown> | undefined) => ({
    ...(value(current, "model", "modelId") ? { modelId: value(current, "model", "modelId") } : {}),
    ...(value(current, "effort") ? { effort: value(current, "effort") } : {}),
    ...(value(current, "mode") ? { mode: value(current, "mode") } : {}),
    ...(value(current, "policyId") ? { policyId: value(current, "policyId") } : {}),
    ...(knownPermissionMode(data.executionMode, value(current, "permissionMode"))
      ? { permissionMode: value(current, "permissionMode") }
      : {}),
    ...(value(current, "serviceTier", "serviceTierId")
      ? { serviceTierId: value(current, "serviceTier", "serviceTierId") }
      : {}),
    ...((provider || devin || data.executionMode === "claude-follower") &&
    contextLimit(current?.maxContextTokens)
      ? { maxContextTokens: contextLimit(current?.maxContextTokens) }
      : {}),
  });
  const reason = optionalString(data.reason);
  const writeScope =
    data.executionMode === "codex-follower" ? optionalString(data.writeScope, 128) : undefined;
  const historicalModel =
    codex || data.executionMode === "claude-managed" || data.executionMode === "claude-follower"
      ? value(data.historicalSettings, "modelId", "model")
      : undefined;
  const historicalEffort = codex ? value(data.historicalSettings, "effort") : undefined;
  const liveUsage = projectUsage(usage);
  const historicalUsage =
    provider || codex || devin || data.executionMode === "claude-follower"
      ? projectUsage(data.historicalUsage)
      : undefined;
  const projectedUsage =
    historicalUsage?.historical && (!liveUsage?.available || liveUsage.usedTokens === undefined)
      ? historicalUsage
      : liveUsage;
  return {
    available: data.available === true,
    ...(provider ? { provider } : {}),
    ...(reason ? { reason } : {}),
    ...(writeScope ? { writeScope } : {}),
    ...(optionalString(data.executionMode, 64)
      ? { executionMode: optionalString(data.executionMode, 64) }
      : {}),
    ...(optionalString(data.status, 64) ? { status: optionalString(data.status, 64) } : {}),
    revision: Number.isSafeInteger(data.revision) && Number(data.revision) >= 0 ? data.revision : 0,
    current: projectValues(current),
    ...(selected ? { selected: projectValues(selected) } : {}),
    ...(historicalModel || historicalEffort
      ? {
          historicalSettings: {
            ...(historicalModel ? { modelId: historicalModel } : {}),
            ...(historicalEffort ? { effort: historicalEffort } : {}),
          },
        }
      : {}),
    ...(nextTurnModelAvailability && { nextTurnModelAvailability }),
    ...(["pending", "confirmed", "unknown"].includes(String(applicationStatus))
      ? { applicationStatus }
      : {}),
    defaults: {
      ...(value(defaults, "model", "modelId")
        ? { modelId: value(defaults, "model", "modelId") }
        : {}),
      ...(value(defaults, "effort") ? { effort: value(defaults, "effort") } : {}),
      ...(value(defaults, "permissionMode")
        ? { permissionMode: value(defaults, "permissionMode") }
        : {}),
      ...(value(defaults, "serviceTier", "serviceTierId")
        ? { serviceTierId: value(defaults, "serviceTier", "serviceTierId") }
        : {}),
    },
    writable: {
      model: projectAvailability(writable?.model),
      effort: projectAvailability(writable?.effort),
      mode: projectAvailability(writable?.mode),
      policy: projectAvailability(writable?.policy),
      serviceTier: projectAvailability(writable?.serviceTier),
      ...(data.executionMode === "claude-managed" ||
      data.executionMode === "claude-follower" ||
      data.executionMode === "devin-print" ||
      data.executionMode === "acp-managed"
        ? { permissionMode: projectAvailability(writable?.permissionMode) }
        : {}),
      restoreDefaults:
        data.executionMode === "claude-managed" ||
        data.executionMode === "claude-follower" ||
        data.executionMode === "devin-print" ||
        data.executionMode === "acp-managed"
          ? projectAvailability(writable?.restoreDefaults)
          : {
              available:
                projectAvailability(writable?.model).available &&
                !!value(defaults, "model", "modelId"),
              ...(!value(defaults, "model", "modelId")
                ? { reason: REMOTE_ERROR_CODES.defaultsUnavailable }
                : {}),
            },
    },
    options: {
      models,
      policies,
      serviceTiers: [...serviceTiers.values()].slice(0, 32),
      ...(data.executionMode === "claude-managed" ||
      data.executionMode === "claude-follower" ||
      data.executionMode === "devin-print" ||
      data.executionMode === "acp-managed"
        ? {
            permissionModes: projectPermissionModes(
              data.executionMode,
              data.permissionModes,
              fullAccess,
              (value, max) => optionalString(value, max),
            ),
          }
        : {}),
      collaborationModes: Array.isArray(data.collaborationModes)
        ? data.collaborationModes.slice(0, 8).flatMap((entry) => {
            if (!entry || typeof entry !== "object") return [];
            const item = entry as Record<string, unknown>;
            if (item.id !== "plan" && item.id !== "default") return [];
            return [{ id: item.id, name: optionalString(item.name, 128) ?? item.id }];
          })
        : [],
    },
    ...(projectedUsage ? { usage: projectedUsage } : {}),
  };
}

export function projectGoal(raw: unknown, capabilities?: unknown) {
  const data = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawGoal =
    data.goal && typeof data.goal === "object" ? (data.goal as Record<string, unknown>) : undefined;
  const objective = optionalString(rawGoal?.objective, 16_000);
  const status = optionalString(rawGoal?.status, 64);
  const integer = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const actionSource =
    data.actions && typeof data.actions === "object"
      ? (data.actions as Record<string, unknown>)
      : {};
  const features =
    capabilities &&
    typeof capabilities === "object" &&
    (capabilities as Record<string, unknown>).features &&
    typeof (capabilities as Record<string, unknown>).features === "object"
      ? ((capabilities as Record<string, unknown>).features as Record<string, unknown>)
      : {};
  const reason = optionalString(data.reason);
  const rounds =
    rawGoal?.rounds && typeof rawGoal.rounds === "object"
      ? (rawGoal.rounds as Record<string, unknown>)
      : undefined;
  const detail = optionalString(rawGoal?.detail, 4096);
  return {
    available: data.available === true,
    ...(reason ? { reason } : {}),
    revision: Number.isSafeInteger(data.revision) && Number(data.revision) >= 0 ? data.revision : 0,
    // DeepSeek Harness bounds a goal by rounds rather than tokens.
    ...(data.budget === "rounds" ? { budget: "rounds" } : {}),
    ...(objective && status
      ? {
          goal: {
            objective,
            status,
            ...(integer(rawGoal?.tokenBudget) !== undefined
              ? { tokenBudget: integer(rawGoal?.tokenBudget) }
              : {}),
            ...(integer(rawGoal?.tokensUsed) !== undefined
              ? { tokensUsed: integer(rawGoal?.tokensUsed) }
              : {}),
            ...(integer(rawGoal?.elapsedMs) !== undefined
              ? { elapsedMs: integer(rawGoal?.elapsedMs) }
              : integer(rawGoal?.timeUsedSeconds) !== undefined
                ? { elapsedMs: integer(rawGoal?.timeUsedSeconds)! * 1000 }
                : {}),
            ...(integer(rounds?.used) !== undefined && integer(rounds?.limit) !== undefined
              ? { rounds: { used: integer(rounds?.used)!, limit: integer(rounds?.limit)! } }
              : {}),
            // Why a blocked goal stopped, in the agent's own words.
            ...(detail ? { detail } : {}),
          },
        }
      : {}),
    actions: {
      set: projectAvailability(actionSource.set ?? features["goal-set"]),
      pause: projectAvailability(actionSource.pause ?? features["goal-pause"]),
      resume: projectAvailability(actionSource.resume ?? features["goal-resume"]),
      clear: projectAvailability(actionSource.clear ?? features["goal-clear"]),
    },
  };
}

function safeRelativePath(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 2048 || isAbsolute(value)) return;
  if (value.includes("\\") || value.includes("\0")) return;
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return;
  return value;
}

export async function contextResources(
  svc: WebAccessService,
  sessionId: string,
  device: WebDevice,
  workspaceId: string,
  directoryId?: string,
) {
  const raw = (await svc.runtime({ operation: "resources", sessionId })) as Record<string, unknown>;
  const rawRevision =
    Number.isSafeInteger(raw?.revision) && Number(raw.revision) >= 0
      ? Number(raw.revision)
      : undefined;
  const revision =
    rawRevision ??
    Number(
      (
        (await svc.runtime({ operation: "live", sessionId, experimentalEnabled: true })) as {
          revision?: unknown;
        }
      ).revision,
    );
  if (!Number.isSafeInteger(revision) || revision < 0)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.stateUnavailable);
  return projectContextResources(
    svc,
    { deviceId: device.id, sessionId, workspaceId },
    raw,
    revision,
    directoryId,
  );
}

function rememberContextResource(
  svc: WebAccessService,
  id: string,
  resource: RememberedContextResource,
) {
  // Kept in order of listing; the oldest make way instead of refusing new listings.
  svc.contextArtifactRefs.delete(id);
  svc.contextArtifactRefs.set(id, resource);
  for (const oldest of svc.contextArtifactRefs.keys()) {
    if (svc.contextArtifactRefs.size <= CONTEXT_ARTIFACT_LIMIT) break;
    svc.contextArtifactRefs.delete(oldest);
  }
}

async function projectContextResources(
  svc: WebAccessService,
  scope: ContextResourceScope,
  raw: Record<string, unknown>,
  revision: number,
  directoryId?: string,
  draftAgent?: ManagedAgent,
) {
  const { deviceId, sessionId, workspaceId } = scope;
  const resources: {
    id: string;
    kind: ContextResourceReference["kind"];
    name: string;
    description?: string;
    navigationId?: string;
    available: boolean;
    reason?: string;
  }[] = [];
  const references = new Map<string, ContextResourceReference>();
  const seenIds = new Set<string>();
  const add = (bucket: string, defaultKind: ContextResourceReference["kind"]) => {
    const values =
      raw && Array.isArray(raw[bucket]) ? (raw[bucket] as unknown[]).slice(0, 512) : [];
    for (const value of values) {
      if (!value || typeof value !== "object") continue;
      const item = value as Record<string, unknown>;
      const kind =
        bucket === "contextReferences" && (item.kind === "file" || item.kind === "directory")
          ? item.kind
          : defaultKind;
      const nativeId = optionalString(item.id, 512);
      const relativePath = safeRelativePath(item.relativePath ?? item.relative_path);
      if ((kind === "file" || kind === "directory") && !nativeId && !relativePath) continue;
      if (kind !== "file" && kind !== "directory" && !nativeId) continue;
      const reference: ContextResourceReference = {
        kind,
        ...(nativeId ? { id: nativeId } : {}),
        ...(relativePath ? { relativePath } : {}),
      };
      const id = digest(`${svc.bootId}|${deviceId}|${sessionId}|${JSON.stringify(reference)}`);
      if (seenIds.has(id)) continue;
      const name = optionalString(item.name, 256) ?? relativePath?.split("/").at(-1) ?? nativeId;
      if (!name) continue;
      const description = optionalString(item.description, 1024);
      const availability = projectAvailability(
        item.available === undefined && item.enabled === undefined
          ? true
          : {
              available: item.available ?? item.enabled,
              reason: item.reason ?? (item.enabled === false ? "resource_disabled" : undefined),
            },
      );
      seenIds.add(id);
      if (availability.available) {
        references.set(id, reference);
        if (draftAgent) rememberContextResource(svc, id, { ...scope, draftAgent, reference });
      }
      resources.push({
        id,
        kind,
        name,
        ...(description ? { description } : {}),
        ...availability,
      });
    }
  };
  add("skills", "skill");
  add("plugins", "plugin");
  add("apps", "app");
  if (raw.executionMode !== "claude-managed") add("contextReferences", "file");
  let directory:
    | {
        directoryId: string;
        parentId?: string;
        entries: { id: string; name: string; kind: "file" | "directory"; revision: string }[];
      }
    | undefined;
  const artifacts = artifactsFor(svc, deviceId);
  if (artifacts) {
    try {
      const lease = await svc.workspaceFileLease();
      directory = await artifacts.list(scope, directoryId, lease);
      if (lease) await lease.confirm();
    } catch (error) {
      if (error instanceof ArtifactError) throw new HttpError(error.status, error.code);
      throw error;
    }
    for (const entry of directory.entries) {
      const id = digest(
        `${svc.bootId}|${deviceId}|${sessionId}|${workspaceId}|${entry.id}|${entry.revision}`,
      );
      rememberContextResource(svc, id, {
        ...scope,
        ...(draftAgent ? { draftAgent } : {}),
        artifactId: entry.id,
        revision: entry.revision,
      });
      resources.push({
        id,
        kind: entry.kind,
        name: entry.name,
        ...(entry.kind === "directory" ? { navigationId: entry.id } : {}),
        available: true,
      });
    }
  }
  return {
    response: {
      sessionId,
      revision,
      resources,
      ...(directory
        ? {
            directoryId: directory.directoryId,
            ...(directory.parentId ? { parentId: directory.parentId } : {}),
          }
        : {}),
    },
    references,
  };
}

export async function newSessionResources(svc: WebAccessService, hash: string, url: URL) {
  if (svc.options.acceptanceSessionId)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionControlNotAllowed);
  if (url.searchParams.has("sessionId"))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
  const device = svc.fullAccess(hash, "advancedControl");
  svc.grant(hash, REMOTE_CAPABILITIES.device.manage);
  svc.grant(hash, REMOTE_CAPABILITIES.device.files);
  const workspaceId = svc.field(url.searchParams.get("workspaceId"));
  const agent = managedAgentOf(url.searchParams.get("agent"));
  if (!agent || !sessionProviderCapabilities(agent)?.create.workspaceResources)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.unsupportedProviderResources);
  if (!(await svc.workspaceAllowed(workspaceId, device)))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  const bootId = svc.bootId;
  const directoryId = url.searchParams.get("directoryId") ?? undefined;
  if (directoryId && directoryId.length > 128)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidDirectoryId);
  const raw = (await svc
    .runtime({
      operation: "provider-workspace-resources",
      agent,
      workspaceId,
    })
    .catch(() => ({}))) as Record<string, unknown>;
  const { response } = await projectContextResources(
    svc,
    { deviceId: device.id, workspaceId, sessionId: `draft:${agent}:${workspaceId}` },
    raw ?? {},
    0,
    directoryId,
    agent,
  );
  if (!(await svc.workspaceAllowed(workspaceId, device)))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  if (svc.bootId !== bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  if (svc.fullAccess(hash, "advancedControl").id !== device.id)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
  svc.grant(hash, REMOTE_CAPABILITIES.device.manage);
  svc.grant(hash, REMOTE_CAPABILITIES.device.files);
  const { sessionId: _scope, ...resources } = response;
  return { ...resources, workspaceId };
}

export async function resolveContextResources(
  svc: WebAccessService,
  sessionId: string,
  hash: string,
  value: unknown,
  expectedRevision: number | { minimum: number },
  draftAgent?: ManagedAgent,
) {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > SESSION_RESOURCE_LIMIT ||
    value.some((id) => typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) ||
    new Set(value).size !== value.length
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidResourceIds);
  const device = svc.fullAccess(hash);
  const artifacts = artifactsFor(svc, device.id);
  const workspaceId = await codexScope(svc, sessionId, hash, false);
  const { response, references } = await contextResources(
    svc,
    sessionId,
    device,
    workspaceId,
    undefined,
  );
  if (
    typeof expectedRevision === "number"
      ? response.revision !== expectedRevision
      : response.revision < expectedRevision.minimum
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState);
  const resolved: ContextResourceReference[] = [];
  for (const id of value) {
    const native = references.get(id);
    if (native) {
      resolved.push(native);
      continue;
    }
    const artifact = svc.contextArtifactRefs.get(id);
    if (
      !artifact ||
      artifact.deviceId !== device.id ||
      artifact.workspaceId !== workspaceId ||
      (artifact.draftAgent ? artifact.draftAgent !== draftAgent : artifact.sessionId !== sessionId)
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.resourceUnavailable);
    if (artifact.draftAgent) {
      svc.fullAccess(hash, "advancedControl");
      svc.grant(hash, REMOTE_CAPABILITIES.device.files);
    }
    if ("reference" in artifact) {
      const { reference } = artifact;
      if (
        ![...references.values()].some(
          (current) =>
            current.kind === reference.kind &&
            current.id === reference.id &&
            current.relativePath === reference.relativePath,
        )
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.resourceUnavailable);
      resolved.push(reference);
      continue;
    }
    if (!artifacts) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.resourceUnavailable);
    try {
      const reference = await artifacts.resolveContextReference(
        { deviceId: device.id, workspaceId, sessionId: artifact.sessionId },
        artifact.artifactId,
        artifact.revision,
      );
      resolved.push({ kind: reference.kind, relativePath: reference.relativePath });
    } catch (error) {
      if (error instanceof ArtifactError) throw new HttpError(error.status, error.code);
      throw error;
    }
  }
  return resolved;
}

export async function readSessionCapabilities(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  url: URL,
  codexOnly: boolean,
  operation: "capabilities" | "inspect" = "capabilities",
) {
  const sessionId = svc.field(url.searchParams.get("sessionId"));
  const permission = operation === "inspect" ? "manage" : undefined;
  const device = svc.grant(hash, permission);
  const stamp = svc.grantStamp(hash);
  const boot = svc.bootId;
  const reader = svc.readerScope();
  const serviceEpoch = svc.serviceGrantEpoch;
  const lan = svc.options.mode === "lan";
  const tier = lan ? "lan" : svc.isFullAccess(device) ? "full" : "allowlist";
  let selectedGrant = { device, stamp };
  if (operation === "capabilities")
    bindReadRefusal(res, () => {
      const latest = assertDevice(device);
      if (boot !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
      if (
        selectedGrant.stamp !== svc.grantStamp(hash) &&
        !isReadOnlyDowngrade(device, stamp, latest)
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
    });
  const pending =
    operation === "capabilities" &&
    !sessionReads.preservesCapabilityResponse(url.pathname.slice(REMOTE_ROUTE_BASE.length), tier) &&
    svc.scopedSessionRead(res, hash, sessionId, true, codexOnly || lan, (currentStamp) => {
      const current = assertDevice(device);
      if (!isReadOnlyDowngrade(device, stamp, current)) return false;
      selectedGrant = { device: current, stamp: currentStamp };
      return true;
    });
  const scoped =
    pending &&
    (await sessionReads.withCurrentReadGrant(
      () => assertDevice(device),
      () => pending,
    ));
  if (scoped) return readScopedCapabilities(scoped, selectedGrant.device, selectedGrant.stamp);
  return readCatalogCapabilities(selectedGrant.device, selectedGrant.stamp, true);

  function assertDevice(expected: WebDevice) {
    const current = svc.grant(hash, permission, true);
    if (current.id !== expected.id) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    return current;
  }

  function isReadOnlyDowngrade(before: WebDevice, beforeStamp: string, current: WebDevice) {
    return (
      operation === "capabilities" &&
      before.advancedControl === true &&
      accessLevelOf(current) === "read" &&
      beforeStamp !== svc.grantStamp(hash) &&
      boot === svc.bootId &&
      reader === svc.readerScope() &&
      serviceEpoch === svc.serviceGrantEpoch
    );
  }

  async function readScopedCapabilities(
    plan: ScopedSessionRead,
    device: WebDevice,
    stamp: string,
    previousBinding?: { agent: string; workspaceId: string },
    allowReadOnlyRefresh = true,
  ): Promise<void> {
    const current = assertDevice(device);
    const params = {
      operation,
      sessionId,
      experimentalEnabled: svc.controlsEnabled(sessionId, current),
    };
    const delivery = observeReadDelivery(svc, {
      sessionId,
      role: "capabilities",
      requireStandaloneDelete:
        params.experimentalEnabled && requiresStandaloneDelete(svc, hash, current),
    });
    if (
      !delivery &&
      codexOnly &&
      params.experimentalEnabled &&
      requiresStandaloneDelete(svc, hash, current)
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionUnavailable);
    res.once("close", () => delivery?.close());
    let binding = previousBinding;
    let canRefresh = allowReadOnlyRefresh;
    const refresh: RefreshReadDelivery = async (error) => {
      const latest = assertDevice(device);
      if (
        !canRefresh ||
        res.destroyed ||
        !isReadOnlyDowngrade(device, stamp, latest) ||
        !(
          (error instanceof ScopedSessionReadError && error.refusal === "access-changed") ||
          (error instanceof HttpError && error.code === REMOTE_ERROR_CODES.accessChanged)
        )
      )
        return false;
      canRefresh = false;
      const next = plan.refresh?.();
      if (!next) return false;
      delivery?.close();
      await readScopedCapabilities(next, latest, svc.grantStamp(hash), binding, false);
      return true;
    };
    try {
      const reply = await plan.execute((claim) =>
        readFromSession(svc, params, delivery, claim, codexOnly || lan),
      );
      if (
        previousBinding &&
        (previousBinding.agent !== reply.binding.agent ||
          previousBinding.workspaceId !== reply.binding.workspaceId)
      )
        throw new ScopedSessionReadError("scope-changed");
      binding = reply.binding;
      if (sessionRequiresReadDelivery(binding.agent)) delivery?.assertProtected();
      return await respondSessionCapabilities(
        svc,
        res,
        hash,
        sessionId,
        { agent: binding.agent, workspace_id: binding.workspaceId },
        current,
        assertReadResultSession(reply.result, sessionId),
        true,
        reply.assertCurrent,
        plan,
        delivery,
        refresh,
      );
    } catch (error) {
      if (await refresh(error)) return;
      throw sessionReads.mapScopeFailure(error);
    } finally {
      if (!hasStagedRead(res)) delivery?.close();
    }
  }

  async function readCatalogCapabilities(
    device: WebDevice,
    stamp: string,
    allowReadOnlyRefresh: boolean,
  ): Promise<void> {
    const currentGrant = () => assertDevice(device);
    const session = await sessionReads.withCurrentReadGrant(currentGrant, () =>
      svc.catalogSession(sessionId),
    );
    const currentDevice = currentGrant();
    const codex = session?.agent === "codex";
    if (!session || (codexOnly && !codex))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    const allowed = (device: WebDevice) =>
      sessionReads.withCurrentReadGrant(currentGrant, () =>
        svc.options.mode === "lan" && codex
          ? lanCodexScopeAllowed(svc, sessionId, session.workspace_id)
          : svc.workspaceAllowed(session.workspace_id, device),
      );
    const inScope = await allowed(currentDevice);
    const admitted = currentGrant();
    if (!inScope && (!codex || svc.isFullAccess(admitted)))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    const request = {
      operation,
      sessionId,
      experimentalEnabled: svc.controlsEnabled(sessionId, admitted),
    };
    const claude = session.agent === "claude-code";
    const claudeRequest = claude ? svc.claudeSessionRequest : undefined;
    if (claude && !claudeRequest)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.unsupportedHost);
    const requireStandaloneDelete =
      inScope && request.experimentalEnabled && requiresStandaloneDelete(svc, hash, admitted);
    const delivery =
      codex && operation === "capabilities"
        ? observeReadDelivery(svc, {
            sessionId,
            role: "capabilities",
            requireStandaloneDelete,
          })
        : undefined;
    if (codex && operation === "capabilities" && requireStandaloneDelete && !delivery)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionUnavailable);
    res.once("close", () => delivery?.close());
    const assertCurrent = () => {
      currentGrant();
      if (stamp !== svc.grantStamp(hash))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
    };
    const mayRefresh = (candidate: WebDevice) =>
      allowReadOnlyRefresh && isReadOnlyDowngrade(device, stamp, candidate);
    try {
      let result;
      try {
        result = delivery
          ? await readFromSession(svc, request, delivery, undefined, true)
          : await svc.runtime(request, claudeRequest?.(request));
      } catch (error) {
        const current = currentGrant();
        if (mayRefresh(current) && (await allowed(current))) {
          const confirmed = currentGrant();
          if (mayRefresh(confirmed)) {
            delivery?.close();
            return await readCatalogCapabilities(confirmed, svc.grantStamp(hash), false);
          }
        }
        assertCurrent();
        throw protectedReadRefusal(error) ?? error;
      }
      const latest = currentGrant();
      delivery?.assertProtected();
      const stillAllowed = await allowed(latest);
      const current = currentGrant();
      if (!stillAllowed && (!codex || operation === "inspect" || svc.isFullAccess(current)))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
      if (stillAllowed && mayRefresh(current)) {
        delivery?.close();
        return await readCatalogCapabilities(current, svc.grantStamp(hash), false);
      }
      const refresh: RefreshReadDelivery = async (error) => {
        if (
          res.destroyed ||
          !(error instanceof HttpError) ||
          error.code !== REMOTE_ERROR_CODES.accessChanged
        )
          return false;
        const current = currentGrant();
        if (!mayRefresh(current) || !(await allowed(current))) return false;
        const confirmed = currentGrant();
        if (!mayRefresh(confirmed)) return false;
        await readCatalogCapabilities(confirmed, svc.grantStamp(hash), false);
        return true;
      };
      assertCurrent();
      if (operation === "inspect") return svc.json(res, 200, result);
      return await respondSessionCapabilities(
        svc,
        res,
        hash,
        sessionId,
        session,
        latest,
        assertReadResultSession(result, sessionId),
        stillAllowed,
        assertCurrent,
        undefined,
        delivery,
        refresh,
      );
    } finally {
      if (!hasStagedRead(res)) delivery?.close();
    }
  }
}

function requiresStandaloneDelete(svc: WebAccessService, hash: string, device: WebDevice) {
  return (
    hash !== "desktop-local" &&
    svc.options.mode !== "lan" &&
    device.organize === true &&
    device.manage !== true
  );
}

async function respondSessionCapabilities(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  sessionId: string,
  session: { agent: string; workspace_id: string },
  latest: WebDevice,
  result: unknown,
  stillAllowed: boolean,
  assertCurrent: () => void,
  scoped?: ScopedSessionRead,
  delivery?: SessionReadDelivery,
  refresh?: RefreshReadDelivery,
) {
  const codex = session.agent === "codex";
  const verified =
    session.agent === "deepseek-harness"
      ? svc.options.verifiedDshFollower === true
      : session.agent === "devin"
        ? svc.options.verifiedDevinManaged === true
        : session.agent === "antigravity" || svc.options.verifiedClaudeManaged === true;
  let lanOwnerWait: QueueEntry | undefined;
  let assertOwnerWaitCurrent: (() => void) | undefined;
  if (
    svc.options.mode === "lan" &&
    codex &&
    stillAllowed &&
    latest.send &&
    svc.controlsEnabled(sessionId, latest) &&
    snapshotField(result, "ownerWaitQueue") === true
  ) {
    delivery?.expectOwnerWait();
    const assertOwnerWaitGrant = () => {
      if (latest.id !== svc.grant(hash, REMOTE_CAPABILITIES.device.send, true).id)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    };
    assertOwnerWaitCurrent = assertOwnerWaitGrant;
    let entries;
    if (scoped) {
      const params = { operation: "queue-list", sessionId, ownerWaitOnly: true };
      const queue = await scoped.execute((claim) =>
        readFromSession(
          svc,
          params,
          delivery,
          {
            ...claim,
            expect: { workspaceId: session.workspace_id },
          },
          true,
        ),
      );
      queue.assertCurrent();
      assertOwnerWaitCurrent = () => {
        assertOwnerWaitGrant();
        queue.assertCurrent();
      };
      if (queue.binding.workspaceId !== session.workspace_id)
        throw new ScopedSessionReadError("scope-changed");
      entries = ((queue.result as { data?: QueueEntry[] }).data ?? []).filter((entry) =>
        isOwnerWaitQueueEntry(entry, session.workspace_id),
      );
    } else {
      const authorize = () => {
        assertOwnerWaitGrant();
        assertCurrent();
      };
      entries = await sessionReads.withCurrentReadGrant(authorize, () =>
        ownerWaitQueue(svc, sessionId, session.workspace_id, delivery),
      );
      const workspaceId = await sessionReads.withCurrentReadGrant(authorize, () =>
        queueScope(svc, sessionId, hash),
      );
      if (workspaceId !== session.workspace_id)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    }
    lanOwnerWait = entries.find((item) => item.ownerWaitDeviceId === latest.id);
    assertOwnerWaitGrant();
  }
  const controlsEnabled = svc.controlsEnabled(sessionId, latest);
  const requireStandalone =
    stillAllowed && requiresStandaloneDelete(svc, hash, latest) && (!codex || controlsEnabled);
  const checkDelete =
    requireStandalone &&
    snapshotField(snapshotField(snapshotField(result, "features"), "delete"), "available") === true;
  let deleteRestricted = false;
  if (checkDelete) {
    if (codex) {
      if (!delivery) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionUnavailable);
      deleteRestricted = !delivery.standaloneDeleteAllowed(sessionId, session.workspace_id);
    } else {
      deleteRestricted = sessionDeleteRequiresManage(
        await svc.scopeCatalog().catch(() => undefined),
        sessionId,
        session.workspace_id,
      );
    }
  }
  const access = {
    lan: svc.options.mode === "lan",
    controlsEnabled,
    supportsQueuedUploads: svc.supportsQueuedUploads,
    fullAccess: svc.isFullAccess(latest),
    deleteRestricted,
  };
  const projected =
    session.agent === "codex"
      ? projectCodexCapabilities(result, latest, access, stillAllowed, lanOwnerWait)
      : projectClaudeCapabilities(result, latest, access, verified);
  const planModes = sessionProviderDeclaration(session.agent)?.planProgress?.executionModes;
  const mode = snapshotField(result, "executionMode");
  const planProgress = stillAllowed && typeof mode === "string" && planModes?.includes(mode);
  const live =
    session.agent !== "antigravity" || !svc.options.disabledSessionProviders?.antigravity;
  const response = {
    ...projected,
    ...(planProgress && { planProgress: { live } }),
  };
  const authorize = () => {
    assertCurrent();
    assertOwnerWaitCurrent?.();
  };
  authorize();
  if (codex) delivery?.assertProtected();
  delivery?.stage(res, authorize, refresh, session.workspace_id, requireStandalone);
  return deliverSessionJson(svc, res, 200, response, {
    capabilitiesOutsideScope: !stillAllowed,
    protected: codex && !!svc.options.readDelivery,
  });
}

export async function projectLive(
  svc: WebAccessService,
  sessionId: string | undefined,
  snapshot: unknown,
  device?: WebDevice,
  provenWorkspace?: string,
) {
  if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot))
    snapshot = projectPermissionField(
      projectUsageFields(svc, projectMessageTextLimit(snapshot as Record<string, unknown>), device),
    );
  if (
    sessionId &&
    svc.options.receiptRequest &&
    snapshot &&
    typeof snapshot === "object" &&
    "executionMode" in snapshot &&
    (snapshot.executionMode === "claude-managed" || snapshot.executionMode === "claude-follower")
  ) {
    await settleClaudeAttachments(svc.attachmentStore, svc.options.receiptRequest, sessionId);
  }
  const mode = snapshotField(snapshot, "executionMode");
  const scopedMode = isCodexMode(mode) || WORKSPACE_SCOPED_MODES.includes(String(mode));
  const workspaceMatches = snapshotField(snapshot, "workspaceId") === provenWorkspace;
  const enabled =
    provenWorkspace === undefined
      ? await svc.controlsEnabledForSnapshot(sessionId, snapshot, device)
      : (!scopedMode || (workspaceMatches && (svc.options.mode !== "lan" || isCodexMode(mode)))) &&
        svc.controlsEnabledForProvider(sessionId, snapshot, device);
  // Terminal approval cards also use the host's risk assessment on the local desktop.
  const pendingInteractions =
    device &&
    (device.id !== "desktop-local" ||
      snapshotField(snapshot, "executionMode") === "claude-follower") &&
    (hasPendingRows(snapshot, "approvals") || hasPendingRows(snapshot, "questions"))
      ? await pendingInteractionDescriptions(svc, sessionId, snapshot, device, enabled)
      : undefined;
  if (device && snapshot && typeof snapshot === "object") {
    const state = snapshot as {
      approvals?: {
        requiresExtendedApproval?: boolean;
        supported?: boolean;
        decisionOptions?: { scope: string }[];
      }[];
      questions?: { supported?: boolean }[];
      [key: string]: unknown;
    };
    const handover = state.terminalHandover;
    snapshot = {
      ...state,
      ...(handover && device.id !== "desktop-local"
        ? {
            terminalHandover:
              enabled &&
              device.send &&
              device.advancedControl &&
              snapshotField(handover, "remoteAvailable") === true
                ? { available: false, remoteAvailable: true }
                : null,
          }
        : {}),
      ...(svc.options.mode === "lan" && isCodexMode(state.executionMode) && !device.send
        ? { sendEnabled: false, stopEnabled: false }
        : {}),
      approvals: state.approvals?.map((approval) => ({
        ...approval,
        supported:
          approval.supported === true &&
          device.approve === true &&
          (!approval.requiresExtendedApproval || device.extendedApproval === true),
        decisionOptions: device.extendedApproval === true ? approval.decisionOptions : undefined,
      })),
      ...(state.questions && !device.send
        ? {
            questions: state.questions.map((question) => ({ ...question, supported: false })),
          }
        : {}),
      ...(pendingInteractions?.length ? { pendingInteractions } : {}),
    };
  }
  if (snapshot && typeof snapshot === "object") {
    if (!enabled) {
      const state = snapshot as Record<string, unknown>;
      return {
        ...state,
        sendEnabled: false,
        stopEnabled: false,
        questions: Array.isArray(state.questions)
          ? state.questions.map((question) => ({ ...question, supported: false }))
          : [],
        approvals: Array.isArray(state.approvals)
          ? state.approvals.map((approval) => ({
              ...approval,
              supported: false,
              ...(state.executionMode === "claude-follower" ? {} : { availableDecisions: [] }),
            }))
          : [],
      };
    }
  }
  return snapshot;
}
