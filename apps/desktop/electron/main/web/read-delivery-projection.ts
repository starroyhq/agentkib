import type {
  ReadDeliveryDeleteProof,
  ReadDeliveryRole,
  ReadDeliverySource,
  ReadDeliveryTarget,
} from "@agentkib/backend/read-delivery-ipc";
import type { ProtectedDeliveryAdmission } from "./protected-delivery-admission";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  publicQueuePauseReason,
  queueEntryHasAttachments,
  queueEntryText,
  type QueueEntry,
} from "./session-capability-projection";

const listKeys = new Set([
  "sessionId",
  "data",
  "paused",
  "requiresResume",
  "reason",
  "unconfirmedItemIds",
]);
const rowKeys = new Set([
  "id",
  "status",
  "reason",
  "actions",
  "hasAttachments",
  "text",
  "archived",
]);
const actionKeys = new Set(["update", "delete", "reorder", "steer"]);
const capabilityKeys = new Set([
  "sessionId",
  "executionMode",
  "codexDesktopVersion",
  "runtimeBootId",
  "status",
  "reason",
  "executionLocation",
  "ownershipReason",
  "features",
  "planProgress",
]);
const featureKeys = new Set(["available", "reason", "attachmentKinds"]);
const hintKeys = new Set(["image", "files"]);
const planKeys = new Set(["live"]);
const queueCapabilities = [
  "queue",
  "queue-list",
  "queue-add",
  "queue-update",
  "queue-delete",
  "queue-reorder",
  "queue-start",
  "queue-pause",
  "queue-resume",
  "queue-steer",
  "stop-pauses-queue",
];

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function allowedFields(value: Record<string, unknown>, keys: Set<string>): boolean {
  return Object.keys(value).every((key) => keys.has(key));
}

function opaque(value: unknown): boolean {
  return (
    typeof value === "string" && value.length <= 256 && /^[a-zA-Z0-9][a-zA-Z0-9:_.+-]*$/.test(value)
  );
}

function reason(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.length <= 128 && /^[a-z][a-z0-9_-]*$/.test(value))
  );
}

function optionBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function publicFeature(value: unknown): boolean {
  const item = record(value);
  if (
    !item ||
    !allowedFields(item, featureKeys) ||
    typeof item.available !== "boolean" ||
    !reason(item.reason)
  )
    return false;
  if (item.attachmentKinds === undefined) return true;
  const kinds = record(item.attachmentKinds);
  return (
    !!kinds &&
    allowedFields(kinds, hintKeys) &&
    Object.values(kinds).every((v) => typeof v === "boolean")
  );
}

function publicQueueRow(value: unknown): boolean {
  const item = record(value);
  if (
    !item ||
    !allowedFields(item, rowKeys) ||
    !opaque(item.id) ||
    (item.archived !== undefined && item.archived !== true) ||
    typeof item.text !== "string" ||
    typeof item.hasAttachments !== "boolean" ||
    (item.status !== undefined && !opaque(item.status)) ||
    !reason(item.reason)
  )
    return false;
  if (item.actions === undefined) return true;
  const actions = record(item.actions);
  return (
    !!actions && allowedFields(actions, actionKeys) && Object.values(actions).every(publicFeature)
  );
}

function publicList(
  value: Record<string, unknown>,
  rows: readonly unknown[],
  role: ReadDeliveryRole,
): boolean {
  return (
    allowedFields(value, listKeys) &&
    opaque(value.sessionId) &&
    optionBoolean(value.paused) &&
    optionBoolean(value.requiresResume) &&
    (value.reason === undefined ||
      (role === "queue" && value.reason === publicQueuePauseReason(value))) &&
    (value.unconfirmedItemIds === undefined ||
      (Array.isArray(value.unconfirmedItemIds) && value.unconfirmedItemIds.every(opaque))) &&
    rows.every(publicQueueRow)
  );
}

function publicCapabilities(
  value: Record<string, unknown>,
  features: Record<string, unknown>,
): boolean {
  const plan = record(value.planProgress);
  return (
    allowedFields(value, capabilityKeys) &&
    opaque(value.sessionId) &&
    ["executionMode", "codexDesktopVersion", "runtimeBootId", "status"].every(
      (key) => value[key] === undefined || opaque(value[key]),
    ) &&
    (value.executionLocation == null || opaque(value.executionLocation)) &&
    reason(value.reason) &&
    reason(value.ownershipReason) &&
    (value.planProgress === undefined ||
      (!!plan && allowedFields(plan, planKeys) && typeof plan.live === "boolean")) &&
    Object.entries(features).every(([name, feature]) => reason(name) && publicFeature(feature))
  );
}

