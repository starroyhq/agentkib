import type { AcpPermission } from "./antigravity-acp";
import type { AcpId } from "./antigravity-frame-value";
import { normalizeCliToolCall } from "./antigravity-cli-tool-call";
import { unambiguousAcpPermissionOption } from "../acp/permission-request";
import path from "node:path";
import { acpPermissionLine } from "../acp/permission-request";
import { isRecord } from "./antigravity-frame-value";
import { CONFIGURED_MCP_TOOL, isCliMcpToolName } from "./antigravity-cli-tool-call";
import { sanitizeHandoffExport } from "../../session-handoff";
type JsonRecord = Record<string, unknown>;
const MAX_APPROVAL_DETAILS_BYTES = 64 * 1024;

export function safeWebField(value: string): boolean {
  return value.trim().length > 0 && value.length <= 256 && !/[\p{Cc}]/u.test(value);
}

export function visible(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("[REDACTED");
}

function containsRedacted(value: unknown): boolean {
  if (typeof value === "string") return value.includes("[REDACTED");
  if (Array.isArray(value)) return value.some(containsRedacted);
  if (isRecord(value)) return Object.values(value).some(containsRedacted);
  return false;
}

function visibleActionDetail(value: unknown): boolean {
  if (typeof value === "string") return visible(value);
  if (Array.isArray(value)) return value.some(visibleActionDetail);
  if (isRecord(value)) {
    const ignored = new Set([
      "type",
      "kind",
      "mimeType",
      "status",
      "encoding",
      "cwd",
      "workingDirectory",
      "env",
      "environment",
      "headers",
      "metadata",
      "mode",
      "operation",
      "action",
      "method",
      "title",
      "name",
      "label",
      "description",
      "summary",
      "reason",
    ]);
    return Object.entries(value).some(
      ([key, child]) => !ignored.has(key) && visibleActionDetail(child),
    );
  }
  return false;
}

function hasHiddenCommand(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasHiddenCommand);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, child]) =>
    ["command", "cmd", "script"].includes(key)
      ? !visibleActionDetail(child)
      : hasHiddenCommand(child),
  );
}

function noParentSegment(value: string): boolean {
  return !value.split(/[\\/]/).includes("..");
}

function samePermissionPath(left: string, right: string, cwd: string | null): boolean {
  if (!visible(left) || !visible(right) || !noParentSegment(left) || !noParentSegment(right))
    return false;
  if (!cwd && path.isAbsolute(left) !== path.isAbsolute(right)) return false;
  const normalize = (value: string) =>
    path.isAbsolute(value) ? path.normalize(value) : path.join(cwd ?? "", value);
  return normalize(left) === normalize(right);
}

function permissionLocationsMatch(
  locations: unknown,
  paths: string[],
  cwd: string | null,
): boolean {
  if (locations === undefined) return true;
  return (
    Array.isArray(locations) &&
    locations.every(
      (location) =>
        isRecord(location) &&
        Object.keys(location).every((key) => ["path", "line"].includes(key)) &&
        typeof location.path === "string" &&
        paths.some((known) => samePermissionPath(location.path as string, known, cwd)) &&
        (location.line === undefined ||
          location.line === null ||
          acpPermissionLine(location.line) !== undefined),
    )
  );
}

function configuredMcpDetails(input: JsonRecord) {
  const { Arguments: args, ServerName: server, ToolName: tool } = input;
  const label = /^[A-Za-z0-9_.-]{1,256}$/;
  if (
    Object.keys(input).length !== 3 ||
    typeof server !== "string" ||
    !label.test(server) ||
    typeof tool !== "string" ||
    !label.test(tool) ||
    !isRecord(args)
  )
    return null;
  // The orchestrator may delegate shell approvals to a lead, but not MCP approvals.
  return { kind: "other", title: `${server} / ${tool}`, rawInput: args };
}

