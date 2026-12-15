import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  parseRemoteErrorCode,
  type ConversationEvent,
} from "@agentkib/web-client";
import { normalizeProjectAgentLocale, projectAgentReasonPhrase } from "./project-agent-reasons";
import type { ToolDetailView } from "./tool-details";
import { workerReportCopy } from "./worker-report-copy";

const names = {
  "zh-CN": { raw: "原始参数", paused: "已暂停继续", unverified: "状态未确认" },
  "zh-Hant": { raw: "原始參數", paused: "已暫停繼續", unverified: "狀態未確認" },
  "en-US": { raw: "Raw parameters", paused: "Continuation paused", unverified: "State unverified" },
  "ja-JP": { raw: "元のパラメーター", paused: "続行を一時停止中", unverified: "状態未確認" },
};

// Preflight can refuse before a dispatch is recorded. Only read the outcome from a complete
// bridge reply. Bare reasons and incomplete previews do not establish whether anything was sent.
function preflightReceipt(tool: ToolDetailView, untypedOutput: string | null | undefined) {
  const outputs = tool.content?.filter(
    (entry) => entry.type === "text" && entry.label === "output",
  );
  const output = outputs?.[0];
  const text =
    output?.type === "text" && outputs?.length === 1 && !output.truncated
      ? output.text
      : untypedOutput;
  if (!text || text.length > 16 * 1024) return;
  try {
    const result: unknown = JSON.parse(text);
    if (!result || typeof result !== "object" || Array.isArray(result)) return;
    if (!("accepted" in result) || result.accepted !== false || !("controlOutcome" in result))
      return;
    const status = result.controlOutcome;
    if (
      status !== REMOTE_CONTROL_OUTCOMES.notDispatched &&
      status !== REMOTE_CONTROL_OUTCOMES.unknown
    )
      return;
    if (
      status === REMOTE_CONTROL_OUTCOMES.notDispatched &&
      "outcome" in result &&
      result.outcome === "unknown"
    )
      return;
    const reason =
      "reason" in result && typeof result.reason === "string" ? result.reason : undefined;
    return { status, reason };
  } catch {
    return undefined;
  }
}

export function workerDispatchToolFailure(
  event: {
    worker_dispatch?: ConversationEvent["worker_dispatch"];
    content?: string | null;
    tool?: ToolDetailView;
    truncated?: boolean;
  },
  tool: ToolDetailView,
  failed: boolean,
  locale: string,
) {
  const mcp = tool.mcp;
  if (
    mcp?.tool !== "worker_send" ||
    (mcp.server !== "agentkib_workers" && mcp.server !== "agentkib-bridge")
  )
    return;
  const projection = event.worker_dispatch;
  const recorded =
    projection?.direction === "sent" && projection.source === "worker-send" && projection.status
      ? projection
      : undefined;
  const receipt =
    recorded ??
    (!event.truncated ? preflightReceipt(tool, event.tool ? undefined : event.content) : undefined);
  const status = receipt?.status;
  if (
    !failed &&
    status !== REMOTE_CONTROL_OUTCOMES.notDispatched &&
    status !== REMOTE_CONTROL_OUTCOMES.unknown
  )
    return;

  const copy = names[normalizeProjectAgentLocale(locale)];
  if (status === REMOTE_CONTROL_OUTCOMES.unknown)
    return {
      text: projectAgentReasonPhrase(locale, REMOTE_ERROR_CODES.controlOutcomeUnconfirmed),
      raw: copy.raw,
    };
  if (status !== REMOTE_CONTROL_OUTCOMES.notDispatched)
    return { text: projectAgentReasonPhrase(locale, undefined), raw: copy.raw };

  const reason = parseRemoteErrorCode(receipt?.reason);
  const phrase =
    reason === REMOTE_ERROR_CODES.controlOutcomeUnconfirmed
      ? copy.paused
      : reason === REMOTE_ERROR_CODES.sessionUnavailable ||
          reason === REMOTE_ERROR_CODES.sessionOpenElsewhere ||
          reason === REMOTE_ERROR_CODES.controlPreflightRejected
        ? copy.unverified
        : reason && projectAgentReasonPhrase(locale, reason);
  return { text: workerReportCopy(locale).descriptions.deferredRefused(phrase), raw: copy.raw };
}
