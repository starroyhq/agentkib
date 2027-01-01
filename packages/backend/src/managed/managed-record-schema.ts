import { z } from "zod";

export const managedRecordSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  workspace: z.string(),
  cwd: z.string().optional(),
  home: z.string(),
  native_id: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  service_tier: z.string().nullable().optional(),
  policy_id: z.string().optional(),
  policy_override: z.boolean().optional(),
  default_model: z.string().nullable().optional(),
  default_effort: z.string().nullable().optional(),
  default_service_tier: z.string().nullable().optional(),
  native_settings: z.unknown().optional(),
  mode: z.string().nullable().optional(),
  source_session_id: z.string().nullable().optional(),
  title: z.string(),
  created_at: z.string(),
  released: z.boolean(),
  adopted: z.boolean(),
  archived: z.boolean().default(false),
  token_usage: z.unknown().optional(),
  goal: z.unknown().optional(),
  snapshot: z
    .object({ revision: z.number().int().nonnegative().optional() })
    .passthrough()
    .optional(),
});

export type ManagedCatalogRecord = z.infer<typeof managedRecordSchema>;
