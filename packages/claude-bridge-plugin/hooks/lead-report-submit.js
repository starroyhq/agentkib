import { LEAD_REPORT_SUBMIT_PERMIT } from "./compatibility.js";
import { validNativeMessageId } from "./lead-report-receipts.js";

export const leadReportSubmitPath = "/v1/report-submit";
const pendingEvidence = new WeakMap();

// A hung bridge call must not keep the native outbox or the normal poll occupied.
export function protectedReportRoundTrip($, send) {
  return Promise.race([send(), $.clock.sleep(2_500).then(() => undefined)]);
}

// Compatibility: Only the current negotiated lease can submit automatic reports.
export function protectedReports(connection) {
  return connection?.features?.includes(LEAD_REPORT_SUBMIT_PERMIT) === true;
}

export function reportSubmitAttempt(connection, report) {
  return protectedReports(connection) && validNativeMessageId(report?.submitAttemptId)
    ? report.submitAttemptId
    : null;
}

function evidenceFor(state) {
  let entries = pendingEvidence.get(state);
  if (!entries) pendingEvidence.set(state, (entries = new Map()));
  return entries;
}

function remember(state, report, action, extra = {}) {
  const attemptId = report.submitAttemptId;
  if (!attemptId) return;
  const entries = evidenceFor(state);
  const entry = entries.get(attemptId) ?? {
    bindingId: report.submitBindingId,
    nativeId: report.submitNativeId,
    messages: [],
  };
  if (!entry.messages.some((message) => message.action === action))
    entry.messages.push({ action, attemptId, ...extra });
  entries.set(attemptId, entry);
  state.dirty = true;
}

export async function flushProtectedReportEvidence(state, connection, send) {
  if (!protectedReports(connection)) return;
  for (const [id, entry] of evidenceFor(state)) {
    if (state.connection !== connection) return;
    if (entry.bindingId !== connection.bindingId || entry.nativeId !== state.identity?.nativeId)
      continue;
    while (entry.messages.length && state.connection === connection) {
      const message = entry.messages[0];
      let reply;
      try {
        reply = await send(message);
      } catch {
        return;
      }
      if (reply?.recorded !== true) break;
      if (entry.messages[0] === message) entry.messages.shift();
    }
    // Retain the fence for abandoned attempts whose delayed offer can still arrive.
    if (!entry.messages.length && !entry.abandoned) evidenceFor(state).delete(id);
  }
}

export function canAcceptReportAttempt(state, attemptId) {
  return !evidenceFor(state).get(attemptId)?.abandoned;
}

export async function submitProtectedReport(state, report, assertLocal, request, invoke) {
  const attemptId = report.submitAttemptId;
  const entries = evidenceFor(state);
  if (!attemptId || report.submitConsumed || entries.get(attemptId)?.abandoned) return;
  let allowed = false;
  try {
    allowed = (await request({ action: "grant", attemptId }))?.allowed === true;
  } catch {
    // This call cannot consume a detached promise's result after it is discarded.
  }
  if (!allowed || entries.get(attemptId)?.abandoned || !assertLocal()) {
    remember(state, report, "abandoned");
    entries.get(attemptId).abandoned = true;
    return;
  }
  // From this flag to the engine call there is no Promise step or queued callback.
  report.submitConsumed = true;
  return invoke();
}

export function protectedReportAppended(state, pending, messageId) {
  if (!pending?.report?.submitConsumed || pending.competing || !validNativeMessageId(messageId))
    return;
  pending.report.protectedMessageId = messageId;
  remember(state, pending.report, "started", { messageId });
}

export function protectedReportTurn(state, report, turnId) {
  if (!report?.protectedMessageId || !validNativeMessageId(turnId)) return;
  remember(state, report, "delivered", { messageId: report.protectedMessageId, turnId });
}
