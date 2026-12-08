import type { z } from "zod";
import type { managedControlSchema } from "../../sessions/control-admission";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { sessionMessageFits } from "@agentkib/runtime-protocol";
import { stableJson } from "../../sessions/control-admission";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function followerInput(
  input: unknown[] | undefined,
  text: string | undefined,
  resourceRefs: Array<{ kind: string; id?: string; relativePath?: string }> | undefined,
  maxTextBytes: number,
): Record<string, unknown>[] {
  if (input && text !== undefined) throw new Error("ambiguous-input");
  if (resourceRefs?.length) throw new Error("follower-resource-input-unsupported");
  const rows = input ? [...input] : text !== undefined ? [{ type: "text", text }] : [];
  if (rows.length === 0 || rows.length > 11) throw new Error("invalid-input-size");
  let textBytes = 0;
  const projected: Record<string, unknown>[] = [];
  for (const value of rows) {
    if (!isObject(value)) throw new Error("invalid-input-item");
    if (value.type === "text") {
      if (
        Object.keys(value).some((key) => !["type", "text", "text_elements"].includes(key)) ||
        typeof value.text !== "string" ||
        !value.text.trim() ||
        !sessionMessageFits(value.text) ||
        (value.text_elements !== undefined &&
          (!Array.isArray(value.text_elements) || value.text_elements.length !== 0))
      )
        throw new Error("invalid-text-input");
      textBytes += Buffer.byteLength(value.text, "utf8");
      projected.push({ type: "text", text: value.text, text_elements: [] });
      continue;
    }
    if (value.type !== "localImage" && value.type !== "mention")
      throw new Error("unsupported-input-kind");
    if (
      Object.keys(value).some((key) => !["type", "path", "name"].includes(key)) ||
      typeof value.path !== "string" ||
      value.path.length > 4096 ||
      !path.isAbsolute(value.path) ||
      value.path.split(path.sep).includes("..")
    )
      throw new Error("invalid-file-input");
    const resolved = realpathSync(value.path);
    const file = statSync(resolved);
    if (resolved !== value.path || !file.isFile()) throw new Error("invalid-input-path");
    if (value.type === "mention") {
      if (
        typeof value.name !== "string" ||
        !value.name ||
        Buffer.byteLength(value.name, "utf8") > 255
      )
        throw new Error("invalid-input-name");
      projected.push({ type: "mention", path: resolved, name: value.name });
    } else {
      projected.push({ type: "localImage", path: resolved });
    }
  }
  if (textBytes > maxTextBytes) throw new Error("text-too-large");
  if (Buffer.byteLength(JSON.stringify(projected), "utf8") > 64 * 1024)
    throw new Error("invalid-input-size");
  return projected;
}

export function managedRequestKey(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return stableJson(value);
}

export function managedAnswerPayload(
  questions: unknown[],
  answers: Record<string, string[]>,
): Record<string, unknown> {
  if (
    questions.length === 0 ||
    questions.length > 32 ||
    Object.keys(answers).length !== questions.length ||
    Buffer.byteLength(JSON.stringify(answers), "utf8") > 65_536
  )
    throw new Error("invalid-answers");
  const normalized: Record<string, unknown> = {};
  for (const value of questions) {
    if (!isObject(value) || typeof value.id !== "string") throw new Error("invalid-question-id");
    const choices = answers[value.id];
    if (
      !Array.isArray(choices) ||
      choices.length !== 1 ||
      typeof choices[0] !== "string" ||
      !choices[0].trim() ||
      Buffer.byteLength(choices[0], "utf8") > 8192
    )
      throw new Error("invalid-answer");
    const options = Array.isArray(value.options) ? value.options.filter(isObject) : [];
    if (value.allowCustom !== true && !options.some((option) => option.label === choices[0]))
      throw new Error("answer-not-offered");
    normalized[value.id] = { answers: choices };
  }
  return { answers: normalized };
}

export function codexCommandEvidence(
  request: z.infer<typeof managedControlSchema>,
  workspaceId: string,
) {
  return {
    operation: request.operation,
    turnId: request.turnId ?? null,
    nativeRequestId:
      request.operation === "approve"
        ? (request.approvalId ?? null)
        : request.operation === "answer"
          ? (request.questionId ?? null)
          : null,
    runtimeBootId: request.runtimeBootId,
    expectedRevision: request.expectedRevision,
    executionMode: "codex-managed",
    workspaceId,
    ...(request.historyInputHash ? { historyInputHash: request.historyInputHash } : {}),
  };
}

export function managedCommandContext(
  request: { operation: string },
  workspaceId: string,
): Record<string, unknown> {
  return {
    operation: request.operation,
    turnId: null,
    nativeRequestId: null,
    runtimeBootId: null,
    expectedRevision: null,
    executionMode: "codex-managed",
    workspaceId,
  };
}

export function normalizeManagedTier(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value !== "default" ? value : null;
}

export function assertCodexSessionName(name: string | undefined): asserts name is string {
  if (
    !name?.trim() ||
    Array.from(name).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    })
  )
    throw new Error("invalid-session-name");
}

export function boundedText(value: unknown, maxBytes: number): string | null {
  return typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= maxBytes &&
    !/\p{Cc}/u.test(value)
    ? value
    : null;
}
