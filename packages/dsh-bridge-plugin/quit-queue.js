import { createHash } from "node:crypto";

/** Check the loaded native inboxes directly, including input outside the UI preview. */
export function quitQueueSnapshot(agents) {
  const loaded = agents?.list?.();
  if (!Array.isArray(loaded)) return null;
  const sessions = [];
  for (const agent of loaded) {
    const { id, inbox } = agent;
    if (!Array.isArray(inbox?.nextTurn) || !Array.isArray(inbox?.nextStep)) return null;
    if (!inbox.nextTurn.length && !inbox.nextStep.length) continue;
    const queued = inbox.nextTurn.map((entry) => entry?.id);
    const steering = inbox.nextStep.map((entry) => entry?.id);
    if (![...queued, ...steering].every((key) => typeof key === "string" && key.length))
      return null;
    sessions.push({
      id,
      count: queued.length + steering.length,
      signature: createHash("sha256")
        .update(JSON.stringify([queued, steering]))
        .digest("hex"),
    });
  }
  return sessions;
}
