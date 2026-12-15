import { frameOrigin } from "./claude-frame-policy";
import { claudeApiBlockIndex, claudeApiMessageId } from "./claude-block-identity";
import { claudeToolDetail } from "../../conversation-tools";
import { truncateUtf8 } from "../../session-event-values";
import type { ConversationEvent } from "../../session-events";
import { activityTitle, firstActivitySentence } from "../../session-activity-evidence";
import { resolveEventClock, type EventClock } from "../../sessions/event-clock";
import { timestamp } from "../../timestamps";

type Json = Record<string, unknown>;
export type ClaudeSubagentStatus =
  | "starting"
  | "running"
  | "waiting-input"
  | "waiting-approval"
  | "completed"
  | "failed"
  | "stopped"
  | "unknown";

/** Internal observation. Native IDs are identifiers, never file paths or authority to read one. */
export interface ClaudeSubagentSnapshot {
  id: string;
  spawnToolId: string;
  parentId?: string;
  name: string;
  agent: "claude-code";
  status: ClaudeSubagentStatus;
  updatedAt: string;
  readable: boolean;
  nativeAgentId?: string;
  taskId?: string;
  truncated?: boolean;
}

// Keep evidence with the bounded item so eviction and checkpoint restore include it.
interface ObservedItem {
  event: ConversationEvent & { ephemeral?: true };
  clock?: EventClock;
  messageId?: string;
  index?: number;
  nativeId?: string;
}
interface Observation {
  summary: ClaudeSubagentSnapshot;
  background: boolean;
  items: ObservedItem[];
  streamId?: string;
  streamMessageId?: string;
  serial: number;
}
const MAX_AGENTS = 128;
const MAX_ITEMS = 128;
const MAX_BYTES = 2 * 1024 * 1024;
const record = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const identifier = (value: unknown): string | undefined =>
  typeof value === "string" && /^[A-Za-z0-9_:-]{1,256}$/.test(value) ? value : undefined;
const nativeIdentifier = (value: unknown): string | undefined =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
const active = (status: ClaudeSubagentStatus) =>
  ["starting", "running", "waiting-input", "waiting-approval"].includes(status);
function status(value: unknown): ClaudeSubagentStatus | undefined {
  switch (value) {
    case "pending":
    case "starting":
      return "starting";
    case "running":
      return "running";
    case "waiting-input":
      return "waiting-input";
    case "waiting-approval":
      return "waiting-approval";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "killed":
    case "stopped":
      return "stopped";
    default:
      return undefined;
  }
}
function assistantMessageId(message: unknown): string | undefined {
  if (
    record(message) &&
    (message.role === undefined || message.role === "assistant") &&
    message.model !== "<synthetic>" &&
    claudeApiMessageId(message.id)
  )
    return message.id;
}
function rowClock(frame: Json, now: number): EventClock | undefined {
  // A stream envelope dates the delta, not the message. Only a complete row has a
  // native message timestamp, and an untimed replay is not a fresh observation.
  const value = frame.timestamp;
  const iso =
    frame.type !== "stream_event" && typeof value === "string" && /^\d{4}-/.test(value)
      ? timestamp(value, true)
      : null;
  const native = iso
    ? ({ atMs: Date.parse(iso), precisionMs: 1, source: "native" } as const)
    : undefined;
  return (
    resolveEventClock(undefined, native, now) ??
    (frame.isReplay === true ? undefined : { atMs: now, precisionMs: 1, source: "observed" })
  );
}

/** A bounded read-only projection, deliberately separate from the parent turn's control state. */
export class ClaudeSubagentState {
  #bytes = 0;
  #agents = new Map<string, Observation>();
  #tasks = new Map<string, string>();
  #tools = new Map<string, string>();
  #requests = new Map<string, { owner: string; status: "waiting-input" | "waiting-approval" }>();

  constructor(private readonly onMissingSpawner?: () => void) {}

