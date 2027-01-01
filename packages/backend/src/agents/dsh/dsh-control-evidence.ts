import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { DshBridgeCommand, DshBridgeInteraction } from "@agentkib/runtime-protocol";

type Answer = Extract<DshBridgeCommand, { type: "answer" }>;

export function dshDecision(
  operation: "approve" | "answer",
  input: Record<string, unknown>,
  commandId: string,
  interactions: readonly DshBridgeInteraction[],
): { interaction: DshBridgeInteraction; command: Answer } {
  const interaction = interactions.find((item) =>
    operation === "approve"
      ? item.kind === "approval" && item.id === input.approvalId
      : item.kind === "question" && item.id === input.questionId,
  );
  if (!interaction)
    throw new Error(operation === "approve" ? "approval-unavailable" : "question-unavailable");
  if (interaction.kind === "approval") {
    const choice = input.nativeDecision ?? input.decision;
    if (choice !== "accept" && choice !== "decline") throw new Error("invalid-decision");
    const value = { outcome: choice === "accept" ? "allowed-once" : "rejected" } as const;
    return {
      interaction,
      command: { commandId, type: "answer", interactionId: interaction.id, value },
    };
  }
  const answers = z
    .record(z.string(), z.array(z.string().max(16_000)).max(32))
    .parse(input.answers);
  const value = {
    answers: interaction.questions.map((item) => {
      const values = answers[item.id] ?? [];
      const labels = new Set(item.options.map((option) => option.label));
      if (item.intent?.kind === "approval" && item.intent.always) labels.add(item.intent.always);
      const selected = values.filter((entry) => labels.has(entry));
      const custom = values
        .filter((entry) => !labels.has(entry))
        .join("\n")
        .trim();
      return { id: item.id, selected, ...(custom ? { custom } : {}) };
    }),
  };
  return {
    interaction,
    command: { commandId, type: "answer", interactionId: interaction.id, value },
  };
}

/** Unchanged reports keep the same interaction instance. A replaced or withdrawn one does not. */
export function reportedDshInteractions(
  previous: ReadonlyMap<string, DshBridgeInteraction>,
  arrived: readonly DshBridgeInteraction[],
) {
  return new Map(
    arrived.map((item) => {
      const known = previous.get(item.id);
      return [item.id, known && isDeepStrictEqual(known, item) ? known : item] as const;
    }),
  );
}

/** End captured interaction versions before publishing a known turn or capability loss. */
export function retireDshInteractions(
  interactions: Map<string, DshBridgeInteraction>,
  retired: (interaction: DshBridgeInteraction) => boolean,
) {
  for (const [id, interaction] of interactions)
    if (retired(interaction)) interactions.set(id, { ...interaction });
}

export function dshControlEvidence(
  value: Record<string, unknown>,
  command: DshBridgeCommand,
  then: DshBridgeCommand | undefined,
  identity: {
    runtimeId: string;
    nativeId: string;
    workspaceId: unknown;
    runtimeBootId: string;
    expectedRevision: number;
    executionMode: string;
  },
) {
  const selection = [command, then].find((step) => step?.type === "selectModel");
  const preset =
    command.type === "command" &&
    value.operation === "settings" &&
    command.line.startsWith("/permission ")
      ? command.line.slice("/permission ".length)
      : null;
  const plan =
    command.type === "command" && value.operation === "settings" && command.line.startsWith("/plan")
      ? command.line === "/plan"
      : null;
  return {
    ...identity,
    operation: value.operation,
    commandId: command.commandId,
    turnId: value.turnId ?? null,
    ...(command.type === "idle-prompt" ? { idlePrompt: true, idleSource: command.source } : {}),
    ...(value.publicInputHash ? { publicInputHash: value.publicInputHash } : {}),
    ...(value.historyInputHash ? { historyInputHash: value.historyInputHash } : {}),
    // What an unconfirmed control acted on, for settling it from the state later.
    ...(command.type === "queue" ? { itemId: command.itemId } : {}),
    ...(command.type === "cancel-turn" ? { stopGuard: "turn-scoped" } : {}),
    ...(command.type === "answer" ? { interactionId: command.interactionId } : {}),
    ...(command.type === "rename" ? { title: command.title } : {}),
    ...(command.type === "archive" ? { archived: command.archived } : {}),
    ...(selection?.type === "selectModel"
      ? {
          provider: selection.provider,
          model: selection.model,
          reasoningEffort: selection.reasoningEffort ?? null,
        }
      : {}),
    ...(preset ? { preset } : {}),
    ...(plan !== null ? { plan } : {}),
    ...(command.type === "goal-control"
      ? { goalAction: command.action, goalRevision: command.goalRevision ?? null }
      : {}),
  };
}
