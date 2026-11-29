export const catalogReadStages = [
  "ledger",
  "index-rows",
  "aliases",
  "external-turns",
  "git",
  "claude-records",
  "projection",
  "serialization",
] as const;

export const catalogInvalidationReasons = [
  "read-state",
  "orchestration",
  "session-publish",
  "source",
  "registration",
  "patch-limit",
] as const;

const catalogReadCallers = [
  "ui-refresh",
  "stream-reconcile",
  "scope-fallback",
  "task-summary",
  "pin",
  "remote",
] as const;

export type CatalogReadStage = (typeof catalogReadStages)[number];
export type CatalogInvalidationReason = (typeof catalogInvalidationReasons)[number];
export type CatalogReadCaller = (typeof catalogReadCallers)[number];

export type CatalogReadTraceEvent =
  | { kind: "catalog-read-stage"; stage: CatalogReadStage; durationMs: number }
  | { kind: "catalog-invalidation"; reason: CatalogInvalidationReason; count: number }
  | { kind: "catalog-read"; caller: CatalogReadCaller; count: number };

interface CatalogReadTrace {
  readonly reads: Map<CatalogReadCaller, number>;
  readonly invalidations: Map<CatalogInvalidationReason, number>;
  readonly record: (event: CatalogReadTraceEvent) => void;
}

let active: CatalogReadTrace | undefined;

export function catalogReadCaller(value: unknown): CatalogReadCaller | undefined {
  return catalogReadCallers.find((caller) => caller === value);
}

export function observeCatalogReadTrace(record: (event: CatalogReadTraceEvent) => void) {
  const trace: CatalogReadTrace = { reads: new Map(), invalidations: new Map(), record };
  active = trace;
  const flush = () => {
    for (const [caller, count] of trace.reads) emit(trace, { kind: "catalog-read", caller, count });
    trace.reads.clear();
    for (const [reason, count] of trace.invalidations)
      emit(trace, { kind: "catalog-invalidation", reason, count });
    trace.invalidations.clear();
  };
  return {
    flush,
    close() {
      if (active === trace) active = undefined;
      flush();
    },
  };
}

function emit(trace: CatalogReadTrace, event: CatalogReadTraceEvent): void {
  try {
    trace.record(event);
  } catch {
    // A diagnostic failure must not change the catalog operation.
  }
}

function increment<Key>(counts: Map<Key, number>, key: Key): void {
  const count = counts.get(key) ?? 0;
  if (count < Number.MAX_SAFE_INTEGER) counts.set(key, count + 1);
}

export function recordCatalogRead(caller: CatalogReadCaller): void {
  if (active && catalogReadCallers.includes(caller)) increment(active.reads, caller);
}

export function recordCatalogInvalidation(reason: CatalogInvalidationReason): void {
  if (active && catalogInvalidationReasons.includes(reason))
    increment(active.invalidations, reason);
}

export function catalogReadTraceEnabled(): boolean {
  return active !== undefined;
}

export function startCatalogReadStage(): number | undefined {
  return active ? performance.now() : undefined;
}

export function finishCatalogReadStage(stage: CatalogReadStage, startedAt: number | undefined) {
  if (active && startedAt !== undefined)
    emit(active, { kind: "catalog-read-stage", stage, durationMs: performance.now() - startedAt });
}
