import { trackAcpWorkerReportPrompt } from "../../acp-worker-report-prompt";
import type { ActivityEvent } from "../../sessions/activity-facts";
import { antigravityActivityOwner } from "../../sessions/activity-identities";
import { recordManagedActivity } from "../../sessions/activity-ledger";
import {
  managedBindingHostId,
  readManagedBindingFrom,
  type ManagedBinding,
} from "../../sessions/managed-bindings";
import {
  sharedSlotLeaseMatches,
  type SharedSlotLeaseHandle,
} from "../../sessions/shared-slot-leases";
import type { BackendStore } from "../../store";
import { bindingWorkspace } from "./binding-catalog";

export type AntigravityActivityWriter = (event: ActivityEvent, atMs: number) => void;

export function antigravityActivityWriter(
  host: { dataDir: string; store: BackendStore; activityChanged?(sessionId: string): void },
  binding: ManagedBinding,
  lease: SharedSlotLeaseHandle,
  current: () => boolean,
): AntigravityActivityWriter {
  const owner = antigravityActivityOwner(binding);
  return (event, atMs) => {
    try {
      const salt = host.store.sessions.identitySalt();
      if (managedBindingHostId(salt) !== binding.hostId) return;
      const changed = recordManagedActivity(
        host.dataDir,
        salt,
        owner,
        { event, clock: { atMs, precisionMs: 1, source: "observed" } },
        (database) => {
          if (!current() || host.store.sessions.identitySalt() !== salt) return false;
          const live = readManagedBindingFrom(database, binding);
          return (
            live.status === "active" &&
            antigravityActivityOwner(live.binding).generation === owner.generation &&
            live.binding.workspaceId === binding.workspaceId &&
            bindingWorkspace(host.store.workspaces, live.binding) !== undefined &&
            sharedSlotLeaseMatches(database, lease)
          );
        },
      );
      if (changed) host.activityChanged?.(binding.sessionId);
    } catch {
      // Catalog activity and its notification cannot change the native turn or its receipt.
    }
  };
}

type ApprovalDecision = { sent: boolean; firstNativeAt?: number };

/** One newly written ACP prompt. The host request ID remains unique across attachments. */
export class AntigravityPromptActivity {
  #opened = false;
  readonly #decisions = new Map<string, ApprovalDecision>();
  readonly #oldMessages = new Set<string>();
  readonly #echo: ReturnType<typeof trackAcpWorkerReportPrompt> | undefined;

  constructor(
    private readonly turnId: string,
    input: string | undefined,
    alreadyObserved: (messageId: string) => boolean,
    private readonly record: AntigravityActivityWriter,
  ) {
    this.#echo = input ? trackAcpWorkerReportPrompt(input, alreadyObserved) : undefined;
  }

  beforeUpdate(update: Record<string, unknown>, previousTurn: boolean) {
    if (previousTurn && typeof update.messageId === "string")
      this.#oldMessages.add(update.messageId);
    if (!this.#opened && !this.#oldMessage(update)) this.#echo?.observe(update);
  }

  observeUpdate(update: Record<string, unknown>, progressed: boolean) {
    if (this.#oldMessage(update)) return;
    const newProgress =
      progressed &&
      ["agent_message_chunk", "tool_call", "tool_call_update"].includes(
        String(update.sessionUpdate),
      );
    if (newProgress) {
      const at = Date.now();
      this.#open(at);
      this.#observeDecisions(at);
    } else if (!this.#opened && this.#echo?.match()) this.#open(Date.now());
  }

  waitingForApproval(id: string) {
    const at = Date.now();
    this.#open(at);
    this.#recordApproval("requested", id, at);
  }

  sendDecision(id: string): (sent: boolean) => void {
    const decision: ApprovalDecision = { sent: false };
    this.#decisions.set(id, decision);
    return (sent) => {
      if (this.#decisions.get(id) !== decision) return;
      if (!sent) this.#decisions.delete(id);
      else {
        decision.sent = true;
        this.#confirmDecision(id, decision);
      }
    };
  }

  terminal(
    outcome: "completed" | "failed" | "stopped",
    provesStart: boolean,
    provesDecision: boolean,
  ) {
    if (!this.#opened && !provesStart) return;
    const at = Date.now();
    if (provesDecision) this.#observeDecisions(at);
    this.record({ kind: outcome, turnId: this.turnId }, at);
    this.discard();
  }

  discard() {
    this.#decisions.clear();
  }

  #oldMessage(update: Record<string, unknown>): boolean {
    return typeof update.messageId === "string" && this.#oldMessages.has(update.messageId);
  }

  #open(at: number) {
    if (this.#opened) return;
    this.#opened = true;
    this.record({ kind: "opened", turnId: this.turnId }, at);
  }

  #observeDecisions(at: number) {
    for (const [id, decision] of this.#decisions) {
      decision.firstNativeAt ??= at;
      this.#confirmDecision(id, decision);
    }
  }

  #confirmDecision(id: string, decision: ApprovalDecision) {
    if (!decision.sent || decision.firstNativeAt === undefined) return;
    this.#decisions.delete(id);
    this.#recordApproval("answered", id, decision.firstNativeAt);
  }

  #recordApproval(stage: "requested" | "answered", id: string, at: number) {
    this.record(
      { kind: "approval", turnId: this.turnId, interactionId: JSON.stringify([stage, id]) },
      at,
    );
  }
}
