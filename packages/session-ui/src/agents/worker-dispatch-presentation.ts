import {
  REMOTE_CONTROL_OUTCOMES,
  continuationArchiveTool,
  projectPublicToolOutput,
  type PublicToolSource,
  workerControlAgyName,
  workerControlMcpName,
  workerDispatchReceiptText,
  workerReceiptProjectionNotice,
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
  if (/^antigravity-update-\d+(?:-result)?$/.test(event.id)) {
    const name = workerControlAgyName(event.tool_name);
    if (name) return { name, replay: true };
  }
}

function eventOutput(event: ConversationEvent) {
  if (!event.tool)
    return event.ephemeral ? undefined : { text: event.content, truncated: event.truncated };
  const outputs = event.tool.content?.filter(
    (entry) => entry.type === "text" && entry.label === "output",
  );
  const first = outputs?.[0];
  if (outputs?.length === 1 && first?.type === "text")
    return {
      text: first.text,
      truncated: !!(first.truncated || event.tool.truncated || event.truncated),
    };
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
  const source: PublicToolSource = archive
    ? { kind: "archive" }
    : operation
      ? { kind: "worker", operation, replay: native?.replay }
      : { kind: "ordinary" };
  const failedTool = failed.test(event.tool_status?.trim() ?? "");
  // Inputs and mid-flight ACP results cannot establish terminal receipt evidence.
  const terminal = failedTool || event.tool_status === "completed";
  const result = eventOutput(event);
  const describeReason = (reason: string) => projectAgentReasonPhrase(locale, reason);
  const recordedReceipt =
    recorded?.status === REMOTE_CONTROL_OUTCOMES.notDispatched ||
    recorded?.status === REMOTE_CONTROL_OUTCOMES.unknown
      ? { ...recorded, status: recorded.status }
      : undefined;
  const unverified = event.ephemeral && !result;
  const raw = result?.text ?? (unverified ? "" : (event.content ?? ""));
  const projectionInput = recordedReceipt
    ? workerDispatchReceiptText(recordedReceipt, locale, describeReason, operation)
    : raw;
  const shown = projectPublicToolOutput(projectionInput, source, {
    locale,
    describeReason,
    completeness:
      (result?.truncated || !terminal || unverified || (event.tool && !result)) && !recordedReceipt
        ? "fragment"
        : "complete",
    requireResult: failedTool && !recordedReceipt,
  });
  const receipt = recordedReceipt ?? shown.receipt;
  if (!shown.changed && !receipt && !shown.redacted && shown.kind !== "structured") return event;
  const blocked = failedTool || !!receipt;
  const original =
    event.tool ??
    (event.content?.trim()
      ? {
          kind: "other" as const,
          content: [{ type: "text" as const, text: event.content, truncated: event.truncated }],
        }
      : undefined);
  const { worker_dispatch, ...display } = event;
  const truncated = shown.kind === "omitted" || !!result?.truncated;
  const text =
    archive && shown.kind !== "omitted"
      ? `${workerReceiptProjectionNotice(locale)}\n${shown.text}`
      : shown.text;
  const ordinary = source.kind === "ordinary";
  return {
    ...display,
    tool_name: ordinary || mcp || archive ? event.tool_name : operation,
    tool_status: blocked ? "failed" : event.tool_status,
    content: text,
    truncated,
    tool: {
      kind: "other",
      mcp: event.tool?.mcp,
      content: [{ type: "text", text, truncated }],
    },
    worker_dispatch:
      worker_dispatch?.direction === "sent"
        ? { ...worker_dispatch, reason: undefined }
        : worker_dispatch,
    ...(!ordinary &&
      !unverified &&
      original && {
        [toolRawParameters]: {
          label: rawLabels[normalizeProjectAgentLocale(locale)],
          tool: {
            ...original,
            content: original.content?.map((entry) =>
              entry.type === "text"
                ? { ...entry, text: projectPublicToolOutput(entry.text, { kind: "ordinary" }).text }
                : entry,
            ),
          },
        },
      }),
  };
}
