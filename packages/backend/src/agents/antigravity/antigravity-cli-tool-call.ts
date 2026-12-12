import path from "node:path";
import { stringifyAcpJson } from "../../acp-json";

type JsonRecord = Record<string, unknown>;

export const CONFIGURED_MCP_TOOL = "call_mcp_tool";

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isCliMcpToolName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^mcp_[A-Za-z0-9][A-Za-z0-9_-]*_[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)
  );
}

/**
 * The CLI's `agy acp` (1.5.14) names its tools' inputs its own way (`CommandLine`; `Path`,
 * `Target` and `Replacement` beside a diff) and repeats them as `args`. They are mapped onto the
 * shapes checked below; an edit is shown by its diff alone, whose paths the CLI also lists as
 * locations under another spelling of the same directory.
 */
export function normalizeCliToolCall(source: JsonRecord): JsonRecord {
  const { sessionUpdate: _update, args: _args, ...call } = source;
  const input = isRecord(source.rawInput)
    ? source.rawInput
    : isRecord(source.args)
      ? source.args
      : undefined;
  // Compatibility: agy 1.5.27 uses Path and a title relative to the ACP process directory.
  // Trust only the native read operation and its unambiguous, absolute input.
  if (source.name === "read_file") {
    const unavailable = { toolCallId: source.toolCallId };
    if (
      source.kind !== "read" ||
      (source.rawInput !== undefined &&
        source.args !== undefined &&
        stringifyAcpJson(source.rawInput) !== stringifyAcpJson(source.args))
    )
      return unavailable;
    if (input && Object.hasOwn(input, "Path")) {
      const target = input.Path;
      if (
        Object.keys(input).length !== 1 ||
        typeof target !== "string" ||
        !path.isAbsolute(target) ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(target) ||
        (source.locations !== undefined &&
          (!Array.isArray(source.locations) ||
            !source.locations.every((location) => isRecord(location) && location.path === target)))
      )
        return unavailable;
      return { ...call, rawInput: { path: target } };
    }
  }
  // Locally configured MCP calls use kind "execute" but do not run a shell command.
  if (
    source.name === CONFIGURED_MCP_TOOL ||
    (source.kind === "other" && isCliMcpToolName(source.name))
  ) {
    const matching =
      source.rawInput == null ||
      source.args == null ||
      stringifyAcpJson(source.rawInput) === stringifyAcpJson(source.args);
    return { ...call, rawInput: matching ? input : undefined };
  }
  if (source.kind === "execute" && input && typeof input.CommandLine === "string") {
    const cwd = typeof input.Cwd === "string" ? input.Cwd : undefined;
    return { ...call, rawInput: { command: input.CommandLine, ...(cwd ? { cwd } : {}) } };
  }
  if (source.kind === "edit" && Array.isArray(source.content) && source.content.length) {
    const { rawInput: _input, locations: _locations, ...rest } = call;
    return {
      ...rest,
      // A new file's diff has no old text.
      content: source.content.map((part) =>
        isRecord(part) && part.type === "diff" && part.oldText === undefined
          ? { ...part, oldText: null }
          : part,
      ),
    };
  }
  return call;
}