export function projectPermissionToolCall(
  source: JsonRecord,
  cli: boolean,
): {
  value: JsonRecord | null;
  supported: boolean;
} {
  const allowed = new Set([
    "toolCallId",
    "title",
    "name",
    "kind",
    "status",
    "rawInput",
    "content",
    "locations",
  ]);
  const callId = source.toolCallId;
  if (
    Object.keys(source).some((key) => !allowed.has(key)) ||
    typeof callId !== "string" ||
    !callId ||
    Buffer.byteLength(callId) > 4096 ||
    ["title", "name", "kind", "status"].some(
      (key) =>
        source[key] !== undefined &&
        source[key] !== null &&
        (typeof source[key] !== "string" ||
          Buffer.byteLength(source[key]) > 16 * 1024 ||
          source[key].includes("\0")),
    ) ||
    ["content", "locations"].some(
      (key) => source[key] !== undefined && source[key] !== null && !Array.isArray(source[key]),
    )
  )
    return { value: null, supported: false };

  const configuredMcp = cli && source.name === CONFIGURED_MCP_TOOL;
  const mcp = configuredMcp || (cli && source.kind === "other" && isCliMcpToolName(source.name));
  let projected: JsonRecord;
  try {
    const locations = Array.isArray(source.locations)
      ? source.locations.map((location) => {
          if (!isRecord(location) || location.line == null) return location;
          const line = acpPermissionLine(location.line);
          if (line === undefined) throw new Error("unreviewable Antigravity location");
          return { ...location, line };
        })
      : source.locations;
    const encoded = JSON.stringify({ ...source, locations }, (_key, value: unknown) => {
      if (!mcp) return value;
      // ACP preserves wire integers. The Web card must show their exact value.
      const display = typeof value === "bigint" ? Number(value) : value;
      if (
        typeof display === "number" &&
        Number.isInteger(display) &&
        !Number.isSafeInteger(display)
      )
        throw new Error("unreviewable Antigravity argument");
      return display;
    });
    projected = JSON.parse(sanitizeHandoffExport(encoded, "json")) as JsonRecord;
  } catch {
    return { value: null, supported: false };
  }
  if (Buffer.byteLength(JSON.stringify(projected)) > MAX_APPROVAL_DETAILS_BYTES)
    return { value: null, supported: false };
  const kind = projected.kind;
  const input = projected.rawInput;
  if (mcp) {
    const reviewable =
      isRecord(input) &&
      !containsRedacted(input) &&
      [projected.content, projected.locations].every(
        (value) => value == null || (Array.isArray(value) && value.length === 0),
      );
    if (configuredMcp) {
      const details = kind === "execute" && reviewable ? configuredMcpDetails(input) : null;
      return { value: details ? { ...projected, ...details } : projected, supported: !!details };
    }
    if (isCliMcpToolName(projected.name))
      return { value: { ...projected, title: projected.name }, supported: reviewable };
    return { value: projected, supported: false };
  }
  let actionVisible = false;
  if (["execute", "command", "terminal", "shell"].includes(String(kind)) && isRecord(input)) {
    const commands = [input.command, input.cmd, input.script].filter((part) => part !== undefined);
    const args = [input.args, input.arguments].filter((part) => part !== undefined);
    const directories = [input.cwd, input.workingDirectory].filter((part) => part !== undefined);
    const cwd = directories[0];
    actionVisible =
      (projected.content == null ||
        (Array.isArray(projected.content) && projected.content.length === 0)) &&
      (projected.locations == null ||
        (Array.isArray(projected.locations) && projected.locations.length === 0)) &&
      Object.keys(input).every((key) =>
        ["command", "cmd", "script", "args", "arguments", "cwd", "workingDirectory"].includes(key),
      ) &&
      commands.length === 1 &&
      visible(commands[0]) &&
      args.length <= 1 &&
      args.every((part) => Array.isArray(part) && part.every(visible)) &&
      directories.length <= 1 &&
      (cwd === undefined ||
        (typeof cwd === "string" &&
          visible(cwd) &&
          path.isAbsolute(cwd) &&
          noParentSegment(cwd))) &&
      !hasHiddenCommand(input);
  } else if (kind === "read" && isRecord(input)) {
    const paths = [input.path, input.filePath].filter(
      (part): part is string => typeof part === "string",
    );
    const cwdValue = input.cwd ?? input.workingDirectory;
    const cwd = typeof cwdValue === "string" ? cwdValue : null;
    actionVisible =
      projected.content === undefined &&
      paths.length > 0 &&
      paths.every((part) => visible(part) && noParentSegment(part)) &&
      (cwdValue === undefined ||
        (typeof cwdValue === "string" &&
          visible(cwdValue) &&
          path.isAbsolute(cwdValue) &&
          noParentSegment(cwdValue))) &&
      Object.keys(input).every((key) =>
        ["path", "filePath", "cwd", "workingDirectory"].includes(key),
      ) &&
      (input.path === undefined ||
        input.filePath === undefined ||
        (typeof input.path === "string" &&
          typeof input.filePath === "string" &&
          samePermissionPath(input.path, input.filePath, cwd))) &&
      permissionLocationsMatch(projected.locations, paths, cwd);
  } else if (kind === "edit") {
    const inputFields = isRecord(input) ? input : null;
    const inputChange =
      inputFields !== null &&
      Object.keys(inputFields).every((key) =>
        ["path", "filePath", "cwd", "workingDirectory", "oldText", "newText"].includes(key),
      ) &&
      visible(inputFields?.newText) &&
      (inputFields?.oldText === null ||
        (visible(inputFields?.oldText) && inputFields?.oldText !== inputFields?.newText)) &&
      [inputFields?.path, inputFields?.filePath].some(
        (part) => visible(part) && noParentSegment(part),
      );
    const content = projected.content;
    const contentChange =
      Array.isArray(content) &&
      content.length > 0 &&
      content.every(
        (part) =>
          isRecord(part) &&
          part.type === "diff" &&
          visible(part.path) &&
          noParentSegment(part.path) &&
          visible(part.newText) &&
          (part.oldText === null || (visible(part.oldText) && part.oldText !== part.newText)) &&
          Object.keys(part).every((key) => ["type", "path", "oldText", "newText"].includes(key)),
      );
    const cwdValue = inputFields?.cwd ?? inputFields?.workingDirectory;
    const cwd = typeof cwdValue === "string" ? cwdValue : null;
    const inputPath = [inputFields?.path, inputFields?.filePath].find(
      (part): part is string => typeof part === "string",
    );
    const locationPaths = Array.isArray(content)
      ? content
          .map((part) => (isRecord(part) ? part.path : undefined))
          .filter((part): part is string => typeof part === "string")
      : inputPath
        ? [inputPath]
        : [];
    const consistentChanges =
      !inputChange ||
      !contentChange ||
      (Array.isArray(content) &&
        content.length === 1 &&
        inputFields?.oldText === content[0]?.oldText &&
        inputFields?.newText === content[0]?.newText &&
        (!inputPath ||
          (typeof content[0]?.path === "string" &&
            samePermissionPath(inputPath, content[0].path, cwd))));
    actionVisible =
      Boolean(inputChange || contentChange) &&
      consistentChanges &&
      (input === undefined || inputChange) &&
      (content === undefined || contentChange) &&
      (inputFields?.path === undefined ||
        inputFields.filePath === undefined ||
        (typeof inputFields.path === "string" &&
          typeof inputFields.filePath === "string" &&
          samePermissionPath(inputFields.path, inputFields.filePath, cwd))) &&
      (cwdValue === undefined ||
        (typeof cwdValue === "string" &&
          visible(cwdValue) &&
          path.isAbsolute(cwdValue) &&
          noParentSegment(cwdValue))) &&
      (!inputPath || (visible(inputPath) && noParentSegment(inputPath))) &&
      permissionLocationsMatch(projected.locations, locationPaths, cwd);
  }
  const hasAction =
    (isRecord(projected.rawInput) &&
      !containsRedacted(projected.rawInput) &&
      visibleActionDetail(projected.rawInput)) ||
    (Array.isArray(projected.content) &&
      !containsRedacted(projected.content) &&
      visibleActionDetail(projected.content));
  return {
    value: projected,
    supported: actionVisible && hasAction,
  };
}

