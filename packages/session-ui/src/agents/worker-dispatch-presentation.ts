import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  parseRemoteErrorCode,
  type ConversationEvent,
} from "@agentkib/web-client";
import { normalizeProjectAgentLocale, projectAgentReasonPhrase } from "../project-agent-reasons";
import type { ToolEventView } from "../tool-details";
import { workerReportCopy } from "../worker-report-copy";

const copies = {
  "zh-CN": { raw: "原始参数", paused: "已暂停继续", unverified: "状态未确认" },
  "zh-Hant": { raw: "原始參數", paused: "已暫停繼續", unverified: "狀態未確認" },
  "en-US": { raw: "Raw parameters", paused: "Continuation paused", unverified: "State unverified" },
  "ja-JP": { raw: "元のパラメーター", paused: "続行を一時停止中", unverified: "状態未確認" },
};

const maxOutputBytes = 16 * 1024;
const encoder = new TextEncoder();

function outputObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    if (value.length > maxOutputBytes || encoder.encode(value).length > maxOutputBytes) return;
    try {
      value = JSON.parse(value);
    } catch {
      return;
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function refusalEvidence(output: Record<string, unknown> | undefined) {
  if (output?.accepted !== false) return;
  const { controlOutcome: status, outcome, reason, operation, requestId } = output;
  if (
    status !== REMOTE_CONTROL_OUTCOMES.unknown &&
    (status !== REMOTE_CONTROL_OUTCOMES.notDispatched || outcome === "unknown")
  )
    return;
  return { status, reason, operation, requestId };
}

function bridgeRefusal(output: unknown, replayEnvelope: boolean) {
  const result = outputObject(output);
  if (
    !replayEnvelope ||
    !result ||
    Object.keys(result).length !== 2 ||
    !Object.hasOwn(result, "rawOutput") ||
    typeof result.contentText !== "string"
  )
    return refusalEvidence(result);

  const raw = outputObject(result.rawOutput);
  const text = outputObject(result.contentText);
  const a = refusalEvidence(raw);
  const b = refusalEvidence(text);
  if (raw && text) {
    for (const key of [
      "requestId",
      "operation",
      "accepted",
      "controlOutcome",
      "outcome",
      "reason",
    ]) {
      if (raw[key] !== undefined && text[key] !== undefined && raw[key] !== text[key]) return;
    }
  }
  return a ?? b;
}

function isBridgeDispatch(event: ConversationEvent) {
  const mcp = event.tool?.mcp;
  if (mcp)
    return (
      mcp.tool === "worker_send" &&
      (mcp.server === "agentkib_workers" || mcp.server === "agentkib-bridge")
    );
  return /^mcp__(agentkib_workers|agentkib-bridge)__worker_send$/.test(event.tool_name ?? "");
}

// These are the durable result row identities assigned by the corresponding native projections.
function nativeDispatchResult(event: ConversationEvent) {
  if (event.tool) return;
  if (event.tool_name === "worker_send" && event.id.startsWith("dsh-tool:")) return "direct";
  if (
    /^antigravity-update-\d+-result$/.test(event.id) &&
    /^(?:Run )?mcp_agentkib_workers_worker_send$/.test(event.tool_name ?? "")
  )
    return "replay";
}

function eventRefusal(event: ConversationEvent, native: ReturnType<typeof nativeDispatchResult>) {
  if (event.truncated || event.ephemeral) return;
  if (!event.tool) return bridgeRefusal(event.content, native === "replay");
  if (event.tool.truncated) return;
  const outputs = event.tool.content?.filter(
    (entry) => entry.type === "text" && entry.label === "output",
  );
  const first = outputs?.[0];
  if (outputs?.length === 1 && first?.type === "text" && !first.truncated)
    return bridgeRefusal(first.text, false);
}

function refusalPhrase(locale: string, status: string | undefined, rawReason: unknown) {
  if (status === REMOTE_CONTROL_OUTCOMES.unknown)
    return projectAgentReasonPhrase(locale, REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
  if (status !== REMOTE_CONTROL_OUTCOMES.notDispatched)
    return projectAgentReasonPhrase(locale, undefined);

  const copy = copies[normalizeProjectAgentLocale(locale)];
  const reason = typeof rawReason === "string" ? parseRemoteErrorCode(rawReason) : undefined;
  const phrase =
    reason === REMOTE_ERROR_CODES.controlOutcomeUnconfirmed
      ? copy.paused
      : reason === REMOTE_ERROR_CODES.sessionUnavailable ||
          reason === REMOTE_ERROR_CODES.sessionOpenElsewhere ||
          reason === REMOTE_ERROR_CODES.controlPreflightRejected
        ? copy.unverified
        : reason && projectAgentReasonPhrase(locale, reason);
  return workerReportCopy(locale).descriptions.deferredRefused(phrase);
}

/** The raw disclosure is local view metadata, never a field on a host event. */
export const toolRawParameters = Symbol("tool raw parameters");
type DisplayEvent = ConversationEvent & Pick<ToolEventView, typeof toolRawParameters>;

const failed = /^(?:failed|failure|error|errored)$/i;

/** Normalizes the visible transcript before grouping, naming, or copying tool results.
 * Original tool details are supplied only to the explicitly labeled diagnostic disclosure.
 */
export function projectWorkerDispatchTool(event: ConversationEvent, locale: string): DisplayEvent {
  if (event.kind !== "tool-summary" || event.questionnaire) return event;
  const projection = event.worker_dispatch;
  const recorded =
    projection?.direction === "sent" && projection.source === "worker-send" && projection.status
      ? projection
      : undefined;
  const native = nativeDispatchResult(event);
  if (!recorded && !native && !isBridgeDispatch(event)) return event;
  const failedTool = failed.test(event.tool_status?.trim() ?? "");
  // Live calls can contain input in the same field as a result. Only terminal rows may
  // contribute receipt evidence, even if an input happens to look like a receipt.
  const terminal = failedTool || event.tool_status === "completed";
  const receipt = recorded ?? (terminal ? eventRefusal(event, native) : undefined);
  const status = receipt?.status;
  const blocked =
    failedTool ||
    status === REMOTE_CONTROL_OUTCOMES.notDispatched ||
    status === REMOTE_CONTROL_OUTCOMES.unknown;
  if (!blocked && !(terminal && event.truncated && !recorded)) return event;

  const original =
    event.tool ??
    (event.content?.trim()
      ? {
          kind: "other" as const,
          content: [{ type: "text" as const, text: event.content, truncated: event.truncated }],
        }
      : undefined);
  const { worker_dispatch, ...display } = event;
  const phrase = refusalPhrase(locale, status, receipt?.reason);
  return {
    ...display,
    tool_name: isBridgeDispatch(event) ? event.tool_name : "worker_send",
    tool_status: blocked ? "failed" : event.tool_status,
    content: phrase,
    truncated: false,
    tool: { kind: "other", mcp: event.tool?.mcp, content: [{ type: "text", text: phrase }] },
    worker_dispatch:
      worker_dispatch?.direction === "sent"
        ? { ...worker_dispatch, reason: undefined }
        : worker_dispatch,
    ...(original && {
      [toolRawParameters]: {
        label: copies[normalizeProjectAgentLocale(locale)].raw,
        tool: original,
      },
    }),
  };
}
