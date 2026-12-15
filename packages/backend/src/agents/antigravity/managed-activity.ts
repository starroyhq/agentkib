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
import { activityIdentifier, type AntigravityActivityHistory } from "./activity-evidence";
import { isRecord, textUpdate } from "./antigravity-frame-value";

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

type ApprovalDecision = { toolId: string; sent: boolean; firstNativeAt?: number };
type Tool = { rank: number; fresh: boolean; described: boolean };

function toolRank(status: unknown) {
  switch (status) {
    case "pending":
      return 1;
    case "in_progress":
      return 2;
    case "completed":
    case "failed":
      return 3;
    default:
      return 0;
  }
}

function toolIsDescribed(tool: Record<string, unknown>) {
  return [tool.title, tool.name, tool.kind].some((part) => typeof part === "string" && part.trim());
}

/** One newly written ACP prompt. The host request ID remains unique across attachments. */
export class AntigravityPromptActivity {
  #opened = false;
  readonly #decisions = new Map<string, ApprovalDecision>();
  readonly #waiting = new Map<string, string>();
  readonly #tools = new Map<string, Tool>();
  readonly #echo: ReturnType<typeof trackAcpWorkerReportPrompt> | undefined;
  #echoId?: string;
  #firstAnonymousReply: boolean;

  constructor(
    private readonly turnId: string,
    input: string | undefined,
    private readonly history: AntigravityActivityHistory,
    private readonly record: AntigravityActivityWriter,
  ) {
    this.#echo = input ? trackAcpWorkerReportPrompt(input) : undefined;
    this.#firstAnonymousReply = history.beginPrompt();
  }

  observeUpdate(update: Record<string, unknown>) {
    const id = activityIdentifier(update.messageId);
    switch (update.sessionUpdate) {
      case "user_message_chunk": {
        if (!id) return;
        const freshness = this.history.observe("user", id);
        if (this.#opened || (freshness !== "new" && id !== this.#echoId)) return;
        this.#echoId ??= id;
        this.#echo?.observe(update);
        if (this.#echo?.match()) this.#open(Date.now());
        return;
      }
      case "agent_message_chunk": {
        // Empty updates cannot open a prompt, but their IDs can reappear in replay.
        const fresh = id
          ? this.history.observe("assistant", id) === "new"
          : this.#firstAnonymousReply && update.messageId === undefined;
        if (!fresh || !textUpdate(update)?.trim()) return;
        if (!id) this.#firstAnonymousReply = false;
        const at = Date.now();
        this.#open(at);
        this.#observeDecision(at);
        return;
      }
      case "tool_call":
      case "tool_call_update":
        this.#observeTool(update);
        return;
    }
  }

  #observeTool(update: Record<string, unknown>) {
    const id = activityIdentifier(update.toolCallId);
    if (!id) return;
    let tool = this.#tools.get(id);
    if (!tool && update.sessionUpdate === "tool_call") {
      const freshness = this.history.observe("tool", id);
      if (freshness === "seen") return;
      tool = { rank: 0, fresh: freshness === "new", described: false };
      this.#tools.set(id, tool);
    }
    if (!tool) return;
    if (update.sessionUpdate === "tool_call" && toolIsDescribed(update)) tool.described = true;
    const rank = toolRank(update.status);
    if (rank <= tool.rank || !tool.described) return;
    tool.rank = rank;
    const at = Date.now();
    if (tool.fresh) this.#open(at);
    this.#observeDecision(at, id);
  }

  waitingForApproval(id: string, toolCall: unknown) {
    if (!isRecord(toolCall)) return;
    const toolId = activityIdentifier(toolCall.toolCallId);
    const tool = toolId && this.#tools.get(toolId);
    if (!toolId || !tool) return;
    const rank = toolRank(toolCall.status);
    if (
      !(tool.described && tool.rank > 0 && tool.rank < 3) &&
      !(toolIsDescribed(toolCall) && rank > 0 && rank < 3 && tool.rank < 3)
    )
      return;
    this.#waiting.set(id, toolId);
    const at = Date.now();
    this.#open(at);
    this.#recordApproval("requested", id, at);
  }

  cancelDecision(id: string) {
    this.#waiting.delete(id);
    this.#decisions.delete(id);
  }

  sendDecision(id: string): ((sent: boolean) => void) | undefined {
    const toolId = this.#waiting.get(id);
    if (!toolId) return;
    const decision: ApprovalDecision = { toolId, sent: false };
    this.#decisions.set(id, decision);
    return (sent) => {
      if (this.#decisions.get(id) !== decision) return;
      if (!sent) this.#decisions.delete(id);
      else {
        this.#waiting.delete(id);
        decision.sent = true;
        this.#confirmDecision(id, decision);
      }
    };
  }

  terminal(outcome: "completed" | "failed" | "stopped", provesStart: boolean) {
    if (!this.#opened && !provesStart) return;
    this.record({ kind: outcome, turnId: this.turnId }, Date.now());
  }

  discard() {
    this.#waiting.clear();
    this.#decisions.clear();
  }

  #open(at: number) {
    if (this.#opened) return;
    this.#opened = true;
    this.record({ kind: "opened", turnId: this.turnId }, at);
  }

  #observeDecision(at: number, toolId?: string) {
    const pending = [...this.#decisions].filter(
      ([, decision]) => !toolId || toolId === decision.toolId,
    );
    if (pending.length !== 1) return;
    const [id, decision] = pending[0];
    // A fresh reply can prove a single open decision only when no other card still
    // blocks the turn. A direct tool transition can identify its own card.
    if (
      [...this.#waiting].some(([waiting, tool]) => waiting !== id && (!toolId || tool === toolId))
    )
      return;
    decision.firstNativeAt ??= at;
    this.#confirmDecision(id, decision);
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
