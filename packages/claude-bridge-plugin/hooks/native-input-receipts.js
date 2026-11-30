import { validNativeMessageId } from "./lead-report-receipts.js";

export const INPUT_MESSAGE_IDS_FEATURE = "input-message-ids";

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
export function observeNativePromptAppend(state, event) {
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
    if (pending.report && user) pending.reportAppended = true;
  } else if (pending) {
    pending.competing = true;
  }
}
