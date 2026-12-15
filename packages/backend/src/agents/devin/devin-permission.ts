import path from "node:path";
import { stringifyAcpJson } from "../../acp-json";
import type { LeadToolRegistration } from "../../orchestration-endpoint";
import { sanitizeHandoffExport } from "../../session-handoff";
import { acpPermissionLine } from "../acp/permission-request";

const MAX_APPROVAL_FIELD_BYTES = 16 * 1024;
const callKeys = [
  "toolCallId",
  "name",
  "title",
  "kind",
  "rawInput",
  "content",
  "locations",
  "_meta",
];
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const only = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const plain = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
const empty = (value: unknown) => value === undefined || (Array.isArray(value) && !value.length);

function samePath(left: string, right: string): boolean {
  return (
    left === right ||
    (path.isAbsolute(left) &&
      path.isAbsolute(right) &&
      ![left, right].some((value) => value.split(path.sep).includes("..")) &&
      path.normalize(left) === path.normalize(right))
  );
}

function locationsWithLines(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((item: unknown) => {
    const location = record(item);
    if (!location || location.line === undefined) return item;
    const line = acpPermissionLine(location.line);
    return line === undefined ? item : { ...location, line };
  });
}

function sameJson(native: unknown, presented: unknown): boolean {
  if (native === undefined) return presented === undefined;
  if (presented === undefined) return false;
  return stringifyAcpJson(native) === stringifyAcpJson(presented);
}

function normalizeMcpInput(value: unknown): unknown {
  if (typeof value === "bigint" && Number.isSafeInteger(Number(value))) return Number(value);
  if (Array.isArray(value)) return value.map(normalizeMcpInput);
  const object = record(value);
  return object
    ? Object.fromEntries(
        Object.entries(object).map(([key, item]) => [key, normalizeMcpInput(item)]),
      )
    : value;
}

function projectJson(value: unknown): unknown {
  if (value === undefined) return;
  try {
    const raw = JSON.stringify(value);
    if (Buffer.byteLength(raw) <= MAX_APPROVAL_FIELD_BYTES)
      return JSON.parse(sanitizeHandoffExport(raw, "json")) as unknown;
  } catch {
    // No approval may rely on a field that could not be projected completely.
  }
}

function manualOperation(
  kind: unknown,
  input: Record<string, unknown>,
  locations: unknown,
): boolean {
  if (kind === "execute") {
    return (
      only(input, ["command", "cwd"]) &&
      plain(input.command) &&
      (input.cwd === undefined || (plain(input.cwd) && path.isAbsolute(input.cwd))) &&
      empty(locations)
    );
  }
  if (kind !== "read" || !only(input, ["path"]) || !plain(input.path)) return false;
  const target = input.path;
  return (
    locations === undefined ||
    (Array.isArray(locations) &&
      locations.every((item: unknown) => {
        const location = record(item);
        return (
          location &&
          only(location, ["path", "line"]) &&
          plain(location.path) &&
          samePath(location.path, target) &&
          (location.line === undefined || acpPermissionLine(location.line) !== undefined)
        );
      }))
  );
}

export function devinPermissionEvidence(
  source: Record<string, unknown>,
  lead: LeadToolRegistration | null,
) {
  const meta = record(source._meta);
  const rule = meta?.["cognition.ai/permissionRule"];
  const isMcp = typeof rule === "string" && rule.startsWith("mcp__");
  const toolName = isMcp
    ? lead?.toolNames.find((name) => rule === `mcp__${lead.serverName}__${name}`)
    : undefined;
  const text = (value: unknown, limit: number) =>
    plain(value) ? sanitizeHandoffExport(value, "markdown").slice(0, limit) : undefined;
  const locations = locationsWithLines(source.locations);
  const rawInput = toolName ? normalizeMcpInput(source.rawInput) : source.rawInput;
  const presented: Record<string, unknown> = {
    toolCallId: text(source.toolCallId, 4096) ?? "[unavailable]",
    title: text(source.title, 512) ?? text(rule, 512) ?? "Devin",
  };
  for (const [key, value] of [
    ["kind", text(source.kind, 64)],
    ["rawInput", projectJson(rawInput)],
    ["content", projectJson(source.content)],
    ["locations", projectJson(locations)],
  ] as const)
    if (value !== undefined) presented[key] = value;
  const input = record(source.rawInput);
  // The project rule is a claim about this exact call, not an authority for alternate inputs.
  // MCP JSON integers may be represented as bigint by ACP and as numbers by the endpoint.
  const projectedInput = record(presented.rawInput);
  const registrationMatches =
    toolName !== undefined &&
    source.kind === "other" &&
    (source.name === undefined || source.name === toolName || source.name === rule) &&
    (source.title === toolName || source.title === rule) &&
    empty(locations) &&
    projectedInput !== undefined &&
    lead?.validateToolInput?.(toolName, projectedInput) === true;
  const known =
    !!input &&
    only(source, callKeys) &&
    (source._meta === undefined ||
      (!!meta && only(meta, ["cognition.ai/permissionRule"]) && plain(rule))) &&
    empty(source.content) &&
    plain(source.toolCallId) &&
    source.toolCallId === presented.toolCallId &&
    source.kind === presented.kind &&
    sameJson(rawInput, presented.rawInput) &&
    sameJson(locations, presented.locations) &&
    (isMcp
      ? registrationMatches
      : source.name === undefined && manualOperation(source.kind, input, locations));
  const presentation = isMcp ? ("mcp" as const) : ("tool" as const);
  return { presented, known, projectTool: registrationMatches, presentation };
}
