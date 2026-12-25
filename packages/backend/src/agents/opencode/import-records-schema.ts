import { createHash } from "node:crypto";
import { posix as path } from "node:path";
import { TextDecoder, isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { sessionDocument } from "../../session-model";
import { prepareNativeImportPayload } from "../../session-native-import-projection";
import { OPEN_CODE_BINDING_RULES } from "./artifacts";
import { openCodePathKey, type OpenCodePathIdentity } from "./physical";

export const OPEN_CODE_IMPORT_FILES = {
  plan: "plan.v2.json",
  created: "created.v2.json",
  receipt: "receipt.v2.json",
} as const;

export const OPEN_CODE_IMPORT_PLAN_MAX_BYTES = 256 * 1024 * 1024;
export const OPEN_CODE_IMPORT_METADATA_MAX_BYTES = 64 * 1024;

const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const scopeId = z
  .string()
  .min(1)
  .max(512)
  .refine((value) =>
    Array.from(value).every((character) => character >= " " && character !== "\x7f"),
  );
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const absolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !/[\0\r\n]/.test(value) &&
      path.isAbsolute(value) &&
      path.normalize(value) === value &&
      (value === "/" || !value.endsWith("/")),
  );
const targetId = z.string().regex(/^ses_[0-9a-f]{32}$/);
const decimal = z.string().regex(/^(?:0|[1-9][0-9]{0,29})$/);
const fileIdentity = z
  .strictObject({
    path: absolutePath,
    kind: z.enum(["file", "directory"]),
    device: decimal,
    inode: decimal.refine((value) => value !== "0"),
    mode: z.number().int().min(0).max(0xffff),
    birthtimeNs: decimal.nullable(),
  })
  .refine(({ kind, mode }) => (mode & 0o170000) === (kind === "file" ? 0o100000 : 0o040000));
const generation = z.strictObject({
  registered_id: scopeId,
  scope_epoch: z.string().regex(/^[0-9a-f]{32}$/),
  scope_digest: digest,
});
const model = z.strictObject({
  provider_id: scopeId.refine((value) => !value.includes("/")),
  model_id: scopeId.refine((value) => !value.includes("/")),
});
const binding = z.strictObject({
  rules: z.literal(OPEN_CODE_BINDING_RULES),
  fingerprint: digest,
  scope: digest,
  evidence: z.strictObject({
    artifact: digest,
    selector: digest,
    physical: digest,
    configuration: digest,
  }),
  database: z.strictObject({
    path: absolutePath,
    parent: fileIdentity,
    file: fileIdentity.nullable(),
  }),
});
const planSchema = z.strictObject({
  schema_version: z.literal(2),
  operation_id: uuid,
  workspace_id: scopeId,
  workspace: absolutePath,
  source_session_id: scopeId,
  source_fingerprint: digest,
  preview_id: uuid,
  target_agent: z.literal("opencode"),
  target_session_id: targetId,
  model,
  generation,
  binding,
  document: sessionDocument,
  expected: sessionDocument,
  payload: z.string().min(1),
  include_pre_compaction_history: z.literal(true).optional(),
});
const commonProof = {
  schema_version: z.literal(2),
  operation_id: uuid,
  plan_hash: digest,
  binding_fingerprint: digest,
  generation,
};
const createdSchema = z.strictObject({
  ...commonProof,
  parent: fileIdentity,
  name: z
    .string()
    .min(1)
    .max(255)
    .refine(
      (value) =>
        value === path.basename(value) &&
        !/[\0\r\n]/.test(value) &&
        value !== "." &&
        value !== "..",
    ),
  file: fileIdentity,
});
const receiptSchema = z
  .strictObject({
    ...commonProof,
    target_session_id: targetId,
    physical_fingerprint: digest,
    creation_hash: digest.nullable(),
    verified: z.literal(true),
    launched: z.boolean(),
    terminal: z.literal("Terminal.app").nullable(),
  })
  .refine(({ launched, terminal }) => launched === (terminal !== null));

export type OpenCodeImportPlanV2 = z.infer<typeof planSchema>;
export type OpenCodeImportCreatedV2 = z.infer<typeof createdSchema>;
export type OpenCodeImportReceiptV2 = z.infer<typeof receiptSchema>;
export interface OpenCodeImportReference {
  archiveWorkspaceId: string;
  operationId: string;
  expectedPlanHash?: string;
}
export interface DecodedOpenCodeImportPlan {
  plan: OpenCodeImportPlanV2;
  planHash: string;
}

export class OpenCodeImportRecordError extends Error {
  constructor(
    readonly reason: "invalid-reference" | "invalid-record" | "record-conflict" | "not-authorized",
  ) {
    super(reason);
    this.name = "OpenCodeImportRecordError";
  }
}

function invalidRecord(): never {
  throw new OpenCodeImportRecordError("invalid-record");
}

export function assertOpenCodeImportReference(reference: OpenCodeImportReference): void {
  if (
    !scopeId.safeParse(reference.archiveWorkspaceId).success ||
    !uuid.safeParse(reference.operationId).success ||
    (reference.expectedPlanHash !== undefined &&
      !digest.safeParse(reference.expectedPlanHash).success)
  ) {
    throw new OpenCodeImportRecordError("invalid-reference");
  }
}

