import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../managed-ledger";
import { beginRoleReadObservation } from "../orchestration/role-read-observation";
import type { ReadDeliveryHistory } from "./read-delivery-history";
import { readDeliveryDeleteAvailable, type DeleteProtectionDecision } from "./read-delivery-ipc";
import {
  captureReadDeliveryDeleteProtection,
  needsReadDeliveryDeleteProtection,
  readDeliveryObservation,
} from "./read-delivery-observation";

type DeleteTarget = {
  id: string;
  workspaceId: string;
  dependency?: string;
};
type InspectIdentity = (
  db: DatabaseSync | null,
  ids: Set<string>,
  captureAliasHistory: (proof: ReadDeliveryHistory) => void,
) => boolean;
type TargetObservation = {
  target?: DeleteTarget;
  inspect?: InspectIdentity;
  conflict?: true;
};
const targets = new AsyncLocalStorage<TargetObservation>();

export function observeCapabilityDeleteTarget(
  target: DeleteTarget,
  inspect: InspectIdentity,
): void {
  const read = targets.getStore();
  if (!read) return;
  if (read.target && JSON.stringify(read.target) !== JSON.stringify(target)) read.conflict = true;
  else {
    read.target = target;
    read.inspect = inspect;
  }
}

type Owner = {
  dataDir: string;
  managedQuery(value: unknown): Promise<unknown>;
};

export async function queryWithDeleteProtection(
  owner: Owner,
  request: Record<string, unknown>,
  orchestration: () => object | undefined,
) {
  if (request.operation !== "capabilities" || !needsReadDeliveryDeleteProtection())
    return owner.managedQuery(request);
  const service = orchestration();
  const roles = beginRoleReadObservation(owner.dataDir);
  const read: TargetObservation = {};
  let transferred = false;
  try {
    const result = await targets.run(read, () => owner.managedQuery(request));
    const scope = readDeliveryObservation.getStore()?.scope;
    if (!readDeliveryDeleteAvailable(result) || !scope || !read.target || !read.inspect)
      return result;
    const { target, inspect } = read;
    if (read.conflict || scope.sessionId !== target.id || scope.workspaceId !== target.workspaceId)
      throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");

    const ids = new Set([target.id]);
    let decision: DeleteProtectionDecision = "unverified";
    let aliasHistory: ReadDeliveryHistory | undefined;
    const recordAliasHistory = (proof: ReadDeliveryHistory) => {
      aliasHistory = proof;
    };
    if (service && orchestration() === service) {
      try {
        decision =
          withManagedLedgerReader(
            owner.dataDir,
            (db) => {
              db.exec("BEGIN");
              try {
                let complete = false;
                try {
                  complete = inspect(db, ids, recordAliasHistory);
                } catch {
                  // Affirmative role evidence still protects the known identities.
                }
                if (hasAssignedIdentity(db, ids)) return "protected";
                return complete ? "independent" : "unverified";
              } finally {
                db.exec("ROLLBACK");
              }
            },
            "no-wait",
          ) ?? (inspect(null, ids, recordAliasHistory) ? "independent" : "unverified");
      } catch {
        // A partial role or alias read cannot establish that deletion is independent.
      }
    }
    roles.dependOn(target.dependency ? [...ids, target.dependency] : [...ids]);
    captureReadDeliveryDeleteProtection({
      decision,
      current: () => roles.current() && orchestration() === service,
      close: roles.close,
      ...(decision === "independent" && aliasHistory && { aliasHistory }),
    });
    transferred = true;
    return result;
  } finally {
    if (!transferred) roles.close();
  }
}

function hasTable(db: DatabaseSync, name: string) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

function hasAssignedIdentity(db: DatabaseSync, ids: Set<string>): boolean {
  if (!hasTable(db, "orchestration_leads")) return false;
  const matches = db
    .prepare(
      `WITH wanted AS (SELECT value FROM json_each(?)), relevant AS (
          SELECT session_id, record FROM orchestration_leads
          WHERE session_id IN (SELECT value FROM wanted)
          UNION ALL
          SELECT lead.session_id, lead.record
          FROM orchestration_leads AS lead, json_each(lead.record, '$.lanes') AS lane
          WHERE CASE WHEN lane.type = 'object' THEN lane.value ->> '$.sessionId' END
                IN (SELECT value FROM wanted)
        )
        SELECT 1 FROM relevant LIMIT 1`,
    )
    .get(JSON.stringify([...ids]));
  if (matches) return true;
  // Invalid structures could conceal target attribution. Hidden
  // members are evaluated by raw session ID, without provider/visibility filters.
  if (
    db
      .prepare(
        `SELECT 1 FROM orchestration_leads
        WHERE json_type(record, '$.lanes') IS NOT 'array'
           OR record ->> '$.sessionId' IS NOT session_id
           OR EXISTS (
             SELECT 1 FROM json_each(record, '$.lanes') AS lane
             WHERE CASE WHEN lane.type = 'object' THEN
               json_type(lane.value, '$.sessionId') IS NOT 'text'
                 OR lane.value ->> '$.sessionId' = ''
             ELSE 1 END
           ) LIMIT 1`,
      )
      .get()
  )
    throw new Error("invalid-lead-record");
  return false;
}
