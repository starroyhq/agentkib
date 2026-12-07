import path from "node:path";
import type { ConversationToolContent, ConversationToolDetail } from "@agentkib/runtime-protocol";
import { displayToolPath, lineCount } from "../../conversation-tools";

type NativeRecord = Record<string, unknown>;
type Diff = Extract<ConversationToolContent, { type: "diff" }>;
type MappedTool = {
  seq: number;
  tool?: ConversationToolDetail;
  editConfirmed?: boolean;
  query?: string;
  links?: string[];
  coverageReduced?: boolean;
};
type Call = {
  seq: number;
  turn: number;
  step: number;
  name: string;
  args?: NativeRecord;
  bytes: number;
};
type EditedFile = Pick<Diff, "change" | "move_path"> & { text?: string };
const editTools = new Set(["edit", "write", "str_replace_editor", "apply_patch"]);
const webTools = new Set(["web_fetch", "web_search"]);
const shellTools = new Set(["bash", "shell", "powershell"]);
const maxArguments = 128 * 1024;

function record(value: unknown): NativeRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as NativeRecord)
    : undefined;
}

function argumentsOf(value: unknown) {
  try {
    if (typeof value === "string")
      return value.length <= maxArguments ? record(JSON.parse(value)) : undefined;
    return Buffer.byteLength(JSON.stringify(value ?? null)) <= maxArguments
      ? record(value)
      : undefined;
  } catch {
    return undefined;
  }
}

function sourcePaths(input: unknown) {
  if (!Array.isArray(input)) return [];
  return input.slice(0, 32).flatMap((item) => {
    const url = record(item)?.url;
    return typeof url === "string" && url.length <= 1024 ? [url] : [];
  });
}

function webResult(call: Call, seq: number, meta: NativeRecord | undefined): MappedTool {
  if (call.name === "web_fetch") {
    const url = meta?.url;
    return { seq, links: typeof url === "string" && url.length <= 1024 ? [url] : [] };
  }
  const queries = call.args?.queries;
  const query = Array.isArray(queries)
    ? queries
        .slice(0, 10)
        .filter((value): value is string => typeof value === "string" && value.length <= 1024)
        .join(", ")
    : undefined;
  return { seq, links: sourcePaths(meta?.sources), query };
}

/** A bounded line LCS avoids counting context lines from DSH's stored hunks as edits. */
function changedLines(before: string | null, after: string) {
  if ((before?.length ?? 0) + after.length > maxArguments) return;
  if (before === null) return { added: lineCount(after), removed: 0 };
  const lines = (value: string) => (value === "" ? [] : value.replace(/\n$/, "").split("\n"));
  const oldLines = lines(before);
  const newLines = lines(after);
  if (oldLines.length * newLines.length > 32_768) return;
  const lengths = new Uint16Array(newLines.length + 1);
  for (const oldLine of oldLines) {
    let diagonal = 0;
    for (let index = 1; index <= newLines.length; index++) {
      const previous = lengths[index]!;
      lengths[index] =
        oldLine === newLines[index - 1] ? diagonal + 1 : Math.max(lengths[index - 1]!, previous);
      diagonal = previous;
    }
  }
  const common = lengths[newLines.length]!;
  return { added: newLines.length - common, removed: oldLines.length - common };
}

/** Extract only file identities and the contents of files explicitly added by a successful patch. */
function patchFiles(input: unknown): Map<string, EditedFile> {
  const files = new Map<string, EditedFile>();
  if (typeof input !== "string" || input.length > maxArguments) return files;
  const lines = input.trimEnd().split("\n");
  if (lines[0] !== "*** Begin Patch" || lines.at(-1) !== "*** End Patch") return files;
  let current: EditedFile | undefined;
  for (const line of lines.slice(1, -1)) {
    const file = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (file) {
      const change = file[1]!.toLowerCase() as "add" | "update" | "delete";
      current = { change, ...(change === "add" && { text: "" }) };
      files.set(file[2]!, current);
    } else if (current?.change === "add" && line.startsWith("+")) {
      current.text += line.slice(1) + "\n";
    } else if (current?.change === "update" && line.startsWith("*** Move to: ")) {
      current.change = "move";
      current.move_path = line.slice("*** Move to: ".length);
    }
  }
  return files;
}

function editorDiff(args: NativeRecord | undefined) {
  if (typeof args?.path !== "string") return;
  if (args.command === "create" && typeof args.file_text === "string")
    return [{ path: args.path, oldText: null, newText: args.file_text, change: "add" as const }];
  if (args.command === "insert" && typeof args.new_str === "string")
    return [{ path: args.path, oldText: null, newText: args.new_str, change: "update" as const }];
  if (
    args.command === "str_replace" &&
    typeof args.old_str === "string" &&
    (args.new_str === undefined || typeof args.new_str === "string")
  )
    return [
      {
        path: args.path,
        oldText: args.old_str,
        newText: args.new_str ?? "",
        change: "update" as const,
      },
    ];
}

