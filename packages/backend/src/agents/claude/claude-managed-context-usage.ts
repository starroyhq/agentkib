import { projectContextUsage, type ContextUsage } from "../../context-usage";
import { object } from "./claude-managed-io";
import type { ClaudeRecord } from "./claude-managed-record";

const waitingForReport = "context-report-pending";
const retiredReport = "connection-unavailable";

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
  windows: Map<string, number>,
): ContextUsage {
  if (!model || !object(models)) return usage;
  const window = models[model]?.contextWindow;
  if (!Number.isSafeInteger(window) || window <= 0) return usage;
  windows.set(model, window);
  const waitingForWindow =
    usage.state === "pending" && usage.reason === "model-context-window-unavailable";
  return {
    ...usage,
    contextWindow: window,
    state: waitingForWindow ? "ready" : usage.state,
    reason: waitingForWindow ? undefined : usage.reason,
  };
}

/** Retain the whole last ordinary native reading separately from interim Claude frames. */
export class ClaudeManagedContextUsage {
  #model?: string;
  #last?: { model: string; usage: ContextUsage };

  constructor(snapshot?: Record<string, unknown>) {
    const model = snapshot?.model;
    const usage = projectContextUsage(snapshot?.usage);
    if (
      typeof model === "string" &&
      model &&
      model !== "<synthetic>" &&
      hasReading(usage) &&
      (usage.state === "ready" ||
        (usage.state === "stale" &&
          (usage.reason === waitingForReport ||
            (usage.reason === retiredReport && snapshot?.activity !== "compacting"))))
    )
      this.#last = { model, usage };
  }

  observeModel(model: unknown): void {
    if (typeof model !== "string" || !model || model === "<synthetic>") return;
    this.#model = model;
    if (this.#last?.model !== model) this.#last = undefined;
  }

  observeSelection(model: string, catalog: { value: string; resolvedModel?: string }[]): void {
    this.observeModel(catalog.find(({ value }) => value === model)?.resolvedModel ?? model);
  }

  project(usage: ContextUsage, reportModel: string | null): ContextUsage {
    if (reportModel && this.#model && reportModel !== this.#model)
      return { available: false, state: "unavailable", reportId: usage.reportId };
    if (reportModel && usage.state === "ready" && hasReading(usage)) {
      this.#last = { model: reportModel, usage };
      return usage;
    }
    const last = this.#last?.usage;
    if (!last) return usage;
    return {
      available: true,
      state: "stale",
      reason: usage.reason ?? waitingForReport,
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
      record.workspace !== owner.workspace ||
      (snapshot.model && snapshot.model !== last.model)
    )
      return record;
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
        model: last.model,
        usage: {
          ...usage,
          // An older retired snapshot is usable as an earlier display reading.
          // It cannot prove that the sample preceded the last compaction.
          reason: last.usage.reason === retiredReport ? retiredReport : waitingForReport,
        },
      },
    };
  }
}
