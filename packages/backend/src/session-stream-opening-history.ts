import type { SessionStreamSnapshot } from "./session-stream-reconciliation";

export function openingInputId(item: Record<string, unknown>): string | undefined {
  if (item.kind === "user-message" && item.ephemeral !== true && typeof item.id === "string")
    return item.id;
}

type OpeningSeed = {
  snapshot?: SessionStreamSnapshot;
  seedError?: unknown;
  valid: boolean;
};

export async function readOpeningHistory(
  opening: { inputId?: string } | undefined,
  read: () => Promise<OpeningSeed>,
): Promise<OpeningSeed> {
  const seed = await read();
  const { snapshot } = seed;
  const id = opening?.inputId;
  // A persisted input published before the source exists cannot be replayed.
  // Read its order from the provider before allowing later output onto the stream.
  if (
    seed.valid &&
    id &&
    snapshot &&
    !snapshot.stateOnly &&
    !snapshot.items.some((item) => item.id === id && !item.ephemeral)
  )
    return read();
  return seed;
}
