import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isLiveSessionAgent, type LiveSessionAgent } from "@agentkib/runtime-protocol";
import { z } from "zod";
import { managedSlotIdSchema, sharedSlotIdSchema } from "./managed-slot-id";

const timeSchema = z.number().int().nonnegative();
const storageScopeSchema = z.enum(["provider-default", "session-slot", "shared-slot"]);
export type ManagedBindingStorageScope = z.infer<typeof storageScopeSchema>;
const absolutePath = z.string().refine((value) => path.isAbsolute(value) && !value.includes("\0"));
const identityFields = z.object({
  sessionId: z.string().min(1),
  provider: z.custom<LiveSessionAgent>(isLiveSessionAgent),
  nativeId: z.string().min(1),
  slotId: managedSlotIdSchema.nullable(),
  verifiedCwd: absolutePath,
  workspaceId: z.string().min(1),
  workspaceRoot: absolutePath.nullable(),
  hostId: z.string().min(1),
  storageScope: storageScopeSchema,
  ownershipMode: z.enum([
    "agentkib-managed",
    "imported-copy",
    "compat-default",
    "adopted-in-place",
  ]),
  originRequestId: z.uuid().nullable().optional(),
});
const validStorage = ({ storageScope, slotId, ownershipMode }: z.infer<typeof identityFields>) =>
  (storageScope === "provider-default") === (slotId === null) &&
  (ownershipMode !== "adopted-in-place" || storageScope === "provider-default") &&
  (storageScope !== "shared-slot" || sharedSlotIdSchema.safeParse(slotId).success);
export const validBindingOwnership = ({
  storageScope,
  ownershipMode,
}: Pick<ManagedBindingIdentity, "storageScope" | "ownershipMode">) =>
  storageScope !== "shared-slot" || ownershipMode === "agentkib-managed";
export const managedBindingIdentitySchema = identityFields.refine(validStorage);
export const managedBindingRowSchema = identityFields
  .extend({ createdAt: timeSchema, retiredAt: timeSchema.nullable() })
  .refine(
    (row) =>
      validStorage(row) &&
      validBindingOwnership(row) &&
      (row.retiredAt === null || row.retiredAt >= row.createdAt),
  );
export type ManagedBindingIdentity = z.infer<typeof managedBindingIdentitySchema>;
export type ManagedBinding = z.infer<typeof managedBindingRowSchema>;
export const managedBindingColumns = `session_id AS sessionId, provider, native_id AS nativeId, slot_id AS slotId,
  verified_cwd AS verifiedCwd, workspace_id AS workspaceId,
  workspace_root AS workspaceRoot, host_id AS hostId,
  storage_scope AS storageScope, ownership_mode AS ownershipMode,
  created_at AS createdAt, retired_at AS retiredAt`;

/** Includes unknown rows and every salt epoch, so allocation and registration fail closed. */
export function managedBindingSlotRows(database: DatabaseSync, slotId: string) {
  return database
    .prepare(`SELECT ${managedBindingColumns} FROM managed_bindings WHERE slot_id=?`)
    .iterate(slotId);
}
