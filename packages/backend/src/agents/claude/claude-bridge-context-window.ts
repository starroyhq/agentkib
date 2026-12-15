import { terminalExitModelsSchema } from "./claude-bridge-schema";
import { readPrivateBridgeJson } from "./claude-bridge-files";
import path from "node:path";
import type { ClaudeBridgeSnapshot } from "@agentkib/runtime-protocol";
import { stableTerminalValue as stable } from "./claude-bridge-input-receipts";
import { privateJson, type ClaudeBridgeTarget } from "./claude-bridge-files";
import { z } from "zod";
import type { ContextUsage } from "../../context-usage";
import type { ClaudeTranscriptObservation } from "./claude-context-usage";

const contextWindowAnchorSchema = z
  .object({
    usedTokens: z.number().int().min(0),
    updatedAt: z.string().datetime(),
    model: z.string().min(1).max(128).nullable(),
    afterCompaction: z.boolean(),
  })
  .strict();
export const contextWindowEntrySchema = z
  .object({
    bindingId: z.string().uuid(),
    anchor: contextWindowAnchorSchema,
    window: z.number().int().positive(),
    reportedModel: z.string().min(1).max(128).nullable(),
  })
  .strict()
  .refine((entry) => entry.window >= entry.anchor.usedTokens)
  .refine((entry) =>
    entry.reportedModel === null
      ? entry.anchor.afterCompaction
      : entry.reportedModel === entry.anchor.model,
  );
// Keep optional display observations separate so older runtimes can read the binding registry.
export const contextWindowRegistrySchema = z
  .object({ version: z.literal(1), observations: z.array(contextWindowEntrySchema).max(64) })
  .strict();
export type ContextWindowEntry = z.infer<typeof contextWindowEntrySchema>;

export function transcriptWindowAnchor(observation?: ClaudeTranscriptObservation) {
  const usage = observation?.usage;
  if (!usage?.available || !usage.historical) return undefined;
  const parsed = contextWindowAnchorSchema.safeParse({
    usedTokens: usage.usedTokens,
    updatedAt: usage.updatedAt,
    model: observation?.model ?? null,
    afterCompaction: usage.reason === "claude-post-compaction-usage",
  });
  return parsed.success ? parsed.data : undefined;
}

export function withContextWindow(usage: ContextUsage, entry: ContextWindowEntry): ContextUsage {
  const { reason, ...saved } = usage;
  return {
    ...saved,
    contextWindow: entry.window,
    ...(entry.reportedModel === null
      ? { reason: "claude-post-compaction-current-window" }
      : reason && reason !== "model-context-window-unavailable"
        ? { reason }
        : {}),
  };
}

export function saveTerminalExitModels(
  root: string,
  bindings: Iterable<{ bindingId: string }>,
  models: Map<string, string>,
): void {
  const current = new Set([...bindings].map(({ bindingId }) => bindingId));
  for (const bindingId of models.keys()) if (!current.has(bindingId)) models.delete(bindingId);
  privateJson(path.join(root, "terminal-exit-models-v1.json"), {
    version: 1,
    models: [...models],
  });
}

export function saveContextWindows(
  root: string,
  bindings: Iterable<{ bindingId: string; revoked: boolean }>,
  windows: Map<string, ContextWindowEntry>,
): void {
  const active = new Set([...bindings].filter((row) => !row.revoked).map((row) => row.bindingId));
  for (const id of windows.keys()) if (!active.has(id)) windows.delete(id);
  try {
    privateJson(path.join(root, "context-usage-v1.json"), {
      version: 1,
      observations: [...windows.values()],
    });
  } catch {
    // Observable window metadata never changes the terminal lease or event acknowledgement.
  }
}

export function windowFromSnapshot(
  bindingId: string,
  observation: ClaudeTranscriptObservation | undefined,
  snapshot: ClaudeBridgeSnapshot | null,
): ContextWindowEntry | undefined {
  const report = snapshot?.usage;
  if (!report?.window || !snapshot?.capabilities.read || snapshot.compacting) return undefined;
  const anchor = transcriptWindowAnchor(observation);
  if (!anchor || report.observedAt < Date.parse(anchor.updatedAt)) return undefined;
  // A model-less report can establish the window only for this exact compaction boundary.
  const entry = contextWindowEntrySchema.safeParse({
    bindingId,
    anchor,
    window: report.window,
    reportedModel: snapshot.model ?? null,
  });
  return entry.success ? entry.data : undefined;
}

