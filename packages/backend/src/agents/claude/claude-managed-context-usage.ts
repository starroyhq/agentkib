import { projectContextUsage, type ContextUsage } from "../../context-usage";
import { object } from "./claude-managed-io";
import type { ClaudeRecord } from "./claude-managed-record";

const waitingForReport = "context-report-pending";
const retiredReport = "connection-unavailable";
const postCompactionReport = "claude-post-compaction-usage";

const tokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Null denotes an auxiliary report. Undefined is an ordinary frame without usage. */
export function ordinaryClaudeInputUsage(value: unknown) {
  if (!object(value)) return undefined;
  if (!Array.isArray(value.iterations) || !value.iterations.length) return value;
  const iteration = [...value.iterations]
    .reverse()
    .find((item) => object(item) && !["advisor_message", "compaction"].includes(item.type));
  return object(iteration) && ["message", "fallback_message"].includes(iteration.type)
    ? iteration
    : null;
}

export function countClaudeInputUsage(usage: Record<string, unknown>): number | undefined {
  const input = usage.input_tokens;
  const read = usage.cache_read_input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  if (!tokenCount(input) || !tokenCount(read) || !tokenCount(written)) return undefined;
  const total = input + read + written;
  return tokenCount(total) ? total : undefined;
}

export function claudePostCompactionUsage(
  metadata: unknown,
  reportId: number,
): ContextUsage | undefined {
  const usedTokens = object(metadata) ? metadata.post_tokens : undefined;
  if (!tokenCount(usedTokens)) return undefined;
  return {
    available: true,
    state: "stale",
    reason: postCompactionReport,
    usedTokens,
    reportId,
    updatedAt: new Date().toISOString(),
  };
}

function hasReading(
  usage: ContextUsage | undefined,
): usage is ContextUsage & { usedTokens: number; contextWindow: number } {
  return (
    usage?.available === true && usage.usedTokens !== undefined && usage.contextWindow !== undefined
  );
}

/** The result supplies a native limit, while the ordinary API input supplies occupancy. */
export function reportClaudeContextWindow(
  usage: ContextUsage,
  model: string | null,
  models: unknown,
): ContextUsage {
  if (
    !model ||
    !object(models) ||
    usage.state !== "pending" ||
    usage.reason !== "model-context-window-unavailable"
  )
    return usage;
  const window = models[model]?.contextWindow;
  if (!Number.isSafeInteger(window) || window <= 0) return usage;
  return { ...usage, contextWindow: window, state: "ready", reason: undefined };
}

/** Retain the whole last ordinary native reading separately from interim Claude frames. */
export class ClaudeManagedContextUsage {
  #model?: string;
  #awaitingModel = false;
  #last?: { model: string | null; usage: ContextUsage };

  constructor(snapshot?: Record<string, unknown>) {
    const model = snapshot?.model;
    if (typeof model !== "string" || !model || model === "<synthetic>") return;
    const usage = projectContextUsage(snapshot?.usage);
    if (!usage?.available || usage.usedTokens === undefined) return;
    if (usage.state === "stale" && usage.reason === postCompactionReport) {
      this.#last = { model, usage: { ...usage, contextWindow: undefined } };
      return;
    }
    if (!hasReading(usage)) return;
    // Compatibility: Restore legacy retired Claude context readings for display.
    if (
      usage.state === "ready" ||
      (usage.state === "stale" &&
        (usage.reason === waitingForReport ||
          (usage.reason === retiredReport && snapshot?.activity !== "compacting")))
    )
      this.#last = { model, usage };
  }

  observeModel(model: unknown): void {
    if (typeof model !== "string" || !model || model === "<synthetic>") return;
    this.#model = model;
    this.#awaitingModel = false;
    if (this.#last?.model === null) this.#last.model = model;
    else if (this.#last?.model !== model) this.#last = undefined;
  }

  observeSelection(model: string, catalog: { value: string; resolvedModel?: string }[]): void {
    const resolved = catalog.find(({ value }) => value === model)?.resolvedModel;
    if (resolved) this.observeModel(resolved);
    else this.#awaitingModel = true;
  }

  observeCompaction(usage: ContextUsage): void {
    this.#last = { model: this.#model ?? this.#last?.model ?? null, usage };
  }

  project(usage: ContextUsage, reportModel: string | null): ContextUsage {
    if (reportModel && this.#model && reportModel !== this.#model)
      return { available: false, state: "unavailable", reportId: usage.reportId };
    if (!this.#awaitingModel && reportModel && usage.state === "ready" && hasReading(usage)) {
      this.#last = { model: reportModel, usage };
      return usage;
    }
    const last = this.#last?.usage;
    if (!last) return usage;
    return {
      available: true,
      state: "stale",
      reason:
        last.reason === postCompactionReport ? last.reason : (usage.reason ?? waitingForReport),
      usedTokens: last.usedTokens,
      contextWindow: last.contextWindow,
      updatedAt: last.updatedAt,
      reportId: usage.reportId,
    };
  }

  forStorage(record: ClaudeRecord, owner: { sessionId: string; workspace: string }): ClaudeRecord {
    const last = this.#last;
    const { snapshot } = record;
    if (
      !last ||
      record.released ||
      record.nativeId !== owner.sessionId ||
      record.workspace !== owner.workspace
    )
      return record;
    // Settings can confirm a new model before the next ordinary frame updates snapshot.model.
    const confirmedCompaction =
      last.usage.reason === postCompactionReport &&
      last.model === this.#model &&
      !this.#awaitingModel;
    if (snapshot.model && snapshot.model !== last.model && !confirmedCompaction) return record;
    const usage = projectContextUsage(snapshot.usage);
    if (
      usage?.state !== "stale" ||
      usage.usedTokens !== last.usage.usedTokens ||
      usage.contextWindow !== last.usage.contextWindow ||
      usage.updatedAt !== last.usage.updatedAt
    )
      return record;
    // The model anchor belongs to the saved display reading. The runner's
    // native model remains unknown until Claude reports it.
    return {
      ...record,
      snapshot: {
        ...snapshot,
        model: last.model ?? snapshot.model,
        usage: {
          ...usage,
          // An older retired snapshot is usable as an earlier display reading.
          // It cannot prove that the sample preceded the last compaction.
          reason:
            last.usage.reason === retiredReport || last.usage.reason === postCompactionReport
              ? last.usage.reason
              : waitingForReport,
        },
      },
    };
  }
}
