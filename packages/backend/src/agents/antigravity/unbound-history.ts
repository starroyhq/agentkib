import type { SessionReaders } from "../../session-readers";

/** Compatibility for default-library runners, whose cold start reconstructs history locally. */
export function recoverUnboundAntigravityHistory(
  readers: Pick<SessionReaders, "antigravityReadHandoff">,
  nativeId: string,
) {
  return async () => {
    const replay = await readers.antigravityReadHandoff(nativeId).catch((error) => {
      // If the App appeared mid-turn, the resident reply is still usable.
      if (error instanceof Error && error.message === "session-open-elsewhere") return;
      throw error;
    });
    if (!replay) return;
    const events = replay.messages;
    if (events.length > 100_000) throw new Error("Antigravity history recovery limit exceeded");
    let bytes = 0;
    const items = events.map((event) => {
      const item = { ...event, turn_id: event.turn_id ?? event.id, ephemeral: false };
      bytes += Buffer.byteLength(JSON.stringify(item));
      return item;
    });
    if (bytes > 16 * 1024 * 1024) throw new Error("Antigravity history recovery limit exceeded");
    return items;
  };
}
