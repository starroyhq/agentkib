import { createHash } from "node:crypto";
import { z } from "zod";
import {
  clearManagedUsageLimitIfCurrent,
  readManagedUsageLimit,
  saveManagedUsageLimit,
} from "../../managed-ledger";
import type { UsageLimitView } from "../../usage-limit";
import type { AntigravityTarget } from "./session-target";
import type { AntigravityLimitKind } from "./antigravity-turn-failure";
import { AcpUndispatchedError } from "./antigravity-acp";

const recordSchema = z.object({
  agent: z.literal("antigravity"),
  version: z.literal(1),
  target: z.string().regex(/^[a-f0-9]{64}$/),
  requestId: z.string().min(1).max(256),
  kind: z.enum(["quota", "credits"]),
  continueAt: z.null(),
});
type LimitRecord = z.infer<typeof recordSchema>;
type LimitTarget = Pick<AntigravityTarget, "nativeId" | "workspaceId" | "binding">;
type State = LimitRecord | "unverified" | null;
export type AntigravityPromptTerminal = {
  requestId: string;
  outcome: AntigravityLimitKind | "completed";
  retryOf?: string;
};

function targetKey({ nativeId, workspaceId, binding }: LimitTarget): string {
  return createHash("sha256")
    .update(
      JSON.stringify([nativeId, workspaceId, binding?.hostId, binding?.slotId, binding?.createdAt]),
    )
    .digest("hex");
}

function antigravityLimitNotice(state: State): UsageLimitView | null {
  if (!state || state === "unverified") return null;
  return {
    agent: state.agent,
    kind: state.kind,
    resetsAt: null,
    scope: null,
    message: "Antigravity reported a usage limit.",
    continueAt: null,
    manual: "reset-unknown",
    autoContinues: 0,
  };
}

/** The stored marker carries evidence of a restriction, never an entitlement to submit. */
export class AntigravityUsageLimits {
  #unsaved = new Map<string, { limit: LimitRecord; previous?: Record<string, unknown> }>();

  constructor(private readonly dataDir: string) {}

  #read(sessionId: string, target: LimitTarget): State {
    try {
      const unsaved = this.#unsaved.get(sessionId)?.limit;
      const row = unsaved ?? readManagedUsageLimit(this.dataDir, sessionId, true)?.limit;
      if (!row) return null;
      const parsed = recordSchema.safeParse(row);
      return parsed.success && parsed.data.target === targetKey(target)
        ? parsed.data
        : "unverified";
    } catch {
      return "unverified";
    }
  }

  project(sessionId: string, target: LimitTarget, live: Record<string, unknown>) {
    const state = this.#read(sessionId, target);
    if (state === "unverified")
      return {
        ...live,
        sendEnabled: false,
        usageLimitPending: true,
        reason: live.reason ?? "session-unavailable",
      };
    return {
      ...live,
      usageLimit: antigravityLimitNotice(state),
      reason:
        state && live.status === "idle"
          ? (live.reason ?? "antigravity-usage-limited")
          : live.reason,
    };
  }

  sendGuard(sessionId: string, target: LimitTarget, personal: () => boolean) {
    const initial = this.#read(sessionId, target);
    if (initial === "unverified") throw new AcpUndispatchedError("session-unavailable");
    const verify = () => {
      const current = this.#read(sessionId, target);
      if (current === "unverified") throw new AcpUndispatchedError("session-unavailable");
      if (current?.requestId !== initial?.requestId || (current && !personal()))
        throw new AcpUndispatchedError("antigravity-usage-limited");
    };
    verify();
    return { verify, retryOf: initial?.requestId };
  }

  forget(sessionId: string): void {
    this.#unsaved.delete(sessionId);
    try {
      const stored = readManagedUsageLimit(this.dataDir, sessionId, true)?.limit;
      if (stored?.agent === "antigravity")
        clearManagedUsageLimitIfCurrent(this.dataDir, sessionId, stored);
    } catch {
      console.warn("Antigravity usage hold cleanup is pending for a retired binding");
    }
  }

  terminal(
    sessionId: string,
    target: LimitTarget,
    { requestId, outcome, retryOf }: AntigravityPromptTerminal,
  ): void {
    if (outcome === "completed") {
      const current = this.#read(sessionId, target);
      if (!retryOf || !current || current === "unverified" || current.requestId !== retryOf) return;
      try {
        const stored = readManagedUsageLimit(this.dataDir, sessionId, true)?.limit;
        if (stored) {
          const unsaved = this.#unsaved.get(sessionId);
          const expected = unsaved ? unsaved.previous : current;
          if (!expected || !clearManagedUsageLimitIfCurrent(this.dataDir, sessionId, expected))
            return;
        }
        this.#unsaved.delete(sessionId);
      } catch {
        // A successful prompt cannot clear the in-memory restriction until the clear is durable.
      }
      return;
    }
    const next = {
      agent: "antigravity",
      version: 1,
      target: targetKey(target),
      requestId,
      kind: outcome,
      continueAt: null,
    } as const;
    const pending: { limit: LimitRecord; previous?: Record<string, unknown> } = { limit: next };
    this.#unsaved.set(sessionId, pending);
    try {
      pending.previous = readManagedUsageLimit(this.dataDir, sessionId, true)?.limit;
      saveManagedUsageLimit(this.dataDir, sessionId, next, Date.now(), "no-wait");
      this.#unsaved.delete(sessionId);
    } catch {
      console.warn(
        "Antigravity usage hold could not be persisted; automatic sending remains blocked",
      );
    }
  }
}
