import { protectedReportAppended } from "./lead-report-submit.js";
import { CLAUDE_BRIDGE_REPORT_FIRST_FRAME_FEATURE } from "./compatibility.js";
import { validNativeMessageId } from "./lead-report-receipts.js";

const INPUT_MESSAGE_IDS_FEATURE = "input-message-ids";
export const NATIVE_INPUT_FEATURES = [
  INPUT_MESSAGE_IDS_FEATURE,
  CLAUDE_BRIDGE_REPORT_FIRST_FRAME_FEATURE,
];

export function inputMessageEvidence(inputRequestId, messageId) {
  if (validNativeMessageId(inputRequestId) && validNativeMessageId(messageId))
    return { inputRequestId, messageId };
}

export function recordInputMessage(state, commandId, inputRequestId, messageId) {
  const entry = state.results.get(commandId);
  const identity = inputMessageEvidence(inputRequestId, messageId);
  if (!entry || !identity) return;
  const evidence = { ...entry.result, ...identity };
  entry.result = evidence;
  state.unacknowledgedResults.set(commandId, evidence);
}

export function inputResultForHost(result, features) {
  const { inputRequestId, messageId, ...base } = result;
  return features?.includes(INPUT_MESSAGE_IDS_FEATURE) && messageId
    ? { ...base, inputRequestId, messageId }
    : base;
}

/** Bind an engine-stamped prompt to the bridge input it came from. */
function observeNativePromptAppend(state, event) {
  if (event.agentId !== undefined || (event.door !== "prompt" && event.door !== "queue")) return;
  const pending = state.pendingSend ?? state.unconfirmedReport;
  const text = Array.isArray(event.message?.content)
    ? event.message.content
        .filter((block) => block?.type === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join("\n")
    : "";
  const fromPlugin =
    event.origin?.kind === "plugin" &&
    event.origin.name === "agentkib-bridge" &&
    event.door === "prompt";
  const user = event.message?.type === "user";
  if (fromPlugin && user) {
    const report = state.outbox.find(
      (item) => item.nativeReportText === text && item.status !== "pending",
    );
    if (report) {
      report.nativeReportAppended = true;
      if (validNativeMessageId(event.uuid)) report.reportMessageId = event.uuid;
    }
  }
  if (pending && fromPlugin && text === pending.text) {
    // Claude's re-entry guard skips the hook for a self-raised prompt.submit.
    pending.observed = true;
    if (user && validNativeMessageId(event.uuid)) pending.messageId = event.uuid;
    if (pending.report && user) {
      pending.reportAppended = true;
      protectedReportAppended(state, pending, event.uuid);
    }
  } else if (pending) {
    pending.competing = true;
  }
  if (
    fromPlugin &&
    user &&
    pending?.report?.reportReceiptKey &&
    !pending.competing &&
    pending.reportAppended &&
    pending.text === text &&
    state.outbox.includes(pending.report) &&
    validNativeMessageId(event.uuid)
  )
    return { reportId: pending.report.id, messageId: event.uuid };
}

export async function publishNativePromptAppend($, state, event, lease) {
  const evidence = observeNativePromptAppend(state, event);
  state.dirty = true;
  const connection = state.connection;
  // Compatibility: Older hosts bind report display when the turn is acknowledged.
  if (evidence && connection?.features?.includes(CLAUDE_BRIDGE_REPORT_FIRST_FRAME_FEATURE)) {
    try {
      await Promise.race([
        $.http.fetch("http://localhost/v1/report-message", {
          socketPath: state.socketPath,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + connection.token,
          },
          body: JSON.stringify({ ...lease(state), ...evidence }),
        }),
        $.clock.sleep(150),
      ]);
    } catch {
      // A missing display binding never changes the native append or receipt.
    }
  }
}
