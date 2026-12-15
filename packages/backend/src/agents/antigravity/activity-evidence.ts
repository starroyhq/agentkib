const MAX_ACTIVITY_IDENTITIES = 4_096;

type Update = Record<string, unknown>;
type IdentityKind = "user" | "assistant" | "tool";

export function activityIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && Buffer.byteLength(value) <= 256
    ? value
    : undefined;
}

function identityKind(update: Update): IdentityKind | undefined {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return "assistant";
    case "user_message_chunk":
      return "user";
    case "tool_call":
    case "tool_call_update":
      return "tool";
  }
}

/** Old identities belong to the shared storage slot, not to the current process or render cache. */
export class AntigravityActivityHistory {
  readonly #seen = new Set<string>();
  #overflow = false;
  #hasBaseline: boolean;

  constructor(private firstPrompt: boolean) {
    this.#hasBaseline = firstPrompt;
  }

  beginPrompt() {
    const first = this.firstPrompt;
    this.firstPrompt = false;
    return first;
  }

  observe(kind: IdentityKind, id: string): "seen" | "new" | "unproven" {
    const key = JSON.stringify([kind, id]);
    if (this.#seen.has(key)) return "seen";
    if (this.#seen.size < MAX_ACTIVITY_IDENTITIES) this.#seen.add(key);
    else this.#overflow = true;
    return this.#hasBaseline && !this.#overflow ? "new" : "unproven";
  }

  observeHistoricalUpdate(update: Update): "identified" | "unidentified" | undefined {
    const kind = identityKind(update);
    if (!kind) return;
    const id = activityIdentifier(kind === "tool" ? update.toolCallId : update.messageId);
    if (id) {
      this.observe(kind, id);
      return "identified";
    }
    this.#hasBaseline = false;
    return "unidentified";
  }

  observeReplay(updates: readonly Update[]) {
    let hasEvidence = false;
    let complete = true;
    for (const update of updates) {
      const observation = this.observeHistoricalUpdate(update);
      if (observation === "identified") hasEvidence = true;
      if (observation === "unidentified") complete = false;
    }
    // Shared session/load rejects undecodable or oversized input before reaching here.
    // A successful empty or unidentified replay does not establish identity coverage.
    if (complete && hasEvidence) this.#hasBaseline = true;
  }
}
