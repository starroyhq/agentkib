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

const nonIdentityUpdates = new Set([
  "agent_thought_chunk",
  "available_commands_update",
  "compaction_summary_chunk",
  "compaction_update",
  "config_option_update",
  "current_mode_update",
  "plan",
  "session_info_update",
  "usage_update",
]);

/** Old identities survive transport changes within the original shared binding. */
export class AntigravityActivityHistory {
  readonly #seen = new Set<string>();
  #hasBaseline: boolean;

  constructor(private firstPrompt: boolean) {
    this.#hasBaseline = firstPrompt;
  }

  beginPrompt() {
    const anonymous = this.firstPrompt && this.#hasBaseline && this.#seen.size === 0;
    this.firstPrompt = false;
    return anonymous;
  }

  freshness(kind: IdentityKind, id: string): "seen" | "new" | "unproven" {
    if (this.#seen.has(JSON.stringify([kind, id]))) return "seen";
    return this.#hasBaseline && this.#seen.size < MAX_ACTIVITY_IDENTITIES ? "new" : "unproven";
  }

  observe(kind: IdentityKind, id: string) {
    const freshness = this.freshness(kind, id);
    if (this.#seen.size < MAX_ACTIVITY_IDENTITIES) this.#seen.add(JSON.stringify([kind, id]));
    return freshness;
  }

  observeHistoricalUpdate(update: Update): "identified" | "unidentified" | undefined {
    const kind = identityKind(update);
    if (kind) {
      const id = activityIdentifier(kind === "tool" ? update.toolCallId : update.messageId);
      if (id) {
        this.observe(kind, id);
        return "identified";
      }
    } else if (
      typeof update.sessionUpdate === "string" &&
      nonIdentityUpdates.has(update.sessionUpdate)
    ) {
      return;
    }
    this.#hasBaseline = false;
    return "unidentified";
  }

  beginReplay() {
    // An interrupted replay still proves that every identified frame already seen is old.
    // Only the completed scan can establish that an absent identity is new.
    this.#hasBaseline = false;
    this.firstPrompt = false;
    let hasEvidence = false;
    let complete = true;
    return {
      observe: (update: Update) => {
        const observation = this.observeHistoricalUpdate(update);
        if (observation === "identified") hasEvidence = true;
        if (observation === "unidentified") complete = false;
      },
      confirmComplete: () => {
        if (complete && hasEvidence && this.#seen.size < MAX_ACTIVITY_IDENTITIES)
          this.#hasBaseline = true;
      },
    };
  }
}
