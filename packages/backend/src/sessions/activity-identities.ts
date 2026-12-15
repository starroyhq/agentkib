import type { DatabaseSync } from "node:sqlite";
import type { ManagedBinding } from "./managed-binding-record";
import {
  hasManagedActivity,
  optionalActivityWrite,
  readActivitySalt,
  removeManagedActivity,
  saveManagedActivity,
  type ManagedActivityOwner,
  type ManagedActivityFact,
} from "./activity-storage";

export function antigravityActivityOwner(binding: ManagedBinding): ManagedActivityOwner {
  return {
    provider: "antigravity",
    sessionId: binding.sessionId,
    workspaceId: binding.workspaceId,
    generation: JSON.stringify([
      binding.createdAt,
      binding.hostId,
      binding.nativeId,
      binding.slotId,
      binding.storageScope,
      binding.ownershipMode,
      binding.verifiedCwd,
      binding.workspaceRoot,
    ]),
  };
}

export const bindingActivityOwners: Partial<
  Record<ManagedBinding["provider"], (binding: ManagedBinding) => ManagedActivityOwner>
> = { antigravity: antigravityActivityOwner };

// Compatibility: Prior writers can reacquire a released Codex record with the same creation time.
export function codexActivityReleases(database: DatabaseSync, ids: readonly string[]) {
  const latest = new Map<string, string>();
  if (!ids.length) return latest;
  const rows = database
    .prepare(`SELECT session_id,request_id FROM managed_commands
      WHERE session_id IN (SELECT value FROM json_each(?)) AND phase='resolved'
        AND CASE WHEN json_valid(evidence) AND json_valid(result) THEN
          json_extract(evidence,'$.operation')='release'
          AND json_extract(result,'$.released')=1 AND json_extract(result,'$.accepted')=1
        ELSE 0 END ORDER BY rowid`)
    .iterate(JSON.stringify(ids));
  for (const { session_id, request_id } of rows)
    if (typeof session_id === "string" && typeof request_id === "string")
      latest.set(session_id, request_id);
  return latest;
}

export function codexActivityOwner(
  record: Readonly<Record<string, unknown>>,
  releasedBy?: string,
): ManagedActivityOwner | undefined {
  if (
    typeof record.id !== "string" ||
    typeof record.workspace_id !== "string" ||
    typeof record.created_at !== "string" ||
    typeof record.workspace !== "string" ||
    typeof record.home !== "string"
  )
    return;
  return {
    provider: "codex",
    sessionId: record.id,
    workspaceId: record.workspace_id,
    generation: JSON.stringify([record.created_at, record.workspace, record.home, releasedBy]),
  };
}

export function retireCodexActivity(
  database: DatabaseSync,
  dataDir: string,
  previous: unknown,
  next?: Record<string, unknown>,
) {
  if (typeof previous !== "string" || !hasManagedActivity(database)) return;
  optionalActivityWrite(database, () => {
    const prior = JSON.parse(previous) as Record<string, unknown> | null;
    if (
      !prior ||
      typeof prior !== "object" ||
      Array.isArray(prior) ||
      prior.released === true ||
      typeof prior.id !== "string"
    )
      return false;
    if (
      next &&
      next.released !== true &&
      ["workspace_id", "workspace", "home", "created_at"].every(
        (field) => prior[field] === next[field],
      )
    )
      return false;
    const salt = readActivitySalt(dataDir);
    const owner = codexActivityOwner(
      prior,
      codexActivityReleases(database, [prior.id]).get(prior.id),
    );
    if (salt && owner) removeManagedActivity(database, dataDir, salt, owner);
    return false;
  });
}

export type ManagedSnapshotActivity = {
  salt: string;
  current?: () => boolean;
  notify?: () => void;
};

export function writeCodexSnapshotActivity(
  database: DatabaseSync,
  dataDir: string,
  record: Record<string, unknown>,
  activity: ManagedSnapshotActivity & { fact: ManagedActivityFact },
  inputSequence: number | undefined,
): boolean {
  if (activity.fact.event.kind === "steer" && inputSequence === undefined) return false;
  return optionalActivityWrite(database, () => {
    if (activity.current && !activity.current()) return false;
    const id = String(record.id);
    const owner = codexActivityOwner(record, codexActivityReleases(database, [id]).get(id));
    return (
      owner !== undefined &&
      saveManagedActivity(database, dataDir, activity.salt, owner, {
        ...activity.fact,
        sequence: inputSequence,
      })
    );
  });
}
