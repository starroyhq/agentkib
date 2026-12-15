import {
  REMOTE_ERROR_CODES as codes,
  REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT as contract,
} from "@agentkib/runtime-protocol";
import { z } from "zod";

const key = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9-]*$/);
const sessionId = z.string().min(1).max(256);
const revision = z.number().int().nonnegative();
const tier = z.number().int().min(2).max(8);
const short = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\0]+$/);
const position = z.strictObject({
  positionId: key,
  roleId: key,
  suggestion: z.strictObject({
    agent: key,
    model: short(128).optional(),
    effort: short(32).optional(),
  }),
  openingMessage: short(300).optional(),
});
const binding = z.strictObject({ positionId: key, sessionId });
const judgment = z.strictObject({ id: key, label: short(80) });
const role = z.strictObject({
  roleId: key,
  label: short(48).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
  description: short(280),
  judgments: z.array(judgment).max(8),
});
const stage = z.strictObject({
  roles: z.array(key).max(8),
  userApproval: z.literal(true).optional(),
});
const rule = z.strictObject({
  ruleId: key,
  label: short(80),
  stages: z.array(stage).min(1).max(10),
});
const different = (ids: string[]) => new Set(ids).size === ids.length;

const templateDefinition = z
  .strictObject({
    templateId: key,
    label: short(80),
    leadSuggestion: position.shape.suggestion.optional(),
    roles: z.array(role).min(1).max(12),
    positions: z.array(position).min(2).max(8),
    tiers: z
      .array(z.strictObject({ workers: tier, positions: z.array(key).min(2).max(8) }))
      .min(1)
      .max(7),
    rules: z.array(rule).max(16),
  })
  .refine((template) => {
    const { roles, positions, tiers, rules } = template;
    const roleIds = new Set(roles.map(({ roleId }) => roleId));
    const positionIds = new Set(positions.map(({ positionId }) => positionId));
    return (
      roleIds.size === roles.length &&
      positionIds.size === positions.length &&
      roles.every(({ judgments }) => different(judgments.map(({ id }) => id))) &&
      different(rules.map(({ ruleId }) => ruleId)) &&
      positions.every(({ roleId }) => roleIds.has(roleId)) &&
      tiers.at(-1)?.positions.length === positions.length &&
      tiers.every(
        ({ workers, positions }, index) =>
          workers === index + 2 &&
          positions.length === workers &&
          different(positions) &&
          positions.every((id) => positionIds.has(id)) &&
          (tiers[index - 1]?.positions.every((id, seat) => positions[seat] === id) ?? true),
      ) &&
      rules.every(({ stages }) =>
        stages.every(({ roles, userApproval }) =>
          userApproval
            ? roles.length === 0
            : roles.length > 0 && different(roles) && roles.every((roleId) => roleIds.has(roleId)),
        ),
      )
    );
  });

function fitsTemplateBudget(value: unknown): boolean {
  try {
    const serialized = JSON.stringify(value);
    return (
      serialized !== undefined &&
      Buffer.byteLength(serialized, "utf8") <= contract.limits.maxTemplateBytes
    );
  } catch {
    return false;
  }
}

// Apply the wire byte limit to the incoming definition before labels are normalized.
export const teamTemplateSchema = z.unknown().refine(fitsTemplateBudget).pipe(templateDefinition);

const expected = { expectedRevision: revision, expectedTeamRevision: revision };
export const teamSaveSchema = z
  .strictObject({
    templateId: key.nullable(),
    tier: tier.optional(),
    template: teamTemplateSchema.optional(),
    confirmedRemovals: z.array(binding).max(8).optional(),
    ...expected,
  })
  .refine(({ templateId, template, tier, confirmedRemovals = [] }) => {
    if (templateId === null) {
      return tier === undefined && template === undefined && confirmedRemovals.length === 0;
    }
    return (
      tier !== undefined &&
      (!template ||
        (templateId === template.templateId &&
          template.tiers.some(({ workers }) => workers === tier))) &&
      different(confirmedRemovals.map(({ positionId }) => positionId)) &&
      different(confirmedRemovals.map(({ sessionId }) => sessionId))
    );
  });

export const teamCoverSchema = z.strictObject({
  positionId: key,
  workerSessionId: sessionId,
  enabled: z.boolean(),
  ...expected,
});
export const teamPositionSchema = z.strictObject({
  positionId: key,
  replaceSessionId: sessionId.optional(),
  ...expected,
});

export function readTeamInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(codes.invalidLeadRequest);
  return parsed.data;
}

export function isTeamTemplateOperation(operation: unknown) {
  return (
    operation === contract.readOperation ||
    operation === contract.saveOperation ||
    operation === contract.coverOperation
  );
}