export type PermissionState = AcpPermission & {
  id: AcpId;
  turnId: string;
  supported: boolean;
  toolCall: Record<string, unknown>;
  agentDescription?: string;
  rejectOnce?: string;
  availableDecisions: string[];
  unsupportedReason: string | null;
};
export function antigravityPermissionState(
  id: AcpId,
  key: string,
  sessionId: string,
  turnId: string,
  request: AcpPermission,
  cli: boolean,
): PermissionState {
  // The tool name in ACP permission frames does not establish the originating MCP endpoint.
  if (
    request.options.some(
      (option) =>
        !option.name.trim() ||
        Buffer.byteLength(option.name) > 512 ||
        !option.kind.trim() ||
        Buffer.byteLength(option.kind) > 256,
    )
  )
    throw new Error("invalid Antigravity permission presentation");
  const offered = cli
    ? ["allow_once", "reject_once"].flatMap(
        (kind) => unambiguousAcpPermissionOption(request, kind) ?? [],
      )
    : request.options;
  const projected = projectPermissionToolCall(
    cli ? normalizeCliToolCall(request.toolCall) : request.toolCall,
    cli,
  );
  const toolCall = projected.value ?? { toolCallId: "[unavailable]" };
  const idSupported =
    typeof id === "bigint" ? id >= -(1n << 53n) + 1n && id <= (1n << 53n) - 1n : safeWebField(key);
  const usable = idSupported
    ? offered.filter(
        ({ kind, optionId }) =>
          safeWebField(optionId) && (projected.supported || kind === "reject_once"),
      )
    : [];
  const supported = usable.length > 0;
  const rejectOnce = unambiguousAcpPermissionOption(request, "reject_once")?.optionId;
  const options = usable.map(({ optionId, name, kind }) => ({
    optionId,
    name: sanitizeHandoffExport(name, "markdown").slice(0, 512),
    kind: sanitizeHandoffExport(kind, "markdown").slice(0, 256),
  }));
  const originalTitle = request.toolCall.title;
  return {
    sessionId,
    options,
    toolCall,
    ...(typeof originalTitle === "string" &&
    originalTitle.trim() &&
    !originalTitle.includes("\0") &&
    Buffer.byteLength(originalTitle, "utf8") <= 16 * 1024 &&
    sanitizeHandoffExport(originalTitle, "markdown") === originalTitle
      ? { agentDescription: originalTitle }
      : {}),
    id,
    turnId,
    supported,
    rejectOnce,
    unsupportedReason: supported
      ? null
      : !projected.supported
        ? "incomplete-operation-details"
        : !idSupported
          ? "unsupported-request-id"
          : "unsupported-option-id",
    availableDecisions: usable.map(({ optionId }) => optionId),
  };
}
