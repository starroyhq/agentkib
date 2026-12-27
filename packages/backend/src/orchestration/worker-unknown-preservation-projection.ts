import {
  parseRemoteErrorCode,
  type WorkerDispatchView,
  type WorkerUnknownPreservationDraft,
  type WorkerUnknownPreservationDraftItem,
  type WorkerUnknownPreservationRelatedContent,
  type WorkerUnknownPreservationState,
} from "@agentkib/runtime-protocol";
import { isObject } from "../orchestration-worker-state";

const states = new Set([
  "unknown-unproven",
  "unknown-fenced",
  "observed-but-unsettled",
  "awaiting-explicit-action",
  "manual-hold",
]);

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | undefined {
  if (isObject(value)) return value;
  if (typeof value !== "string") return;
  try {
    const parsed: unknown = JSON.parse(value);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return;
  }
}

function stringField(input: UnknownRecord, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function numberField(input: UnknownRecord, key: string): number | undefined {
  const value = input[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function safeReferenceLabel(value: string): boolean {
  return (
    value.length > 0 &&
    !/^~(?:[\\/]|$)/.test(value) &&
    !/^[a-z]:[\\/]/iu.test(value) &&
    !/^[\\/]/.test(value) &&
    !/[\\/]/.test(value) &&
    !/(^|[\\/])\.\.?($|[\\/])/.test(value)
  );
}

function safeReferenceId(value: string): boolean {
  return /^[A-Za-z0-9._:-]{1,256}$/.test(value);
}

function safeReferenceHash(value: string): boolean {
  return /^[A-Za-z0-9._:-]{1,256}$/.test(value);
}

function safeReason(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z][a-z0-9._-]{1,127}$/iu.test(value) ? value : undefined;
}

function draftItem(value: unknown, index: number): WorkerUnknownPreservationDraftItem | undefined {
  const item = record(value);
  if (!item)
    return typeof value === "string"
      ? { id: `item-${index}`, label: value, kind: "item" }
      : undefined;
  const id = typeof item.id === "string" && item.id.length > 0 ? item.id : `item-${index}`;
  const label =
    typeof item.label === "string"
      ? item.label
      : typeof item.name === "string"
        ? item.name
        : typeof item.title === "string"
          ? item.title
          : undefined;
  if (!label) return;
  const kind =
    item.kind === "attachment" || item.kind === "reference" || item.kind === "item"
      ? item.kind
      : "item";
  if (kind === "attachment" && (!safeReferenceId(id) || !safeReferenceLabel(label))) return;
  if (typeof item.hash === "string" && !safeReferenceHash(item.hash)) return;
  return {
    id,
    label,
    kind,
    ...(typeof item.mime === "string" && { mime: item.mime }),
    ...(typeof item.size === "number" && Number.isFinite(item.size) && { size: item.size }),
    ...(typeof item.hash === "string" && { hash: item.hash }),
    ...(typeof item.version === "string" && { version: item.version }),
  };
}

function draftProjection(value: unknown): WorkerUnknownPreservationDraft | undefined {
  const draft = record(value);
  if (!draft || typeof draft.text !== "string") return;
  const items = Array.isArray(draft.items)
    ? draft.items.flatMap((item, index) => {
        const projected = draftItem(item, index);
        return projected ? [projected] : [];
      })
    : [];
  return { text: draft.text, items };
}

function relatedProjection(value: unknown): WorkerUnknownPreservationRelatedContent[] | undefined {
  const input = Array.isArray(value) ? value : record(value)?.items;
  if (!Array.isArray(input)) return;
  return input.flatMap((item, index) => {
    const observed = record(item)?.observed;
    if (typeof observed !== "boolean") return [];
    const projected = draftItem(item, index);
    return projected ? [{ ...projected, observed }] : [];
  });
}

/**
 * Project only the durable unknown result. Missing fields are deliberately not
 * reconstructed from the dispatch card, because a nearby card is not evidence
 * for the original request's payload or native write.
 */
export function projectWorkerUnknownPreservation(
  result: unknown,
  requestId: string,
): Partial<Extract<WorkerDispatchView, { direction: "sent" }>> | undefined {
  const input = record(result);
  if (!input || input.workerUnknownPreserved !== true || input.controlOutcome !== "unknown") return;
  const state = states.has(String(input.preservationState))
    ? (String(input.preservationState) as WorkerUnknownPreservationState)
    : "unknown-unproven";
  const draft = draftProjection(input.draftProjection ?? input.draft);
  const relatedContent = relatedProjection(input.relatedContentProjection ?? input.relatedContent);
  const version = stringField(
    input,
    "version",
    "sourceVersion",
    "runtimeVersion",
    "evidenceVersion",
  );
  const evidenceVersion = stringField(input, "evidenceVersion");
  const unknownSince = numberField(input, "unknownSince");
  const observationSequence = numberField(input, "observationSequence");
  const reason = parseRemoteErrorCode(input.reason);
  const preservationReason = safeReason(input.preservationReason);
  const capabilityReason = safeReason(input.capabilityReason);
  const preservationSource = stringField(input, "preservationSource", "sourceFact", "source");
  const observationWindow = stringField(input, "observationWindow", "window");
  return {
    requestId,
    preservationState: state,
    ...(reason && { reason }),
    ...(preservationReason && { preservationReason }),
    ...(capabilityReason && { capabilityReason }),
    ...(preservationSource && { preservationSource }),
    ...(observationWindow && { observationWindow }),
    ...(version && { version }),
    ...(evidenceVersion && { evidenceVersion }),
    ...(unknownSince !== undefined && { unknownSince }),
    ...(observationSequence !== undefined && { observationSequence }),
    ...(typeof input.integrity === "string" && { integrity: input.integrity }),
    ...(typeof input.integritySummary === "string" && { integrity: input.integritySummary }),
    ...(typeof input.readCompleteness === "string" && { readCompleteness: input.readCompleteness }),
    ...(draft && { draftProjection: draft }),
    ...(relatedContent && { relatedContentProjection: relatedContent }),
    ...(input.recheckAvailable === true && { recheckAvailable: true }),
    ...(input.explicitNewIntentAvailable === true && { explicitNewIntentAvailable: true }),
  };
}