function sourceQueueEntry(value: unknown): QueueEntry | undefined {
  const item = record(value);
  if (
    !item ||
    typeof item.id !== "string" ||
    (item.input !== undefined &&
      (!Array.isArray(item.input) ||
        !item.input.every((part) => {
          const entry = record(part);
          return (
            typeof entry?.type === "string" &&
            (entry.text === undefined || typeof entry.text === "string")
          );
        })))
  )
    return;
  return item as QueueEntry;
}

function matchesQueueRow(row: unknown, source: QueueEntry | undefined): boolean {
  const item = record(row);
  if (!item || !source) return false;
  const actions = record(item.actions);
  return (
    item.text === queueEntryText(source) &&
    item.hasAttachments === queueEntryHasAttachments(source) &&
    item.archived === source.archived &&
    (item.status === undefined || item.status === source.status) &&
    (item.reason === undefined || item.reason === source.reason) &&
    (!actions ||
      Object.entries(actions).every(([operation, action]) => {
        const sourceAction = record(record(source.actions)?.[operation]);
        const projected = record(action);
        return (
          (projected?.available !== true || sourceAction?.available === true) &&
          (projected?.reason === undefined ||
            projected.reason === sourceAction?.reason ||
            (source.ownerWait && projected.reason === source.reason))
        );
      }))
  );
}

type ProjectionProof = Pick<ProtectedDeliveryAdmission, "claims"> &
  Pick<ProtectedDeliveryAdmission["evidence"], "projectionConsistent" | "disclosureSafe">;

/** Compare the actual public fields to the source observation before encoding or reserving a ticket. */
export function proveReadProjection(
  projected: unknown,
  observed: unknown,
  source: ReadDeliverySource | undefined,
  target: Pick<ReadDeliveryTarget, "sessionId" | "role">,
  deleteProof?: ReadDeliveryDeleteProof,
): ProjectionProof {
  const view = record(projected) ?? {};
  const original = record(observed) ?? {};
  const rows = Array.isArray(view.data) ? (view.data as unknown[]) : undefined;
  const features = record(view.features);
  const sourceRows = Array.isArray(original.data) ? (original.data as unknown[]) : undefined;
  const sourceFeatures = record(original.features);
  const sources = new Map(
    sourceRows?.map((entry) => {
      const row = sourceQueueEntry(entry);
      return [row?.id, row];
    }),
  );
  const unconfirmed = new Set(
    Array.isArray(original.unconfirmedItemIds) ? (original.unconfirmedItemIds as unknown[]) : [],
  );
  const partlyRead = source?.kind === "partial";
  const limited = source?.kind === "limited-capabilities";
  const claims = {
    list: !!rows && !partlyRead,
    partialList: !!rows && partlyRead,
    capabilities: !!features && !limited,
    limitedCapabilities: !!features && limited,
  };
  const validList =
    !rows ||
    (!!sourceRows &&
      !limited &&
      (!partlyRead || original.complete === false) &&
      sources.size === sourceRows.length &&
      rows.every((row) => {
        const id = record(row)?.id;
        return typeof id === "string" && matchesQueueRow(row, sources.get(id));
      }) &&
      (!Array.isArray(view.unconfirmedItemIds) ||
        view.unconfirmedItemIds.every((id) => unconfirmed.has(id))) &&
      (view.paused !== true || original.paused === true) &&
      (view.requiresResume !== true || original.requiresResume === true) &&
      view.reason === (target.role === "queue" ? publicQueuePauseReason(original) : undefined));
  const validCapabilities =
    !features ||
    (!!sourceFeatures &&
      !partlyRead &&
      source?.kind !== "owner-wait-empty" &&
      (!deleteProof ||
        deleteProof.decision === "independent" ||
        (record(features.delete)?.available === false &&
          record(features.delete)?.reason === REMOTE_ERROR_CODES.permissionDenied)) &&
      (!limited ||
        queueCapabilities.every((operation) => record(features[operation])?.available !== true)) &&
      Object.entries(features).every(([name, feature]) => {
        const declared = record(feature);
        const original = record(
          sourceFeatures[name === "context" && !sourceFeatures.context ? "resources" : name],
        );
        return (
          !!declared &&
          !!original &&
          ((declared.available === original.available && declared.reason === original.reason) ||
            (declared.available === false &&
              declared.reason === REMOTE_ERROR_CODES.permissionDenied))
        );
      }) &&
      [
        "executionMode",
        "codexDesktopVersion",
        "runtimeBootId",
        "status",
        "reason",
        "executionLocation",
        "ownershipReason",
      ].every((name) => view[name] === original[name]));

  return {
    claims,
    projectionConsistent: view.sessionId === target.sessionId && validList && validCapabilities,
    disclosureSafe:
      !!(rows || features) &&
      (!rows || publicList(view, rows, target.role)) &&
      (!features || publicCapabilities(view, features)),
  };
}
