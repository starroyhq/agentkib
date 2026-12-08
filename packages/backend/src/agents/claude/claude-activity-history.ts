import type { SubagentStatus } from "@agentkib/runtime-protocol";
import type { ClaudeBackgroundTask } from "./claude-managed-runner";
import { sanitizeSessionText } from "../../session-handoff";
import { truncateUtf8 } from "../../session-event-values";
import {
  activityTime,
  activityTitle,
  backgroundCommandTitle,
  firstActivitySentence,
} from "../../session-activity-evidence";

type Row = Record<string, any>;
type Call = {
  id: string;
  kind: "subagent" | "background-task";
  background: boolean;
  title: string;
  startedAt?: string;
  endedAt?: string;
  status?: SubagentStatus;
  nativeId?: string;
};
const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_:-]{1,256}$/.test(value);

export function claudeActivityHistory(rows: Row[]) {
  const calls = new Map<string, Call>();
  const children = new Map<string, Call>();
  for (const row of rows) {
    if (row.type !== "assistant" && row.type !== "user") continue;
    const time = activityTime(row.timestamp);
    const blocks: Row[] = Array.isArray(row.message?.content) ? row.message.content : [];
    for (const block of row.type === "assistant" ? blocks : []) {
      if (block?.type !== "tool_use" || !identifier(block.id)) continue;
      const child = block.name === "Agent" || block.name === "Task";
      if (!child && block.name !== "Bash" && block.name !== "Monitor") continue;
      if (calls.has(block.id)) continue;
      const input = block.input;
      calls.set(block.id, {
        id: block.id,
        kind: child ? "subagent" : "background-task",
        background: input?.run_in_background === true || block.name === "Monitor",
        title: child
          ? activityTitle(input?.description) ||
            activityTitle(input?.subagent_type) ||
            firstActivitySentence(input?.prompt)
          : backgroundCommandTitle(input?.command),
        startedAt: time,
      });
    }
    if (row.type !== "user") continue;
    const results = blocks.filter((block) => block?.type === "tool_result");
    for (const block of results) {
      if (!identifier(block.tool_use_id)) continue;
      const call = calls.get(block.tool_use_id);
      // A row-level result without its own ID cannot describe several tool results.
      const result = results.length === 1 ? (row.toolUseResult ?? row.tool_use_result) : undefined;
      const nativeId = result?.agentId ?? result?.agent_id;
      const ended = terminalStatus(result?.status);
      if (!call) {
        // A bounded scan may retain a structured result but not its earlier call.
        if (identifier(nativeId) && (ended || block.is_error === true))
          children.set(nativeId, {
            id: block.tool_use_id,
            kind: "subagent",
            title: "",
            background: false,
            status: block.is_error === true ? "failed" : ended,
            endedAt: time,
          });
        continue;
      }
      const backgroundId = result?.backgroundTaskId;
      call.background ||=
        result?.isAsync === true || result?.status === "async_launched" || identifier(backgroundId);
      if (call.kind === "subagent" && identifier(nativeId)) {
        call.nativeId = nativeId;
        children.set(nativeId, call);
      }
      if (call.kind === "background-task" && identifier(backgroundId)) call.nativeId = backgroundId;
      if (block.is_error === true) finish(call, "failed", time);
      else if (ended) finish(call, ended, time);
      else if (!call.background) finish(call, "completed", time);
    }
    // The CLI supplies a trusted origin on persisted task notifications. User/agent
    // content that merely contains these tags never settles another activity.
    if (row.origin?.kind === "task-notification") {
      const text = row.message?.content;
      if (typeof text !== "string") continue;
      for (const [, body] of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
        const toolId = /<tool-use-id>\s*([A-Za-z0-9_:-]+)\s*<\/tool-use-id>/.exec(body)?.[1];
        const taskId = /<task-id>\s*([A-Za-z0-9_:-]+)\s*<\/task-id>/.exec(body)?.[1];
        const status = terminalStatus(/<status>\s*([a-z]+)\s*<\/status>/.exec(body)?.[1]);
        if (!identifier(toolId) || !status) continue;
        const call = calls.get(toolId);
        if (call?.nativeId && taskId && call.nativeId !== taskId) continue;
        if (call) {
          call.background = true;
          finish(call, status, time);
        } else if (identifier(taskId) && !children.has(taskId)) {
          // A long transcript can retain the trusted notification but lose the call.
          // The catalog only uses this evidence for an exactly matching child file.
          children.set(taskId, {
            id: toolId,
            kind: "subagent",
            title: "",
            background: true,
            status,
            endedAt: time,
          });
        }
      }
    }
  }
  return {
    children,
    background: [...calls.values()].filter(
      (call) => call.kind === "background-task" && call.background,
    ),
  };
}

function terminalStatus(value: unknown): "completed" | "failed" | "stopped" | undefined {
  return value === "completed" || value === "failed" || value === "stopped" ? value : undefined;
}

function finish(call: Call, status: SubagentStatus, time: string | undefined) {
  call.status = status;
  if (time) call.endedAt = time;
}

export function firstClaudeChildMessage(rows: Row[]): { title: string; startedAt?: string } {
  for (const row of rows) {
    if (row.type !== "user" || row.isMeta === true || row.origin?.kind === "task-notification")
      continue;
    const content = row.message?.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.find((block) => block?.type === "text" && typeof block.text === "string")?.text
          : undefined;
    if (typeof text !== "string" || !text.trim() || text.trimStart().startsWith("<")) continue;
    return { title: firstActivitySentence(text), startedAt: activityTime(row.timestamp) };
  }
  return { title: "" };
}

/** Runner-local task view. Only the display description and bounded command title are saved. */
export function rememberClaudeTaskTitle(
  block: Row,
  commands: Map<string, string>,
  tasks: ReadonlyMap<string, ClaudeBackgroundTask>,
): void {
  if (block.name !== "Bash" && block.name !== "Monitor") return;
  const title = backgroundCommandTitle(block.input?.command);
  if (!title) return;
  commands.set(block.id, title);
  for (const task of tasks.values())
    if (task.kind === "command" && task.toolUseId === block.id) task.commandTitle = title;
}

export function trackedClaudeTask(
  id: string,
  kind: ClaudeBackgroundTask["kind"],
  tool: unknown,
  description: unknown,
  previous: ClaudeBackgroundTask | undefined,
  commands: ReadonlyMap<string, string>,
): ClaudeBackgroundTask {
  const toolUseId =
    typeof tool === "string" && tool && Buffer.byteLength(tool) <= 256
      ? tool
      : (previous?.toolUseId ?? null);
  const effectiveKind = previous?.kind ?? kind;
  return {
    id,
    kind: effectiveKind,
    toolUseId,
    description:
      typeof description === "string" && description.trim()
        ? truncateUtf8(
            sanitizeSessionText(description.replace(/\s+/g, " ").trim(), { value: 0 }),
            240,
          ).content
        : (previous?.description ?? null),
    ...(effectiveKind === "command" && toolUseId
      ? { commandTitle: commands.get(toolUseId) ?? previous?.commandTitle }
      : {}),
    startedAt: previous?.startedAt ?? new Date().toISOString(),
  };
}
