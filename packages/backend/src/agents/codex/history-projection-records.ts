import { codexItemTool, TOOL_DETAIL_LIMITS, type ToolContext } from "../../conversation-tools";
import type { ProjectionEvent } from "../../session-history-projection";

export const rolloutRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function itemKind(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase().replaceAll(/[^a-z]/g, "") : "";
}

type MappedTool = Omit<ProjectionEvent, "event" | "subagentId"> & {
  call?: string;
};
type Patch = { succeeded: boolean; changes?: unknown };

function patchChanges(input: unknown) {
  const patch = nonempty(input);
  if (!patch || patch.length > 1024 * 1024) return;
  const lines = patch.trimEnd().split(/\r?\n/);
  if (lines[0] !== "*** Begin Patch" || lines.at(-1) !== "*** End Patch") return;
  const changes: { path: string; kind: { type: string; move_path?: string }; diff: string }[] = [];
  for (let index = 1; index < lines.length - 1;) {
    const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(lines[index++]!);
    if (!header || changes.length >= TOOL_DETAIL_LIMITS.diffFiles) return;
    const type = header[1]!.toLowerCase();
    const target = header[2]!;
    const move = /^\*\*\* Move to: (.+)$/.exec(lines[index] ?? "");
    if (move && type !== "update") return;
    if (move) index++;
    const body: string[] = [];
    while (index < lines.length - 1 && !lines[index]!.startsWith("*** ")) {
      const line = lines[index++]!;
      if (type === "add") {
        if (!line.startsWith("+")) return;
        body.push(line.slice(1));
      } else if (type === "update" && /^[ +\-@]/.test(line)) body.push(line);
      else return;
    }
    if (lines[index] === "*** End of File" && type === "update") index++;
    changes.push({
      path: target,
      kind: { type, ...(move && { move_path: move[1] }) },
      diff: body.join("\n"),
    });
  }
  if (changes.length) return changes;
}

function callPatch(payload: Record<string, unknown>): unknown {
  if (payload.type === "custom_tool_call") return payload.input;
  if (typeof payload.arguments !== "string" || payload.arguments.length > 1024 * 1024) return;
  try {
    const input = rolloutRecord(JSON.parse(payload.arguments));
    return input?.patch ?? input?.input;
  } catch {
    return;
  }
}

function searchAction(item: Record<string, unknown>): MappedTool {
  if (
    ["failed", "declined", "interrupted", "cancelled", "canceled", "inprogress"].includes(
      itemKind(item.status),
    )
  )
    return {};
  const action = rolloutRecord(item.action);
  const kind = itemKind(action?.type);
  if (kind === "openpage" || kind === "findinpage") return { url: nonempty(action?.url) };
  if (kind !== "search" && kind !== "") return {};
  const queries = Array.isArray(action?.queries)
    ? action.queries.slice(0, 16).flatMap((query) => nonempty(query)?.slice(0, 1024) ?? [])
    : [];
  return {
    query: nonempty(action?.query) ?? nonempty(item.query) ?? nonempty(queries.join(", ")),
    url: nonempty(action?.url),
  };
}

export class CodexProjectionRecords {
  readonly #patches = new Map<string, Patch | null>();
  readonly #calls = new Map<string, string>();
  readonly #callInputs = new Map<string, unknown>();
  readonly #items = new Map<string, MappedTool>();
  readonly #structuredEdits = new Map<string, boolean>();

  constructor(private readonly context: ToolContext) {}

  observe(row: Record<string, unknown>, offset: number) {
    const payload = rolloutRecord(row.payload);
    if (!payload) return;
    const id = `tool-${offset}-0`;
    if (row.type === "response_item") {
      if (payload.type === "web_search_call") this.#items.set(id, searchAction(payload));
      if (
        (payload.type === "function_call" || payload.type === "custom_tool_call") &&
        payload.name === "apply_patch"
      ) {
        const call = nonempty(payload.call_id);
        if (call) {
          this.#calls.set(id, call);
          this.#callInputs.set(
            call,
            this.#callInputs.has(call) ? undefined : patchChanges(callPatch(payload)),
          );
        }
      }
      return;
    }
    if (row.type !== "event_msg") return;
    if (payload.type === "patch_apply_end") {
      const call = nonempty(payload.call_id);
      const status = itemKind(payload.status);
      // Compatibility: patch_apply_end records carry a dedicated success bit.
      // A generic tool output or a successful turn cannot prove the patch was applied.
      const succeeded =
        (payload.success === true && (!status || status === "completed")) ||
        (payload.success === undefined && status === "completed");
      if (call) {
        const record = { succeeded, changes: payload.changes };
        const known = this.#patches.get(call);
        this.#patches.set(call, known === undefined ? record : null);
        this.#items.set(id, { call });
      }
      return;
    }
    if (payload.type !== "item_completed") return;
    const item = rolloutRecord(payload.item);
    if (!item) return;
    const itemId = nonempty(item.id);
    const eventId = itemId && Buffer.byteLength(itemId) <= 200 ? `codex-item:${itemId}` : id;
    const type = itemKind(item.type);
    if (type === "filechange") {
      const editConfirmed = item.status === "completed";
      this.#items.set(eventId, { editConfirmed });
      if (itemId) this.#structuredEdits.set(itemId, editConfirmed);
    }
    if (type === "websearch" || (type === "extension" && itemKind(item.kind) === "websearch"))
      this.#items.set(eventId, searchAction(item));
  }

  map(event: ProjectionEvent["event"]): ProjectionEvent {
    const raw = this.#items.get(event.id);
    const call = this.#calls.get(event.id);
    const callId = raw?.call ?? call;
    if (callId) {
      const structured = this.#structuredEdits.get(callId);
      if (structured !== undefined && call && event.tool)
        return { event, editConfirmed: structured };
      const patch = this.#patches.get(callId);
      const patchBody = patch?.changes ?? this.#callInputs.get(callId);
      const edit = codexItemTool({ type: "fileChange", changes: patchBody }, this.context)?.detail;
      return {
        event: edit ? { ...event, tool: edit } : event,
        editConfirmed: !!patch?.succeeded && structured === undefined,
      };
    }
    if (raw?.editConfirmed !== undefined) return { event, editConfirmed: raw.editConfirmed };
    if (raw?.query || raw?.url) return { event, query: raw.query, url: raw.url };
    if (event.tool_name === "apply_patch" && !event.tool) return { event, coverageReduced: true };
    return { event };
  }
}
