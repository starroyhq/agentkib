import { prepareRoleReadChanges } from "../orchestration/role-read-observation";

const assignmentFields = [
  "id",
  "workspace_id",
  "workspace",
  "cwd",
  "home",
  "native_id",
  "adopted",
  "released",
];

function storedRecord(value: string): Record<string, unknown> | undefined {
  try {
    const record: unknown = JSON.parse(value);
    if (record && typeof record === "object" && !Array.isArray(record))
      return record as Record<string, unknown>;
  } catch {}
}

export function managedAttributionChanged(
  previous: string | undefined,
  next: Record<string, unknown>,
) {
  const prior = previous === undefined ? undefined : storedRecord(previous);
  return !prior || assignmentFields.some((key) => (prior[key] ?? null) !== (next[key] ?? null));
}

export function managedDeleteProtectionNativeKey(native: string): string {
  return `codex-managed-native:${native.toLowerCase()}`;
}

export function managedDeleteProtectionChange(
  dataDir: string,
  id: string,
  previous: string | undefined,
  next?: Record<string, unknown>,
) {
  const prior = previous === undefined ? undefined : storedRecord(previous);
  if (previous !== undefined && !prior) return prepareRoleReadChanges(dataDir, null);
  if (
    prior &&
    next &&
    assignmentFields.every((key) => (prior[key] ?? null) === (next[key] ?? null))
  )
    return;
  const keys = [id];
  for (const native of [prior?.native_id, next?.native_id])
    if (typeof native === "string") keys.push(managedDeleteProtectionNativeKey(native));
  return prepareRoleReadChanges(dataDir, keys);
}
