import { createHash } from "node:crypto";
import { stringifyAcpJson } from "../../acp-json";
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

type Operation = Partial<Record<"title" | "name" | "kind" | "input", string>>;
type Tool = { rank: number; fresh: boolean; operation: Operation };
type WaitingApproval = { toolId: string; qualified: boolean };
type ApprovalDecision = {
  toolId: string;
  sent: boolean;
  inputBoundary: number;
  firstNativeAt?: number;
};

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

function toolOperation(tool: Record<string, unknown>): Operation {
  const operation: Operation = {};
  for (const key of ["title", "name", "kind"] as const) {
    const value = tool[key];
    if (typeof value === "string" && value.trim() && Buffer.byteLength(value) <= 16_384)
      operation[key] = value.trim();
  }
  const input = tool.rawInput ?? tool.args;
  if (input !== undefined && input !== null)
    operation.input = createHash("sha256").update(stringifyAcpJson(input)).digest("hex");
  return operation;
}

function compatibleOperation(known: Operation, observed: Operation, requireMatch = false) {
  let matched = false;
  for (const key of ["name", "title", "kind", "input"] as const) {
    if (!known[key] || !observed[key]) continue;
    if (known[key] !== observed[key]) return false;
    if (key !== "kind") matched = true;
  }
  return !requireMatch || matched;
}

/** One newly written ACP prompt. The host request ID remains unique across attachments. */
export class AntigravityPromptActivity {
  #opened = false;
  readonly #decisions = new Map<string, ApprovalDecision>();
  readonly #waiting = new Map<string, WaitingApproval>();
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

  observeUpdate(update: Record<string, unknown>, inputPosition?: number) {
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
        // Remember the first meaningful chunk, not an empty placeholder for the same ID.
        if (!textUpdate(update)?.trim()) return;
        const fresh = id
          ? this.history.observe("assistant", id) === "new"
          : this.#firstAnonymousReply && update.messageId === undefined;
        if (fresh) {
          this.#firstAnonymousReply = false;
          this.#open(Date.now());
        }
        return;
      }
      case "tool_call":
      case "tool_call_update":
        this.#observeTool(update, inputPosition);
        return;
    }
  }

  #observeTool(update: Record<string, unknown>, inputPosition?: number) {
    const id = activityIdentifier(update.toolCallId);
    if (!id) return;
    const operation = toolOperation(update);
    let tool = this.#tools.get(id);
    if (!tool && update.sessionUpdate === "tool_call") {
      const freshness = this.history.observe("tool", id);
      if (freshness === "seen") return;
      tool = { rank: 0, fresh: freshness === "new", operation };
      this.#tools.set(id, tool);
    }
    if (!tool || !compatibleOperation(tool.operation, operation)) return;
    tool.operation = { ...tool.operation, ...operation };
    const rank = toolRank(update.status);
    if (rank <= tool.rank) return;
    tool.rank = rank;
    const at = Date.now();
    if (tool.fresh && Object.keys(tool.operation).length > 0) this.#open(at);
    if (rank >= 2 && inputPosition !== undefined) this.#observeDecision(at, id, inputPosition);
  }

  waitingForApproval(id: string, toolCall: unknown) {
    if (!isRecord(toolCall)) return;
    const toolId = activityIdentifier(toolCall.toolCallId);
    const tool = toolId ? this.#tools.get(toolId) : undefined;
    if (!toolId) return;
    const operation = toolOperation(toolCall);
    const rank = Math.max(tool?.rank ?? 0, toolRank(toolCall.status));
    const qualified = Boolean(
      tool && rank < 3 && compatibleOperation(tool.operation, operation, true),
    );
    this.#waiting.set(id, { toolId, qualified });
    if (!tool || !qualified) return;
    tool.operation = { ...tool.operation, ...operation };
    tool.rank = rank;
    const at = Date.now();
    this.#open(at);
    this.#recordApproval("requested", id, at);
  }

  cancelDecision(id: string) {
    this.#waiting.delete(id);
    this.#decisions.delete(id);
  }

  sendDecision(id: string, inputBoundary: number): ((sent: boolean) => void) | undefined {
    const approval = this.#waiting.get(id);
    if (!approval) return;
    if (!approval.qualified) {
      return (sent) => {
        if (sent) this.#waiting.delete(id);
      };
    }
    const decision: ApprovalDecision = { toolId: approval.toolId, inputBoundary, sent: false };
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

  #observeDecision(at: number, toolId: string, inputPosition: number) {
    const pending = [...this.#decisions].filter(([, decision]) => toolId === decision.toolId);
    if (pending.length !== 1) return;
    const [id, decision] = pending[0];
    // No ACP link to an approval exists on text or on an update shared by two cards.
    if (
      inputPosition < decision.inputBoundary ||
      [...this.#waiting].some(([waiting, approval]) => waiting !== id && approval.toolId === toolId)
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
