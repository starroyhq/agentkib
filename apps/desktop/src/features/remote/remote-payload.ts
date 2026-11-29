import { z } from "zod";
import {
  isPeerCatalogVersion,
  PEER_CATALOG_AGENTS,
  PEER_HISTORY_EVENT_KINDS,
  REMOTE_CONVERSATION_EVENTS,
  REMOTE_FEATURE_VERSIONS,
} from "@agentkib/runtime-protocol";
import type { RemoteCatalog, RemoteCatalogResponse } from "@/core/remote-types";
import type { ConversationEventPage } from "@/core/types";

const id = z.string().min(1).max(4096);
const optionalText = z
  .string()
  .nullish()
  .transform((value) => value ?? undefined);
// Rust emits RFC 3339 timestamps. Reject malformed dates at the remote boundary
// before any view passes them to Intl.DateTimeFormat.
const optionalTimestamp = z.iso
  .datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)))
  .nullish()
  .transform((value) => value ?? undefined);
const count = z.number().int().nonnegative();
const relationshipId = id.nullish().transform((value) => value ?? undefined);
const origin = z
  .string()
  .nullish()
  .transform((value) =>
    value === "interactive" || value === "auxiliary" || value === "execution" ? value : "unknown",
  );
// Checkout facts only group and label rows; an invalid value drops the fact, not the record.
const checkoutText = z.string().min(1).max(4096);
const checkoutStatus = z.enum(["present", "deleted", "unknown"]);
const checkout = z
  .object({
    repository_group_id: checkoutText,
    kind: z.enum(["primary", "worktree"]),
    primary_path: checkoutText.nullable(),
    name: checkoutText.nullable(),
    branch: checkoutText.nullable(),
    status: checkoutStatus,
  })
  .optional()
  .catch(undefined);
const worktree = z
  .object({
    repository_group_id: checkoutText.nullable(),
    name: checkoutText,
    path: checkoutText,
    branch: checkoutText.nullable(),
    status: checkoutStatus,
  })
  .nullish()
  .catch(undefined)
  .transform((value) => value ?? undefined);
/** A Project Agent or its Worker; anything malformed is dropped, never the session. */
const orchestration = z
  .discriminatedUnion("role", [
    z.object({
      role: z.literal("lead"),
      workers: z.number().int().nonnegative().max(1000),
      paused: z.boolean(),
      reason: z.string().max(128).nullish().catch(undefined),
      reports: z.number().int().nonnegative().max(1000).optional().catch(undefined),
    }),
    z.object({ role: z.literal("worker"), leadId: id, name: z.string().min(1).max(256) }),
  ])
  .optional()
  .catch(undefined);
const turnMeta = z
  .object({
    outcome: z.enum(["completed", "aborted", "failed"]).optional().catch(undefined),
    duration_ms: z.number().int().nonnegative().optional().catch(undefined),
  })
  .optional()
  .catch(undefined);
const readState = z.object({
  source: z.enum(["codex-native", "agentkib"]),
  status: z.enum(["read", "unread", "unknown"]),
  freshness: z.enum(["current", "stale"]),
  version: id.nullable(),
  manualVersion: id.optional(),
  canAcknowledge: z.boolean().optional(),
  firstUnread: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("threadStart") }),
      z.object({ type: z.literal("result"), resultId: id, turnId: id.nullable() }),
    ])
    .nullable(),
  latestResult: z
    .object({
      id,
      turnId: id.nullable(),
      itemId: id.nullable(),
      outcome: z.enum(["completed", "failed", "cancelled", "ended"]),
      completedAt: z.iso.datetime({ offset: true }).nullable(),
    })
    .nullable(),
});
export function parseRemoteReadState(input: unknown) {
  const result = z.object({ readState }).safeParse(input);
  if (!result.success) throw new Error("REMOTE_INVALID_RESPONSE");
  return result.data;
}
const workspaceRow = z.object({
  id,
  name: z.string(),
  path: z.string(),
  status: z.enum(["healthy", "attention"]).default("healthy"),
  asset_count: count.default(0),
  warning_count: count.default(0),
  last_active_at: optionalTimestamp,
  last_scanned_at: optionalTimestamp,
  checkout,
});
const sessionRow = z.object({
  id,
  workspace_id: id,
  agent: z.enum(PEER_CATALOG_AGENTS),
  title: optionalText,
  created_at: optionalTimestamp,
  updated_at: optionalTimestamp,
  git_branch: optionalText,
  message_count: count.nullish(),
  archived: z.boolean(),
  sidechain: z.boolean(),
  origin,
  spawned_by_session_id: relationshipId,
  forked_from_session_id: relationshipId,
  availability: z.enum(["readable", "metadata-only"]),
  readState: readState.optional(),
  worktree,
  orchestration,
});
const catalogVersion = z.custom<string>(isPeerCatalogVersion);
const catalog = z.object({
  catalogVersion: catalogVersion.optional().catch(undefined),
  readStateMarkVersion: z
    .literal(REMOTE_FEATURE_VERSIONS.readStateMarkVersion)
    .optional()
    .catch(undefined),
  workspaces: z.array(z.unknown()).max(20_000),
  sessions: z.array(z.unknown()).max(20_000),
});
const notModifiedCatalog = z.strictObject({
  notModified: z.literal(true),
  catalogVersion,
});
const label = z.string().min(1).max(1025);
const questionDetail = z.string().max(8193);
const maxQuestionOptions = 20;
const questionnaire = z
  .object({
    status: z.enum(["pending", "answered", "closed"]),
    questions: z
      .array(
        z.object({
          id: id.max(256),
          question: z.string().min(1).max(4097),
          header: questionDetail.optional(),
          multiSelect: z.boolean(),
          options: z
            .array(
              z.object({
                label,
                description: questionDetail.optional(),
                preview: questionDetail.optional(),
              }),
            )
            .max(maxQuestionOptions),
          answer: z
            .object({
              selected: z.array(label).max(maxQuestionOptions),
              custom: questionDetail.optional(),
              preview: questionDetail.optional(),
              notes: questionDetail.optional(),
            })
            .optional(),
        }),
      )
      .min(1)
      .max(8),
    imageQuestionId: id.max(256).optional(),
  })
  .optional()
  .catch(undefined);