  checkpoint() {
    return structuredClone({
      agents: this.#agents,
      tasks: this.#tasks,
      tools: this.#tools,
      requests: this.#requests,
      bytes: this.#bytes,
    });
  }
  restore(value: ReturnType<ClaudeSubagentState["checkpoint"]>): void {
    const copy = structuredClone(value);
    this.#agents = copy.agents;
    this.#tasks = copy.tasks;
    this.#tools = copy.tools;
    this.#requests = copy.requests;
    this.#bytes = copy.bytes;
  }
  snapshot(): ClaudeSubagentSnapshot[] {
    return [...this.#agents.values()].map(({ summary, items }) => ({
      ...summary,
      readable: !!summary.nativeAgentId || items.length > 0,
    }));
  }
  events(id: string): ConversationEvent[] | null {
    const row = this.#agents.get(id);
    return row ? structuredClone(row.items.map(({ event }) => event)) : null;
  }

  /** A confirmed stop kills the owned process tree; other losses only make liveness unknown. */
  unavailable(stopped = false): void {
    for (const row of this.#agents.values())
      if (active(row.summary.status)) this.#change(row, stopped ? "stopped" : "unknown");
    this.#requests.clear();
  }
  resolve(request: unknown): void {
    if (typeof request !== "string") return;
    const pending = this.#requests.get(request);
    if (!pending) return;
    this.#requests.delete(request);
    const row = this.#agents.get(pending.owner);
    if (!row || !active(row.summary.status)) return;
    const remaining = [...this.#requests.values()].filter((entry) => entry.owner === pending.owner);
    this.#change(
      row,
      remaining.some((entry) => entry.status === "waiting-input")
        ? "waiting-input"
        : remaining.length
          ? "waiting-approval"
          : "running",
    );
  }

  observe(frame: Json, mainActive: boolean): void {
    const origin = frameOrigin(frame);
    if (origin.kind === "unattributed") return;
    const owner = origin.kind === "subagent" ? this.#agents.get(origin.spawner) : undefined;
    if (origin.kind === "subagent" && !owner) {
      this.onMissingSpawner?.();
      return;
    }
    if (frame.type === "assistant" || frame.type === "user") {
      const message = record(frame.message) ? frame.message : {};
      const blocks = Array.isArray(message.content) ? message.content.filter(record) : [];
      if (frame.type === "assistant") {
        for (const block of blocks) {
          if (block.type !== "tool_use") continue;
          const id = identifier(block.id);
          if (!id) continue;
          if (owner && this.#tools.size < 4096) this.#tools.set(id, owner.summary.id);
          if (
            ["Agent", "Task"].includes(String(block.name)) &&
            (owner || (origin.kind === "main" && mainActive))
          )
            this.#spawn(id, record(block.input) ? block.input : {}, owner);
        }
      } else {
        for (const block of blocks) {
          if (block.type !== "tool_result") continue;
          const spawned = this.#agents.get(String(block.tool_use_id));
          if (!spawned) continue;
          if (spawned.summary.parentId !== owner?.summary.id) continue;
          // Like the parent tool projection, sibling results cannot share one unlabelled payload.
          const soleResult = blocks.filter((entry) => entry.type === "tool_result").length === 1;
          const result =
            soleResult && record(frame.tool_use_result)
              ? frame.tool_use_result
              : soleResult && record(frame.toolUseResult)
                ? frame.toolUseResult
                : {};
          spawned.background ||= result.isAsync === true || result.status === "async_launched";
          this.#bindNative(spawned, result.agentId ?? result.agent_id);
          const terminal = status(result.status);
          if (block.is_error === true) this.#change(spawned, "failed");
          else if (terminal) this.#change(spawned, terminal);
          // A background Agent returns a dispatch receipt before the child finishes.
          else if (!spawned.background) this.#change(spawned, "completed");
        }
      }
      if (owner) this.#message(owner, frame, message);
      return;
    }
    if (frame.type === "stream_event" && owner) {
      const event = record(frame.event) ? frame.event : {};
      if (event.type === "message_start" || event.type === "message_stop") {
        owner.streamId = undefined;
        owner.streamMessageId =
          event.type === "message_start" ? assistantMessageId(event.message) : undefined;
        return;
      }
      if (
        event.type === "content_block_start" &&
        record(event.content_block) &&
        event.content_block.type === "tool_use"
      ) {
        const block = event.content_block;
        const id = identifier(block.id);
        if (id && this.#tools.size < 4096) this.#tools.set(id, owner.summary.id);
        if (id && ["Agent", "Task"].includes(String(block.name)))
          this.#spawn(id, record(block.input) ? block.input : {}, owner);
      }
      const delta = record(event.delta) ? event.delta : {};
      const block = record(event.content_block) ? event.content_block : {};
      const text =
        event.type === "content_block_delta" &&
        delta.type === "text_delta" &&
        typeof delta.text === "string"
          ? delta.text
          : event.type === "content_block_start" &&
              block.type === "text" &&
              typeof block.text === "string"
            ? block.text
            : "";
      if (text) {
        const index = claudeApiBlockIndex(event.index) ? event.index : undefined;
        const messageId = owner.streamMessageId;
        const previous = owner.items.find(
          (item) =>
            item.event.kind === "agent-message" &&
            item.index === index &&
            (messageId && index !== undefined
              ? item.messageId === messageId
              : item.event.id === owner.streamId),
        );
        if (previous && !previous.event.ephemeral) return;
        owner.streamId = previous?.event.id ?? `sub:${owner.summary.id}:stream:${++owner.serial}`;
        const content = (previous?.event.content ?? "") + text;
        this.#put(
          owner,
          {
            event: { ...this.#event(owner.streamId, "agent-message", content), ephemeral: true },
            clock: rowClock(frame, Date.now()),
            messageId,
            index,
          },
          previous,
        );
        if (active(owner.summary.status) && !owner.summary.status.startsWith("waiting"))
          this.#change(owner, "running");
      }
      return;
    }
    if (frame.type === "control_request" && record(frame.request)) {
      const request = frame.request;
      if (request.subtype !== "can_use_tool") return;
      const toolOwner = this.#tools.get(String(request.tool_use_id));
      const nativeId = nativeIdentifier(request.agent_id);
      const row = toolOwner
        ? this.#agents.get(toolOwner)
        : nativeId
          ? [...this.#agents.values()].find((entry) => entry.summary.nativeAgentId === nativeId)
          : undefined;
      const requestId = identifier(frame.request_id);
      if (!row || !requestId || this.#requests.size >= 64) return;
      this.#bindNative(row, nativeId);
      const waiting =
        request.tool_name === "AskUserQuestion" ? "waiting-input" : "waiting-approval";
      this.#requests.set(requestId, { owner: row.summary.id, status: waiting });
      this.#change(row, waiting);
      return;
    }
    if (frame.type === "control_cancel_request") {
      this.resolve(frame.request_id);
      return;
    }
    if (frame.type !== "system") return;
    if (frame.subtype === "task_started" && frame.task_type === "local_agent") {
      const task = identifier(frame.task_id),
        tool = identifier(frame.tool_use_id);
      const row = tool ? this.#agents.get(tool) : undefined;
      if (!row || !task || (this.#tasks.has(task) && this.#tasks.get(task) !== tool)) return;
      if (row.summary.taskId && row.summary.taskId !== task) return;
      this.#tasks.set(task, tool!);
      row.summary.taskId = task;
      row.background ||= frame.is_backgrounded === true;
      this.#bindNative(row, frame.agent_id ?? frame.agentId);
      this.#change(row, "running");
    } else if (frame.subtype === "task_updated" || frame.subtype === "task_notification") {
      if (frame.task_type !== undefined && frame.task_type !== "local_agent") return;
      const task = identifier(frame.task_id),
        tool = task ? this.#tasks.get(task) : undefined;
      const row = tool ? this.#agents.get(tool) : undefined;
      if (!row || (frame.tool_use_id !== undefined && frame.tool_use_id !== tool)) return;
      const patch = record(frame.patch) ? frame.patch : {};
      const next = status(frame.subtype === "task_notification" ? frame.status : patch.status);
      row.background ||= patch.is_backgrounded === true;
      if (next) this.#change(row, next);
    } else if (frame.subtype === "background_tasks_changed" && Array.isArray(frame.tasks)) {
      const present = new Set<string>();
      for (const entry of frame.tasks) {
        if (!record(entry) || entry.task_type !== "local_agent") continue;
        const tool = this.#tasks.get(String(entry.task_id));
        const row = tool ? this.#agents.get(tool) : undefined;
        if (!row) continue;
        present.add(row.summary.id);
        row.background = true;
        if (active(row.summary.status)) this.#change(row, "running");
      }
      for (const row of this.#agents.values())
        if (
          row.background &&
          ["starting", "running"].includes(row.summary.status) &&
          !present.has(row.summary.id)
        )
          this.#change(row, "unknown");
    }
  }

  #spawn(id: string, input: Json, parent?: Observation): void {
    let row = this.#agents.get(id);
    if (!row) {
      if (this.#agents.size >= MAX_AGENTS) {
        // A long conversation must still show new work after the retained completed window fills.
        // Keep any node that still anchors a retained descendant's identity.
        const retired = [...this.#agents.values()].find(
          (entry) =>
            ["completed", "failed", "stopped"].includes(entry.summary.status) &&
            ![...this.#agents.values()].some(
              (child) => child.summary.parentId === entry.summary.id,
            ),
        );
        if (!retired) return;
        this.#agents.delete(retired.summary.id);
        this.#bytes -= retired.items.reduce(
          (sum, item) => sum + Buffer.byteLength(JSON.stringify(item)),
          0,
        );
        for (const [tool, owner] of this.#tools)
          if (owner === retired.summary.id) this.#tools.delete(tool);
        for (const [task, owner] of this.#tasks)
          if (owner === retired.summary.id) this.#tasks.delete(task);
        for (const [request, pending] of this.#requests)
          if (pending.owner === retired.summary.id) this.#requests.delete(request);
      }
      row = {
        summary: {
          id,
          spawnToolId: id,
          ...(parent ? { parentId: parent.summary.id } : {}),
          name: "",
          agent: "claude-code",
          status: "starting",
          updatedAt: new Date().toISOString(),
          readable: false,
        },
        background: false,
        items: [],
        serial: 0,
      };
      this.#agents.set(id, row);
    }
    const title =
      activityTitle(input.description) ||
      activityTitle(input.subagent_type) ||
      firstActivitySentence(input.prompt);
    if (title) row.summary.name = title;
    row.background ||= input.run_in_background === true;
  }
  #bindNative(row: Observation, value: unknown): void {
    const nativeId = nativeIdentifier(value);
    if (!nativeId || (row.summary.nativeAgentId && row.summary.nativeAgentId !== nativeId)) return;
    if (
      [...this.#agents.values()].some(
        (other) => other !== row && other.summary.nativeAgentId === nativeId,
      )
    )
      return;
    row.summary.nativeAgentId = nativeId;
  }
  #change(row: Observation, next: ClaudeSubagentStatus): void {
    // A pending child interaction remains more precise than a task's generic running status.
    if (active(next)) {
      const pending = [...this.#requests.values()].filter(
        (entry) => entry.owner === row.summary.id,
      );
      if (pending.length)
        next = pending.some((entry) => entry.status === "waiting-input")
          ? "waiting-input"
          : "waiting-approval";
    }
    if (row.summary.status === next) return;
    // A late receipt or stream frame cannot overturn an explicit child terminal result.
    if (["completed", "failed", "stopped"].includes(row.summary.status)) return;
    row.summary.status = next;
    row.summary.updatedAt = new Date().toISOString();
  }
  #event(id: string, kind: ConversationEvent["kind"], text: string): ConversationEvent {
    const clipped = truncateUtf8(text, 64 * 1024);
    return {
      id,
      kind,
      content: clipped.content,
      timestamp: null,
      tool_name: null,
      tool_status: null,
      duration_ms: null,
      attachment_count: 0,
      truncated: clipped.truncated,
    };
  }
  #put(row: Observation, item: ObservedItem, previous?: ObservedItem): void {
    item.clock = resolveEventClock(previous?.clock, item.clock, Date.now());
    item.event.timestamp = item.clock ? new Date(item.clock.atMs).toISOString() : null;
    const { messageId, index } = item;
    let next = -1;
    let prior = -1;
    if (previous?.index === undefined && messageId && index !== undefined) {
      for (const [position, entry] of row.items.entries()) {
        if (entry.messageId !== messageId || entry.index === undefined) continue;
        if (entry.index < index) prior = position;
        if (entry.index > index && next < 0) {
          next = position;
          if (!previous) break;
        }
      }
    }
    if (previous) {
      this.#bytes -= Buffer.byteLength(JSON.stringify(previous));
      const position = row.items.indexOf(previous);
      row.items[position] = item;
      // Acquiring a block number only moves an existing row if another block
      // in the same message makes its current position impossible.
      if (next < 0 || prior < next) {
        const target = position < prior ? prior : next >= 0 && position > next ? next : position;
        if (target !== position) {
          row.items.splice(position, 1);
          row.items.splice(target, 0, item);
        }
      }
    } else {
      // A native row may supply a tool between two already streamed text blocks.
      if (next < 0) row.items.push(item);
      else row.items.splice(next, 0, item);
    }
    this.#bytes += Buffer.byteLength(JSON.stringify(item));
    row.summary.updatedAt = new Date().toISOString();
    while (row.items.length > MAX_ITEMS) {
      this.#bytes -= Buffer.byteLength(JSON.stringify(row.items.shift()));
      row.summary.truncated = true;
    }
    // Observation is process-local and bounded independently of parent history and its reducer.
    for (const entry of this.#agents.values())
      while (this.#bytes > MAX_BYTES && entry.items.length) {
        this.#bytes -= Buffer.byteLength(JSON.stringify(entry.items.shift()));
        entry.summary.truncated = true;
      }
  }
  #message(row: Observation, frame: Json, message: Json): void {
    const blocks = Array.isArray(message.content)
      ? message.content
      : [{ type: "text", text: message.content }];
    const messageId = frame.type === "assistant" ? assistantMessageId(message) : undefined;
    const native = identifier(frame.uuid) ?? identifier(message.id);
    const clock = rowClock(frame, Date.now());
    for (const [position, block] of blocks.entries()) {
      if (!record(block)) continue;
      if (block.type === "tool_result") {
        const item = row.items.find(
          ({ event }) => event.kind === "tool-summary" && event.id === block.tool_use_id,
        );
        if (item) {
          const tool_status = block.is_error === true ? "failed" : "completed";
          this.#put(row, { ...item, event: { ...item.event, tool_status } }, item);
        }
        continue;
      }
      let event: ConversationEvent;
      if (block.type === "tool_use") {
        const id = identifier(block.id);
        if (!id || typeof block.name !== "string") continue;
        event = this.#event(id, "tool-summary", "");
        event.tool_name = truncateUtf8(block.name, 256).content;
        event.tool_status = "running";
        event.tool = claudeToolDetail(block.name, block.input, undefined);
      } else if (block.type === "text" && typeof block.text === "string" && block.text) {
        const id = native
          ? position
            ? `${native}:text:${position}`
            : native
          : `sub:${row.summary.id}:message:${++row.serial}`;
        event = this.#event(
          id,
          frame.type === "user" ? "user-message" : "agent-message",
          block.text,
        );
      } else continue;
      // A singleton confirmation can be any API block, not necessarily block zero.
      const index =
        blocks.length > 1
          ? position
          : claudeApiBlockIndex(frame.apiBlockIndex)
            ? frame.apiBlockIndex
            : undefined;
      this.#confirm(row, { event, clock, messageId, index });
    }
    if (active(row.summary.status) && !row.summary.status.startsWith("waiting"))
      this.#change(row, "running");
  }

  #confirm(row: Observation, item: ObservedItem): void {
    const { event, messageId, index } = item;
    const addressed = row.items.find(
      (entry) => entry.event.id === event.id || entry.nativeId === event.id,
    );
    if (
      addressed &&
      (addressed.event.kind !== event.kind ||
        (addressed.messageId && messageId && addressed.messageId !== messageId) ||
        (addressed.index !== undefined && index !== undefined && addressed.index !== index))
    )
      return;
    const matches =
      messageId && index !== undefined && event.kind === "agent-message"
        ? row.items.filter(
            (entry) =>
              entry.messageId === messageId &&
              entry.event.kind === event.kind &&
              entry.index === index,
          )
        : [];
    if (matches.length > 1) return;
    const block = matches[0];
    if (addressed?.event.ephemeral && block !== addressed) return;
    if (addressed && block && addressed !== block) {
      // The same native row now supplies the exact block it lacked. Only that
      // evidence can join it to a preview, even when there was only one candidate.
      if (
        addressed.messageId !== messageId ||
        addressed.index !== undefined ||
        addressed.event.content !== event.content ||
        !block.event.ephemeral
      )
        return;
      item.clock = resolveEventClock(addressed.clock, item.clock, Date.now());
      this.#bytes -= Buffer.byteLength(JSON.stringify(addressed));
      row.items.splice(row.items.indexOf(addressed), 1);
    }
    const previous = block ?? addressed;
    if (previous) {
      if (!previous.event.ephemeral && previous.event.content !== event.content) return;
      if (event.kind === "tool-summary") event.tool_status = previous.event.tool_status;
      if (previous.event.id !== event.id) {
        item.nativeId = event.id;
        event.id = previous.event.id;
      }
      item.index ??= previous.index;
      item.messageId ??= previous.messageId;
      if (previous.event.id === row.streamId) row.streamId = undefined;
    } else if (
      event.kind === "agent-message" &&
      !messageId &&
      row.streamId &&
      !row.streamMessageId
    ) {
      // Anonymous streams have one replaceable preview but no clock identity.
      const preview = row.items.findIndex(
        ({ event }) => event.id === row.streamId && event.ephemeral,
      );
      if (preview >= 0)
        this.#bytes -= Buffer.byteLength(JSON.stringify(row.items.splice(preview, 1)[0]));
      row.streamId = undefined;
    }
    this.#put(row, item, previous);
  }
}
