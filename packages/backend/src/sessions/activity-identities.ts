import type { DatabaseSync } from "node:sqlite";
import type { ManagedBinding } from "./managed-binding-record";
import {
  hasManagedActivity,
  optionalActivityWrite,
  readActivitySalt,
  removeManagedActivityOwners,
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

type CodexActivityScope = Readonly<{ id: string; workspace_id: string }>;

function codexActivityReleaseChains(
  database: DatabaseSync,
  records: readonly CodexActivityScope[],
) {
  const releases = new Map<string, string[]>();
  const workspaces = new Map(records.map(({ id, workspace_id }) => [id, workspace_id]));
  if (!workspaces.size) return releases;
  const rows = database
    .prepare(`SELECT session_id,request_id,json_extract(evidence,'$.workspaceId') AS workspace
      FROM managed_commands
      WHERE session_id IN (SELECT value FROM json_each(?)) AND phase='resolved'
        AND CASE WHEN json_valid(evidence) AND json_valid(result) THEN
          json_extract(evidence,'$.operation')='release'
          AND json_type(result,'$.released')='true' AND json_type(result,'$.accepted')='true'
          AND (json_type(result,'$.completed') IS NULL OR json_type(result,'$.completed')='true')
          AND (json_type(result,'$.controlOutcome') IS NULL OR json_extract(result,'$.controlOutcome')='accepted')
          AND json_extract(result,'$.outcome') IS NOT 'unknown'
          AND json_extract(result,'$.reason') IS NOT 'control-outcome-unconfirmed'
          AND (json_type(result,'$.sessionId') IS NULL OR json_extract(result,'$.sessionId')=session_id)
          AND (json_type(result,'$.requestId') IS NULL OR json_extract(result,'$.requestId')=request_id)
          AND (json_type(evidence,'$.executionMode') IS NULL OR json_extract(evidence,'$.executionMode')='codex-managed')
          AND (json_type(evidence,'$.workspaceId') IS NULL OR json_type(evidence,'$.workspaceId')='text')
        ELSE 0 END ORDER BY rowid`)
    .iterate(JSON.stringify([...workspaces.keys()]));
  for (const { session_id, request_id, workspace } of rows) {
    if (
      typeof session_id !== "string" ||
      typeof request_id !== "string" ||
      !request_id ||
      (workspace !== null && workspace !== workspaces.get(session_id))
    )
      continue;
    const chain = releases.get(session_id);
    if (chain) chain.push(request_id);
    else releases.set(session_id, [request_id]);
  }
  return releases;
}

// Compatibility: Prior writers can reacquire a released Codex record with the same creation time.
export function codexActivityReleases(
  database: DatabaseSync,
  records: readonly CodexActivityScope[],
) {
  return new Map(
    [...codexActivityReleaseChains(database, records)].map(([id, chain]) => [id, chain.at(-1)!]),
  );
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

function codexActivityScope(record: Record<string, unknown>): CodexActivityScope | undefined {
  return typeof record.id === "string" && typeof record.workspace_id === "string"
    ? { id: record.id, workspace_id: record.workspace_id }
    : undefined;
}

function removeCodexActivityGenerations(
  database: DatabaseSync,
  dataDir: string,
  salt: string,
  record: Record<string, unknown>,
  releasedBy: readonly (string | undefined)[],
) {
  const owners = releasedBy
    .map((requestId) => codexActivityOwner(record, requestId))
    .filter((owner): owner is ManagedActivityOwner => owner !== undefined);
  removeManagedActivityOwners(database, dataDir, salt, owners);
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
    if (!prior || typeof prior !== "object" || Array.isArray(prior)) return false;
    const scope = codexActivityScope(prior);
    if (!scope) return false;
    const releases = codexActivityReleaseChains(database, [scope]).get(scope.id) ?? [];
    const keepingCurrent =
      next &&
      next.released !== true &&
      prior.released !== true &&
      ["workspace_id", "workspace", "home", "created_at"].every(
        (field) => prior[field] === next[field],
      );
    if (keepingCurrent && !releases.length) return false;
    const salt = readActivitySalt(dataDir);
    if (salt)
      removeCodexActivityGenerations(database, dataDir, salt, prior, [
        undefined,
        ...(keepingCurrent ? releases.slice(0, -1) : releases),
      ]);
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
    const scope = codexActivityScope(record);
    if (!scope || record.released !== false) return false;
    const releases = codexActivityReleaseChains(database, [scope]).get(scope.id) ?? [];
    const owner = codexActivityOwner(record, releases.at(-1));
    if (releases.length)
      removeCodexActivityGenerations(database, dataDir, activity.salt, record, [
        undefined,
        ...releases.slice(0, -1),
      ]);
    return (
      owner !== undefined &&
      saveManagedActivity(database, dataDir, activity.salt, owner, {
        ...activity.fact,
        sequence: inputSequence,
      })
    );
  });
}