const eventRow = z.object({
  id,
  kind: z.enum(PEER_HISTORY_EVENT_KINDS),
  timestamp: optionalTimestamp,
  compaction_trigger: z
    .enum(REMOTE_CONVERSATION_EVENTS.compactionBoundary.triggers)
    .optional()
    .catch(undefined),
  content: optionalText,
  turn_id: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .nullish()
    .transform((value) => value ?? undefined),
  message_phase: z
    .unknown()
    .optional()
    .transform((value) => (value === "commentary" || value === "final_answer" ? value : undefined)),
  turn_meta: turnMeta,
  cli_output: z.literal(true).optional().catch(undefined),
  tool_name: optionalText,
  tool_status: optionalText,
  duration_ms: z.number().nonnegative().nullish(),
  attachment_count: count,
  truncated: z.boolean(),
  questionnaire,
});
const eventPage = z.object({
  events: z.array(z.unknown()).max(100),
  next_cursor: optionalText,
  warnings: z.array(z.string()).max(1000),
});

function parseRows<Row>(schema: z.ZodType<Row>, input: readonly unknown[]): Row[] {
  const rows: Row[] = [];
  for (const item of input) {
    const result = schema.safeParse(item);
    if (result.success) rows.push(result.data);
  }
  return rows;
}

function hasDuplicateIds(rows: Array<{ id: string }>): boolean {
  return new Set(rows.map((item) => item.id)).size !== rows.length;
}

// A paired host is authorized, not a trusted producer of renderer object shapes.
// Strip extra fields (including forged local provenance); never expose raw payload errors.
export function parseRemoteCatalog(input: unknown): RemoteCatalog {
  const result = catalog.safeParse(input);
  if (!result.success) throw new Error("REMOTE_INVALID_RESPONSE");
  const workspaces = parseRows(workspaceRow, result.data.workspaces);
  const workspaceIds = new Set(workspaces.map((item) => item.id));
  // Ambiguous workspace IDs cannot safely provide a parent for the session rows.
  if (workspaceIds.size !== workspaces.length) throw new Error("REMOTE_INVALID_RESPONSE");
  const sessions = parseRows(sessionRow, result.data.sessions).filter((item) =>
    workspaceIds.has(item.workspace_id),
  );
  if (hasDuplicateIds(sessions)) throw new Error("REMOTE_INVALID_RESPONSE");
  return {
    ...result.data,
    workspaces: workspaces.map((item) => ({ ...item, sources: [] })),
    sessions: sessions.map((item) => ({
      ...item,
      spawned_by_session_id:
        item.spawned_by_session_id === item.id ? undefined : item.spawned_by_session_id,
      forked_from_session_id:
        item.forked_from_session_id === item.id ? undefined : item.forked_from_session_id,
    })),
  };
}

export function parseRemoteCatalogResponse(input: unknown): RemoteCatalogResponse {
  if (input && typeof input === "object" && Object.hasOwn(input, "notModified")) {
    const result = notModifiedCatalog.safeParse(input);
    if (!result.success) throw new Error("REMOTE_INVALID_RESPONSE");
    return result.data;
  }
  return parseRemoteCatalog(input);
}

export function parseRemoteEvents(input: unknown): ConversationEventPage {
  const result = eventPage.safeParse(input);
  if (!result.success) throw new Error("REMOTE_INVALID_RESPONSE");
  const events = parseRows(eventRow, result.data.events);
  if (hasDuplicateIds(events)) throw new Error("REMOTE_INVALID_RESPONSE");
  return { ...result.data, events };
}
