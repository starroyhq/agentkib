function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** A repeated item or copy of one native round is one witness. Distinct rounds are ambiguous. */
export function findCodexHistoryDelivery(turns: unknown, requestId: string, expectedTurn?: string) {
  let match: { id: string; turn: Record<string, unknown> } | undefined;
  if (!Array.isArray(turns)) return { kind: "missing" } as const;
  for (const turn of turns) {
    if (
      !object(turn) ||
      !Array.isArray(turn.items) ||
      !turn.items.some(
        (item) => object(item) && item.type === "userMessage" && item.clientId === requestId,
      )
    )
      continue;
    if (
      typeof turn.id !== "string" ||
      !turn.id ||
      (expectedTurn !== undefined && turn.id !== expectedTurn) ||
      (match && match.id !== turn.id)
    )
      return { kind: "conflict" } as const;
    match = { id: turn.id, turn };
  }
  return match ? ({ kind: "matched", ...match } as const) : ({ kind: "missing" } as const);
}