export function observedContextWindow(
  bindingId: string,
  previous: ContextWindowEntry | undefined,
  started: number | undefined,
  snapshot: ClaudeBridgeSnapshot,
  observe: () => ClaudeTranscriptObservation | undefined,
): ContextWindowEntry | undefined {
  const invalid =
    snapshot.compacting ||
    !snapshot.capabilities.read ||
    (previous &&
      ((snapshot.model && snapshot.model !== previous.anchor.model) ||
        (snapshot.usage?.window && snapshot.usage.window !== previous.window) ||
        (started !== undefined && Date.parse(previous.anchor.updatedAt) < started)));
  // An unchanged live window needs no new transcript read on each streamed
  // snapshot. The first report and the next idle snapshot capture the anchor.
  const observed =
    snapshot.usage?.window && (!previous || invalid || !snapshot.currentTurnId)
      ? windowFromSnapshot(bindingId, observe(), snapshot)
      : undefined;
  return observed ?? (invalid ? undefined : previous);
}

export function retainedContextWindow(
  previous: ContextWindowEntry | undefined,
  started: number | undefined,
  observation: ClaudeTranscriptObservation | undefined,
  snapshot: ClaudeBridgeSnapshot | null,
): ContextWindowEntry | undefined {
  if (snapshot?.compacting || snapshot?.capabilities.read === false) return undefined;
  if (!previous || (snapshot?.model && snapshot.model !== previous.anchor.model)) return undefined;
  const anchor = transcriptWindowAnchor(observation);
  return anchor &&
    (started === undefined || Date.parse(anchor.updatedAt) >= started) &&
    stable(anchor) === stable(previous.anchor)
    ? previous
    : undefined;
}

export function retainedManagedWindowUsage(
  target: Pick<ClaudeBridgeTarget, "nativeId" | "workspace" | "workspaceId">,
  source: Pick<ClaudeBridgeTarget, "nativeId" | "workspace" | "workspaceId">,
  cached: ContextWindowEntry | undefined,
  observation: ClaudeTranscriptObservation,
  readable: () => boolean,
  retainedWindow: (value?: ClaudeTranscriptObservation) => ContextWindowEntry | undefined,
  readEarlier?: () => ClaudeTranscriptObservation,
): ContextUsage | undefined {
  if (
    !cached ||
    observation.usage.contextWindow !== undefined ||
    source.nativeId !== target.nativeId ||
    source.workspace !== target.workspace ||
    source.workspaceId !== target.workspaceId ||
    !readable()
  )
    return undefined;
  const window = retainedWindow(observation);
  if (window) return withContextWindow(observation.usage, window);
  // A saved window can refer to a compaction older than the usual history tail.
  if (
    observation.usage.available &&
    (observation.usage.updatedAt !== cached.anchor.updatedAt ||
      observation.usage.usedTokens !== cached.anchor.usedTokens)
  )
    return undefined;
  const earlier = readEarlier?.();
  const retained = retainedWindow(earlier);
  return earlier && retained ? withContextWindow(earlier.usage, retained) : undefined;
}

export function restoreTerminalDisplayCaches(
  root: string,
  bindings: ReadonlyMap<string, { bindingId: string; revoked: boolean }>,
  contextWindows: Map<string, ContextWindowEntry>,
  terminalExitModels: Map<string, string>,
): void {
  const maxBytes = 1024 * 1024;
  try {
    const { observations } = contextWindowRegistrySchema.parse(
      readPrivateBridgeJson(path.join(root, "context-usage-v1.json"), maxBytes),
    );
    const bound = new Set(
      [...bindings.values()].filter((row) => !row.revoked).map((row) => row.bindingId),
    );
    for (const entry of observations)
      if (bound.has(entry.bindingId)) contextWindows.set(entry.bindingId, entry);
  } catch {
    // Optional display data cannot keep the broker from starting.
  }
  try {
    const { models } = terminalExitModelsSchema.parse(
      readPrivateBridgeJson(path.join(root, "terminal-exit-models-v1.json"), maxBytes),
    );
    const current = new Set([...bindings.values()].map(({ bindingId }) => bindingId));
    for (const [bindingId, model] of models)
      if (current.has(bindingId)) terminalExitModels.set(bindingId, model);
  } catch {
    // Model observations are optional for older sessions and brokers.
  }
}
