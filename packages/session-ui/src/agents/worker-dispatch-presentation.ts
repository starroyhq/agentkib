import {
  REMOTE_CONTROL_OUTCOMES,
  continuationArchiveTool,
  projectArchiveWorkerReceipts,
  readWorkerDispatchRefusal,
  workerControlAgyName,
  workerControlMcpName,
  workerDispatchReceiptText,
  type ConversationEvent,
} from "@agentkib/web-client";
import { normalizeProjectAgentLocale, projectAgentReasonPhrase } from "../project-agent-reasons";
import type { ToolEventView } from "../tool-details";

const rawLabels = {
  "zh-CN": "原始参数",
  "zh-Hant": "原始參數",
  "en-US": "Raw parameters",
  "ja-JP": "元のパラメーター",
};

// These are the durable result row identities assigned by the native projections.
function nativeWorkerTool(event: ConversationEvent) {
  if (event.tool) return;
  if (event.id.startsWith("dsh-tool:") && /^worker_[a-z_]+$/.test(event.tool_name ?? ""))
    return { name: event.tool_name!, replay: false };
  if (/^antigravity-update-\d+-result$/.test(event.id)) {
    const name = workerControlAgyName(event.tool_name);
    if (name) return { name, replay: true };
  }
}

function eventOutput(event: ConversationEvent) {
  if (event.truncated || event.ephemeral) return;
  if (!event.tool) return event.content;
  if (event.tool.truncated) return;
  const outputs = event.tool.content?.filter(
    (entry) => entry.type === "text" && entry.label === "output",
  );
  const first = outputs?.[0];
  if (outputs?.length === 1 && first?.type === "text" && !first.truncated) return first.text;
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
  const native = nativeWorkerTool(event);
  const mcp = workerControlMcpName(event.tool_name, event.tool?.mcp);
  const operation = mcp ?? native?.name ?? (recorded ? "worker_send" : undefined);
  const archive = continuationArchiveTool(event.tool_name, event.tool?.mcp);
  if (!operation && !archive) return event;
  const failedTool = failed.test(event.tool_status?.trim() ?? "");
  // Live calls can contain input in the same field as a result. Only terminal rows may
  // contribute receipt evidence, even if an input happens to look like a receipt.
  const terminal = failedTool || event.tool_status === "completed";
  const output = terminal ? eventOutput(event) : undefined;
  const archiveText = archive ? projectArchiveWorkerReceipts(output, locale) : undefined;
  const evidence =
    recorded ?? (operation ? readWorkerDispatchRefusal(output, native?.replay) : undefined);
  const status = evidence?.status;
  const receipt =
    status === REMOTE_CONTROL_OUTCOMES.notDispatched || status === REMOTE_CONTROL_OUTCOMES.unknown
      ? { ...evidence, status }
      : undefined;
  const blocked = failedTool || !!receipt;
  if (archive ? !archiveText : !blocked && !(terminal && event.truncated && !recorded))
    return event;

  const original =
    event.tool ??
    (event.content?.trim()
      ? {
          kind: "other" as const,
          content: [{ type: "text" as const, text: event.content, truncated: event.truncated }],
        }
      : undefined);
  const { worker_dispatch, ...display } = event;
  const text =
    archiveText ??
    workerDispatchReceiptText(
      receipt,
      locale,
      (reason) => projectAgentReasonPhrase(locale, reason),
      operation,
    );
  return {
    ...display,
    tool_name: mcp || archive ? event.tool_name : operation,
    tool_status: blocked ? "failed" : event.tool_status,
    content: text,
    truncated: false,
    tool: { kind: "other", mcp: event.tool?.mcp, content: [{ type: "text", text }] },
    worker_dispatch:
      worker_dispatch?.direction === "sent"
        ? { ...worker_dispatch, reason: undefined }
        : worker_dispatch,
    ...(original && {
      [toolRawParameters]: {
        label: rawLabels[normalizeProjectAgentLocale(locale)],
        tool: original,
      },
    }),
  };
}