function decode<T>(schema: z.ZodType<T>, bytes: Uint8Array, maxBytes: number): T {
  if (!bytes.byteLength || bytes.byteLength > maxBytes) invalidRecord();
  let value: unknown;
  try {
    const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    value = JSON.parse(source);
    // Canonical record bytes exclude duplicate keys and unparsed data.
    if (source !== `${JSON.stringify(value, null, 2)}\n`) invalidRecord();
  } catch {
    invalidRecord();
  }
  const parsed = schema.safeParse(value);
  // Even schemas shared with older plans must not strip newer unknown fields in a v2 record.
  if (!parsed.success || !isDeepStrictEqual(value, parsed.data)) invalidRecord();
  return parsed.data;
}

export function hashOpenCodeImportBytes(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function openCodeImportPhysicalFingerprint(
  parent: OpenCodePathIdentity,
  file: OpenCodePathIdentity | null,
): string {
  return hashOpenCodeImportBytes(
    JSON.stringify([openCodePathKey(parent), file && openCodePathKey(file)]),
  );
}

function bindingMatches({
  database,
  evidence,
  scope,
  fingerprint,
  rules,
}: OpenCodeImportPlanV2["binding"]): boolean {
  return (
    database.parent.kind === "directory" &&
    database.path !== "/" &&
    database.parent.path === path.dirname(database.path) &&
    (database.file === null ||
      (database.file.kind === "file" && database.file.path === database.path)) &&
    evidence.physical === openCodeImportPhysicalFingerprint(database.parent, database.file) &&
    fingerprint ===
      hashOpenCodeImportBytes(
        JSON.stringify([
          rules,
          scope,
          evidence.artifact,
          evidence.selector,
          evidence.physical,
          evidence.configuration,
        ]),
      )
  );
}

export function decodeOpenCodeImportPlan(
  bytes: Uint8Array,
  reference: OpenCodeImportReference,
): DecodedOpenCodeImportPlan {
  assertOpenCodeImportReference(reference);
  const plan = decode(planSchema, bytes, OPEN_CODE_IMPORT_PLAN_MAX_BYTES);
  const planHash = hashOpenCodeImportBytes(bytes);
  if (
    plan.operation_id !== reference.operationId ||
    plan.workspace_id !== reference.archiveWorkspaceId ||
    (reference.expectedPlanHash !== undefined && reference.expectedPlanHash !== planHash) ||
    plan.target_session_id !== `ses_${plan.operation_id.replaceAll("-", "")}` ||
    plan.document.source.workspace_id !== plan.workspace_id ||
    plan.source_fingerprint !== hashOpenCodeImportBytes(JSON.stringify(plan.document)) ||
    !bindingMatches(plan.binding)
  )
    invalidRecord();
  try {
    const prepared = prepareNativeImportPayload(
      plan.target_agent,
      plan.document,
      plan.target_session_id,
      plan.workspace,
      plan.model,
    );
    // The projected document can include undefined optional properties, which are omitted on disk.
    const expected = JSON.parse(JSON.stringify(prepared.expected));
    if (prepared.payload !== plan.payload || !isDeepStrictEqual(expected, plan.expected)) {
      invalidRecord();
    }
  } catch {
    invalidRecord();
  }
  return { plan, planHash };
}

function belongsToPlan(
  proof: OpenCodeImportCreatedV2 | OpenCodeImportReceiptV2,
  { plan, planHash }: DecodedOpenCodeImportPlan,
): boolean {
  return (
    proof.operation_id === plan.operation_id &&
    proof.plan_hash === planHash &&
    proof.binding_fingerprint === plan.binding.fingerprint &&
    isDeepStrictEqual(proof.generation, plan.generation)
  );
}

export function decodeOpenCodeImportCreated(
  bytes: Uint8Array,
  decoded: DecodedOpenCodeImportPlan,
): OpenCodeImportCreatedV2 {
  const created = decode(createdSchema, bytes, OPEN_CODE_IMPORT_METADATA_MAX_BYTES);
  const original = decoded.plan.binding.database;
  if (
    original.file !== null ||
    !belongsToPlan(created, decoded) ||
    created.name !== path.basename(original.path) ||
    !isDeepStrictEqual(created.parent, original.parent) ||
    created.file.kind !== "file" ||
    created.file.path !== original.path
  )
    invalidRecord();
  return created;
}

export function decodeOpenCodeImportReceipt(
  bytes: Uint8Array,
  decoded: DecodedOpenCodeImportPlan,
  creationBytes?: Uint8Array,
): OpenCodeImportReceiptV2 {
  const receipt = decode(receiptSchema, bytes, OPEN_CODE_IMPORT_METADATA_MAX_BYTES);
  const original = decoded.plan.binding.database;
  const created = creationBytes && decodeOpenCodeImportCreated(creationBytes, decoded);
  const file = created?.file ?? original.file;
  if (
    !file ||
    !belongsToPlan(receipt, decoded) ||
    receipt.target_session_id !== decoded.plan.target_session_id ||
    receipt.physical_fingerprint !== openCodeImportPhysicalFingerprint(original.parent, file) ||
    receipt.creation_hash !== (creationBytes ? hashOpenCodeImportBytes(creationBytes) : null)
  )
    invalidRecord();
  return receipt;
}
