import {
  HostReadRefusal,
  REMOTE_ERROR_CONTRACT,
  type RuntimeRpcError,
} from "@agentkib/runtime-protocol";
import { z } from "zod";
import { TaskAdmissionError } from "./task-executor";

export interface RpcResponse {
  jsonrpc: "2.0";
  id: unknown;
  result?: unknown;
  error?: RuntimeRpcError;
}

export class RpcFault extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

const declaredRpcFailures = new WeakSet<object>();

const historyReadClasses = new Set([
  "retryable-transient",
  "source-changed",
  "source-missing-or-unreadable",
  "scope-revoked",
  "limit-or-cursor",
  "fenced-unproven",
]);
const historyReadActions = new Set([
  "after-backoff",
  "refresh-source",
  "check-access",
  "fix-input",
  "manual-review",
]);

function historyReadFailureData(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== "object") return {};
  const value = error as Record<string, unknown>;
  const historyClass =
    typeof value.historyReadClass === "string" && historyReadClasses.has(value.historyReadClass)
      ? value.historyReadClass
      : undefined;
  const retryAction =
    typeof value.historyReadAction === "string" && historyReadActions.has(value.historyReadAction)
      ? value.historyReadAction
      : undefined;
  const attempts =
    typeof value.historyReadAttempts === "number" &&
    Number.isSafeInteger(value.historyReadAttempts) &&
    value.historyReadAttempts > 0
      ? value.historyReadAttempts
      : undefined;
  const reason =
    typeof value.historyReadReason === "string" && value.historyReadReason.length <= 128
      ? value.historyReadReason
      : undefined;
  return {
    ...(reason && { reason }),
    ...(historyClass && { historyClass }),
    ...(retryAction && { retryAction }),
    ...(attempts !== undefined && { historyReadAttempts: attempts }),
  };
}

function withHistoryReadFailureData(data: unknown, error: unknown) {
  const history = historyReadFailureData(error);
  return Object.keys(history).length === 0
    ? data
    : {
        ...(data && typeof data === "object" ? data : {}),
        ...history,
      };
}

/** In-process provenance for explicit protocol faults before serialization. */
export function isDeclaredRpcFailure(error: unknown): boolean {
  return !!error && typeof error === "object" && declaredRpcFailures.has(error);
}

export function rpcFailure(id: unknown, error: unknown) {
  const fault =
    error instanceof RpcFault
      ? new RpcFault(error.code, error.message, withHistoryReadFailureData(error.data, error))
      : new RpcFault(
          REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
          "AgentKib command failed",
          withHistoryReadFailureData(
            error instanceof HostReadRefusal
              ? error.rpcData()
              : {
                  detail: error instanceof Error ? error.message : "Backend operation failed",
                  ...(error instanceof TaskAdmissionError && { stage: "not-dispatched" }),
                },
            error,
          ),
        );
  const reply = {
    code: fault.code,
    message: fault.message,
    ...(fault.data === undefined ? {} : { data: fault.data }),
  };
  if (error instanceof RpcFault) declaredRpcFailures.add(reply);
  return { jsonrpc: "2.0" as const, id, error: reply };
}

export function invalidParams(detail: string): never {
  throw new RpcFault(
    REMOTE_ERROR_CONTRACT.rpcInvalidParams.ipc.rpcCode,
    "Invalid method parameters",
    {
      detail,
    },
  );
}

export function objectParams(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    invalidParams("Parameters must be an object");
  return value as Record<string, unknown>;
}

export function stringField(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string") invalidParams(`${key} must be a string`);
  return value;
}

export function unsignedField(value: unknown, key: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    invalidParams(`${key} must be a nonnegative integer`);
  return value;
}

export function parameters<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) invalidParams(parsed.error.message);
  return parsed.data;
}
export const optionalString = z.string().nullable().optional();
export const unsigned = z.number().int().nonnegative();
export const AGENTS = [
  "codex",
  "claude-code",
  "cursor",
  "opencode",
  "open-claw",
  "hermes",
  "grok-build",
  "antigravity",
  "deepseek-harness",
  "devin",
] as const;
export const agentSchema = z.enum(AGENTS);
