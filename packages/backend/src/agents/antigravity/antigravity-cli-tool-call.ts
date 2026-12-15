import path from "node:path";
import { stringifyAcpJson } from "../../acp-json";

import { acpPermissionLine } from "../acp/permission-request";

type JsonRecord = Record<string, unknown>;

function sameCliFile(left: unknown, right: unknown): boolean {
  return (
    typeof left === "string" &&
    typeof right === "string" &&
    path.isAbsolute(left) &&
    path.isAbsolute(right) &&
    [left, right].every(
      (value) => !value.split(/[\\/]/).includes("..") && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value),
    ) &&
    path.normalize(left) === path.normalize(right)
  );
}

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
 * shapes checked below. An edit uses the diff for display once the raw operation and locations
 * are verified against it.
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
            !source.locations.every(
              (location) => isRecord(location) && sameCliFile(location.path, target),
            )))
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
    const checks: Record<string, (value: unknown) => boolean> = {
      CommandLine: (value) => typeof value === "string",
      Cwd: (value) => typeof value === "string",
      WaitMsBeforeAsync: (value) => value === 0n || value === 0,
      BypassSandbox: (value) => value === false,
      toolSummary: (value) => typeof value === "string",
    };
    if (
      (source.rawInput !== undefined &&
        source.args !== undefined &&
        stringifyAcpJson(source.rawInput) !== stringifyAcpJson(source.args)) ||
      !Object.entries(input).every(
        ([key, value]) => Object.hasOwn(checks, key) && checks[key]!(value),
      )
    )
      return { ...call, rawInput: undefined };
    const cwd = typeof input.Cwd === "string" ? input.Cwd : undefined;
    return { ...call, rawInput: { command: input.CommandLine, ...(cwd ? { cwd } : {}) } };
  }
  if (source.kind === "edit" && Array.isArray(source.content) && source.content.length) {
    const content = source.content.map((part) =>
      isRecord(part) && part.type === "diff" && part.oldText === undefined
        ? { ...part, oldText: null }
        : part,
    );
    const [diff] = content;
    if (
      (source.rawInput !== undefined && !isRecord(source.rawInput)) ||
      (source.args !== undefined && !isRecord(source.args)) ||
      (source.rawInput !== undefined &&
        source.args !== undefined &&
        stringifyAcpJson(source.rawInput) !== stringifyAcpJson(source.args)) ||
      (input &&
        (content.length !== 1 ||
          !isRecord(diff) ||
          !Object.entries(input).every(
            ([key, value]) =>
              ["Path", "Target", "Replacement", "toolSummary"].includes(key) &&
              typeof value === "string",
          ) ||
          !sameCliFile(input.Path, diff.path) ||
          (diff.oldText === null ? input.Target !== undefined : input.Target !== diff.oldText) ||
          input.Replacement !== diff.newText)) ||
      (source.locations !== undefined &&
        (!Array.isArray(source.locations) ||
          !source.locations.every(
            (location) =>
              isRecord(location) &&
              Object.keys(location).every((key) => key === "path" || key === "line") &&
              (location.line == null || acpPermissionLine(location.line) !== undefined) &&
              content.some((part) => isRecord(part) && sameCliFile(location.path, part.path)),
          )))
    )
      return { ...call, content: undefined, rawInput: undefined };
    const { rawInput: _input, ...rest } = call;
    return { ...rest, content };
  }
  if (
    source.rawInput !== undefined &&
    source.args !== undefined &&
    stringifyAcpJson(source.rawInput) !== stringifyAcpJson(source.args)
  )
    return { toolCallId: source.toolCallId };
  return { ...call, ...(input && { rawInput: input }) };
}