function editResult(
  call: Call,
  seq: number,
  meta: NativeRecord | undefined,
  context: { cwd: string; workspace: string },
): MappedTool {
  const tool: ConversationToolDetail = { kind: "edit", content: [] };
  const result: MappedTool = { seq, tool, editConfirmed: true };
  const patch = call.name === "apply_patch";
  if (patch && meta?.stopped !== false) return { seq, tool, coverageReduced: true };
  const files = patch ? patchFiles(call.args?.input) : new Map<string, EditedFile>();
  const addedFiles = [...files].flatMap(([file, entry]) =>
    entry.change === "add" && typeof entry.text === "string"
      ? [{ path: file, oldText: null, newText: entry.text }]
      : [],
  );
  const creation =
    call.name === "write" &&
    meta?.operation === "create" &&
    typeof meta.path === "string" &&
    typeof call.args?.content === "string"
      ? [{ path: meta.path, oldText: null, newText: call.args.content, change: "add" }]
      : [];
  const hunks =
    call.name === "str_replace_editor"
      ? (editorDiff(call.args) ?? [])
      : [
          ...creation,
          ...addedFiles,
          ...(Array.isArray(meta?.diffs) ? meta.diffs.slice(0, 128) : []),
        ];
  if (hunks.length === 0 || (Array.isArray(meta?.diffs) && meta.diffs.length > 128))
    result.coverageReduced = true;

  const normalizedFiles = new Map(
    [...files].map(([file, entry]) => [path.resolve(context.cwd, file), entry]),
  );
  for (const value of hunks) {
    const hunk = record(value);
    const file = hunk?.path;
    const before = hunk?.oldText;
    const after = hunk?.newText;
    if (
      typeof file !== "string" ||
      !file ||
      file.length > 512 ||
      typeof after !== "string" ||
      (before !== null && typeof before !== "string")
    ) {
      result.coverageReduced = true;
      continue;
    }
    const counts = changedLines(before, after);
    if (!counts) {
      result.coverageReduced = true;
      continue;
    }
    const operation = normalizedFiles.get(path.resolve(context.cwd, file));
    const moved = operation?.move_path;
    tool.content!.push({
      type: "diff",
      path: displayToolPath(file, context),
      change: operation?.change ?? (hunk?.change === "add" ? "add" : "update"),
      ...(moved && { move_path: displayToolPath(moved, context) }),
      ...counts,
    });
  }
  return result;
}

export function collectDshProjectionTools(context: { cwd: string; workspace: string }) {
  const pending = new Map<string, Call>();
  const mapped = new Map<string, MappedTool>();
  const seenCalls = new Set<string>();
  let pendingBytes = 0;
  let remaining = 4 * 1024 * 1024;
  let partial = false;
  const dropCall = (id: string) => {
    const call = pending.get(id);
    if (call) pendingBytes -= call.bytes;
    pending.delete(id);
  };
  const save = (id: string, tool: MappedTool) => {
    const bytes = Buffer.byteLength(JSON.stringify(tool));
    if (bytes > remaining) {
      partial = true;
      return;
    }
    remaining -= bytes;
    mapped.set(`dsh-tool:${id}`, tool);
  };
  return {
    mapped,
    partial: () => partial,
    observe(event: NativeRecord, seq: number) {
      const data = record(event.data);
      if (!data || typeof data.turn !== "number" || typeof data.step !== "number") return;
      if (event.type === "tool/call") {
        const { callId, name, turn, step, arguments: input } = data;
        if (
          typeof callId !== "string" ||
          !callId ||
          callId.length > 256 ||
          typeof name !== "string"
        )
          return;
        if (seenCalls.has(callId)) {
          if (pending.has(callId) || mapped.has(`dsh-tool:${callId}`)) partial = true;
          dropCall(callId);
          mapped.delete(`dsh-tool:${callId}`);
          return;
        }
        seenCalls.add(callId);
        if (shellTools.has(name)) {
          save(callId, { seq, tool: { kind: "execute" } });
          return;
        }
        if (!editTools.has(name) && !webTools.has(name)) return;
        const args = argumentsOf(input);
        const bytes = args ? Buffer.byteLength(JSON.stringify(args)) : 0;
        if (pending.size >= 128 || pendingBytes + bytes > 2 * 1024 * 1024) {
          partial = true;
          return;
        }
        pending.set(callId, { seq, turn, step, name, args, bytes });
        pendingBytes += bytes;
        if (editTools.has(name) && !(name === "str_replace_editor" && args?.command === "view"))
          save(callId, { seq, tool: { kind: "edit" } });
        return;
      }
      if (event.type !== "tool/result") return;
      const message = record(data.message);
      const source = record(message?.source);
      const id = message?.toolCallId;
      if (
        typeof id !== "string" ||
        message?.role !== "tool" ||
        typeof message.id !== "string" ||
        !message.id ||
        source?.kind !== "tool" ||
        source.callId !== id
      )
        return;
      const call = pending.get(id);
      if (!call || call.turn !== data.turn || call.step !== data.step) return;
      if (
        event.sourceEventSeqs !== undefined &&
        (!Array.isArray(event.sourceEventSeqs) ||
          event.sourceEventSeqs.length !== 1 ||
          event.sourceEventSeqs[0] !== call.seq)
      )
        return;
      dropCall(id);
      if (message.isError === true || data.error !== undefined) return;
      if (message.isError !== undefined && message.isError !== false) return;
      const meta = record(data.meta);
      if (webTools.has(call.name)) save(id, webResult(call, seq, meta));
      else if (call.name !== "str_replace_editor" || call.args?.command !== "view")
        save(id, editResult(call, seq, meta, context));
    },
  };
}
