import { z } from "zod";
import {
  isPeerCatalogVersion,
  PEER_CATALOG_AGENTS,
  PEER_HISTORY_EVENT_KINDS,
  REMOTE_CONVERSATION_EVENTS,
  REMOTE_FEATURE_VERSIONS,
  SESSION_HISTORY_LIMITS,
  SESSION_MESSAGE_LIMITS,
} from "@agentkib/runtime-protocol";
import type { RemoteCatalog, RemoteCatalogResponse } from "@/core/remote-types";
import type { ConversationEventPage } from "@/core/types";

const textEncoder = new TextEncoder();
const labelBytes = 512;
const warningBytes = 4096;
const maxWarnings = 16;
const controlCharacter = /[\p{Cc}\p{Bidi_Control}]/u;
const displayControls = /[\p{Cc}\p{Bidi_Control}]/gu;
const bidiEmbeddingAndIsolation = /[\u202a-\u202e\u2066-\u2069]/gu;

function cleanDisplayText(value: string, multiline = false): string {
  if (!multiline) return value.replace(displayControls, "");
  return value.replace(displayControls, (character) =>
    character === "\n" || character === "\r" || character === "\t" ? character : "",
  );
}

function clipUtf8(text: string, maxBytes: number): string {
  if (text.length * 3 <= maxBytes) return text;
  // Limit the input as well as the output. TextEncoder never writes a partial code point.
  const { read } = textEncoder.encodeInto(text.slice(0, maxBytes + 1), new Uint8Array(maxBytes));
  return text.slice(0, read);
}

function displayText(maxBytes: number) {
  return z.string().transform((value) => {
    const clean = cleanDisplayText(value);
    const prefix = clipUtf8(clean, maxBytes);
    return prefix.length === clean.length ? clean : clipUtf8(prefix, maxBytes - 3) + "…";
  });
}

const opaqueText = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .refine((value) => !controlCharacter.test(value));
const id = opaqueText(256);
const versionToken = opaqueText(4096);
const pathText = opaqueText(4096);
const displayLabel = displayText(labelBytes);
const optionalLabel = displayLabel.nullish().transform((value) => value ?? undefined);
const checkoutLabel = z.string().min(1).pipe(displayLabel);
// Rust emits RFC 3339 timestamps. Reject malformed dates at the remote boundary
// before any view passes them to Intl.DateTimeFormat.
const timestamp = z
  .string()
  .max(64)
  .pipe(z.iso.datetime({ offset: true }))
  .refine((value) => Number.isFinite(Date.parse(value)));
const optionalTimestamp = timestamp.nullish().transform((value) => value ?? undefined);
const count = z.number().int().nonnegative();
const relationshipId = id.nullish().transform((value) => value ?? undefined);
const origin = z
  .string()
  .max(64)
  .nullish()
  .transform((value) =>
    value === "interactive" || value === "auxiliary" || value === "execution" ? value : "unknown",
  );
// Checkout facts only group and label rows; an invalid value drops the fact, not the record.
const checkoutStatus = z.enum(["present", "deleted", "unknown"]);
const checkout = z
  .object({
    repository_group_id: id,
    kind: z.enum(["primary", "worktree"]),
    primary_path: pathText.nullable(),
    name: checkoutLabel.nullable(),
    branch: checkoutLabel.nullable(),
    status: checkoutStatus,
  })
  .optional()
  .catch(undefined);
const worktree = z
  .object({
    repository_group_id: id.nullable(),
    name: checkoutLabel,
    path: pathText,
    branch: checkoutLabel.nullable(),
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
      reason: z
        .string()
        .max(128)
        .transform((value) => cleanDisplayText(value))
        .nullish()
        .catch(undefined),
      reports: z.number().int().nonnegative().max(1000).optional().catch(undefined),
    }),
    z.object({
      role: z.literal("worker"),
      leadId: id,
      name: z
        .string()
        .min(1)
        .max(256)
        .transform((value) => cleanDisplayText(value)),
    }),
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
  version: versionToken.nullable(),
  manualVersion: versionToken.optional(),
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
      completedAt: timestamp.nullable(),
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
  name: displayLabel,
  path: pathText,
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
  title: optionalLabel,
  created_at: optionalTimestamp,
  updated_at: optionalTimestamp,
  git_branch: optionalLabel,
  message_count: count.nullish(),
  archived: z.boolean(),
  sidechain: z.boolean(),
  origin,
  spawned_by_session_id: relationshipId,
  forked_from_session_id: relationshipId,
  availability: z.enum(["readable", "metadata-only"]),
  indexedSessionId: id.optional().catch(undefined),
  indexedSessionIds: z.array(id).max(20_000).optional().catch(undefined),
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
// The selected answers use option labels as lookup keys.
const label = opaqueText(1025);
const questionDetail = z
  .string()
  .max(8193)
  .transform((value) => cleanDisplayText(value, true));
const maxQuestionOptions = 20;
const questionnaire = z
  .object({
    status: z.enum(["pending", "answered", "closed"]),
    questions: z
      .array(
        z.object({
          id,
          question: z
            .string()
            .min(1)
            .max(4097)
            .transform((value) => cleanDisplayText(value, true)),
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
    imageQuestionId: id.optional(),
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
  content: z
    .string()
    .nullish()
    .transform((value) => value ?? undefined),
  turn_id: z
    .string()
    .refine((value) => !controlCharacter.test(value))
    .transform((value) => value.trim())
    .pipe(id)
    .nullish()
    .transform((value) => value ?? undefined),
  message_phase: z
    .unknown()
    .optional()
    .transform((value) => (value === "commentary" || value === "final_answer" ? value : undefined)),
  turn_meta: turnMeta,
  cli_output: z.literal(true).optional().catch(undefined),
  claude_update_summary: z.literal(true).optional().catch(undefined),
  tool_name: optionalLabel,
  tool_status: optionalLabel,
  duration_ms: z.number().nonnegative().nullish(),
  attachment_count: count,
  truncated: z.boolean(),
  questionnaire,
});
const eventPage = z.object({
  events: z.array(z.unknown()).max(100),
  next_cursor: opaqueText(1024)
    .nullish()
    .transform((value) => value ?? undefined),
  warnings: z.preprocess(
    (input) => (Array.isArray(input) ? input.slice(0, maxWarnings) : input),
    z.array(displayText(warningBytes)).transform((warnings) => Array.from(new Set(warnings))),
  ),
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
  // Count the retained subset of the fields sharing hosts charge when building pages.
  // Labels, warnings and IDs have independent bounds.
  let bytes = 0;
  for (const event of events) {
    if (event.content !== undefined) {
      const prefix = clipUtf8(event.content, SESSION_MESSAGE_LIMITS.bytes);
      event.truncated ||= prefix.length < event.content.length;
      event.content = prefix.replace(bidiEmbeddingAndIsolation, "");
      bytes += textEncoder.encode(event.content).byteLength;
    }
    for (const value of [event.questionnaire, event.turn_meta])
      if (value !== undefined) bytes += textEncoder.encode(JSON.stringify(value)).byteLength;
    if (bytes > SESSION_HISTORY_LIMITS.pageBytes) throw new Error("REMOTE_INVALID_RESPONSE");
  }
  return { ...result.data, events };
}
