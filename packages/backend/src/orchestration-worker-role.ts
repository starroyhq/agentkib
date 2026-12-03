import {
  REMOTE_ERROR_CODES,
  REMOTE_WORKER_ROLE_CONTRACT,
  type WorkerRole,
  type WorkerRoleInput,
} from "@agentkib/runtime-protocol";
import type { Lane, Lead } from "./orchestration-registry";
import {
  MAX_WORKER_NOTICE_PREFIX,
  workerNoticePrefix,
  type WorkerNotice,
} from "./orchestration/worker-notice";

const { input } = REMOTE_WORKER_ROLE_CONTRACT;

function workerRoleInput(value: unknown): WorkerRoleInput | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(REMOTE_ERROR_CODES.invalidInput);
  const record = value as Record<string, unknown>;
  const { label, description } = record;
  if (
    Object.keys(record).some((key) => !Object.hasOwn(input.properties, key)) ||
    typeof label !== "string" ||
    !label.trim() ||
    label.length > input.properties.label.maxLength ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(label) ||
    typeof description !== "string" ||
    !description.trim() ||
    description.length > input.properties.description.maxLength ||
    description.includes("\0")
  )
    throw new Error(REMOTE_ERROR_CODES.invalidInput);
  return { label: label.trim(), description: description.trim() };
}

/** Role metadata is independent of the provider's model settings. */
export function assertWorkerRoleToolInput(value: Record<string, unknown>): void {
  if (Object.keys(value).some((key) => key !== "worker" && key !== "role"))
    throw new Error(REMOTE_ERROR_CODES.invalidInput);
}

export function applyWorkerRole(
  lead: Lead,
  lane: Lane,
  value: unknown,
  updatedBy: WorkerRole["updatedBy"],
): WorkerRole | null {
  const input = workerRoleInput(value);
  if (input === null && !lane.role) return null;
  if (input && input.label === lane.role?.label && input.description === lane.role.description)
    return lane.role;
  delete lane.roleDelivery;
  const updatedAt = new Date().toISOString();
  if (input) lane.role = { ...input, updatedBy, updatedAt };
  else delete lane.role;
  lead.records.push({
    at: updatedAt,
    kind: "worker-role",
    laneId: lane.id,
    requestId: null,
    outcome: input ? "updated" : "cleared",
    roleChange: {
      workerSessionId: lane.sessionId,
      roleLabel: input?.label ?? null,
      updatedBy,
      updatedAt,
    },
  });
  return lane.role ?? null;
}

const ROLE_HEADER = "Worker role: ";
const TASK_HEADER = "Task from your Project Agent:\n";

// JSON can escape an isolated UTF-16 surrogate in a role label as six characters.
export const MAX_WORKER_TASK_CONTEXT_LENGTH =
  MAX_WORKER_NOTICE_PREFIX +
  input.properties.label.maxLength * 6 +
  input.properties.description.maxLength +
  `${ROLE_HEADER}""\n\n\n${TASK_HEADER}`.length;

export function workerTaskWithRole(
  body: string,
  role: WorkerRole | undefined,
  notice?: WorkerNotice,
  includeDescription = true,
): string {
  const prefix = workerNoticePrefix(notice);
  if (role)
    return `${prefix}${ROLE_HEADER}${JSON.stringify(role.label)}\n${includeDescription ? role.description + "\n" : ""}\n${TASK_HEADER}${body}`;
  return prefix ? prefix + TASK_HEADER + body : body;
}
