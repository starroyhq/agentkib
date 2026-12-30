import { submitProtectedReport } from "./lead-report-submit.js";
import {
  acknowledgeReport,
  loadReportMessageId,
  markOutboxUnknown,
} from "./lead-report-receipts.js";
import { recordInputMessage } from "./native-input-receipts.js";

/** Submits the next waiting message once the terminal is verified idle: steers, then the queue. */
async function identity(state, controls) {
  return controls.identity.refresh(state);
}

export async function dispatchOutbox($, state, controls) {
  const { writable, waitingState, terminalReportHeld, submitRequest } = controls;
  if (
    state.dispatching ||
    state.pendingSend ||
    state.unconfirmedReport ||
    !writable(state) ||
    !state.connection ||
    state.connection.initialSnapshot ||
    state.connection.leaseId === "reconnecting" ||
    state.currentTurnId ||
    !state.activityVerified ||
    state.nativeWorking !== false
  )
    return;
  const ready = (item) =>
    item.status === "pending" &&
    item.retryRevision !== state.revision &&
    (!item.leadReport || !terminalReportHeld(state, item)) &&
    (!item.reportReceiptKey || (!waitingState(state) && (item.retryReportAt ?? 0) <= Date.now()));
  const item =
    state.outbox.find((entry) => entry.kind === "steer" && entry.turnId === null && ready(entry)) ??
    state.outbox.find((entry) => entry.kind === "queue" && ready(entry));
  // Older Runtimes keep the intake acknowledgment protocol. New ones keep the
  // report until the plugin sends a durable, verified native-turn receipt.
  if (!item || (item.leadReport && state.takenReports.has(item.id))) return;
  const connection = state.connection;
  try {
    await identity(state, controls);
  } catch {
    return;
  }
  if (
    state.connection !== connection ||
    state.dispatching ||
    state.pendingSend ||
    state.unconfirmedReport ||
    !writable(state) ||
    state.currentTurnId ||
    !state.activityVerified ||
    state.nativeWorking !== false ||
    !state.outbox.includes(item) ||
    !ready(item)
  )
    return;
  const pending = {
    text: item.nativeReportText ?? item.text,
    requestId: item.requestId,
    expectedRevision: state.revision,
    observed: false,
    competing: false,
    turnId: null,
    report: item.leadReport ? item : null,
    reportAppended: false,
  };
  state.pendingSend = pending;
  state.dispatching = item;
  item.status = "dispatching";
  state.dirty = true;
  let nativeInvoked = false;
  try {
    if (item.reportReceiptKey) {
      const protectedAttempt = typeof item.submitAttemptId === "string";
      const receipt = await $.store.get(item.reportReceiptKey);
      if (receipt === "delivered") {
        await loadReportMessageId(state, item, (key) => $.store.get(key));
        acknowledgeReport(state, item);
        return;
      }
      if (
        receipt != null &&
        receipt !== "ready" &&
        !(receipt === "submitting" && !protectedAttempt && item.reportNotSubmitted)
      ) {
        markOutboxUnknown(state, item, pending);
        return;
      }
      // Compatibility: New hosts reserve the write through the grant. Legacy hosts retain the
      // submitting marker that lets reload recovery inspect native history.
      if (protectedAttempt) await $.store.set(item.reportReceiptKey, "ready");
      else {
        item.reportNotSubmitted = true;
        await $.store.set(item.reportReceiptKey, "submitting");
      }
      if (
        state.connection !== connection ||
        state.revision !== pending.expectedRevision ||
        pending.competing ||
        !writable(state) ||
        waitingState(state) ||
        terminalReportHeld(state, item)
      ) {
        await $.store.set(item.reportReceiptKey, "ready");
        item.status = "pending";
        return;
      }
      if (!protectedAttempt) item.reportNotSubmitted = false;
    }
    const invoke = () => {
      nativeInvoked = true;
      return $.prompt.submit({ text: pending.text, asUser: true });
    };
    const submitted =
      item.leadReport && item.submitAttemptId
        ? await submitProtectedReport(
            state,
            item,
            () =>
              state.connection === connection &&
              !state.needsReconnect &&
              !state.closed &&
              state.pendingSend === pending &&
              !pending.competing &&
              state.revision === pending.expectedRevision &&
              writable(state) &&
              !waitingState(state) &&
              !terminalReportHeld(state, item) &&
              !state.currentTurnId &&
              state.activityVerified &&
              state.nativeWorking === false &&
              state.outbox.includes(item),
            submitRequest,
            invoke,
          )
        : await invoke();
    if (!nativeInvoked) {
      state.outbox = state.outbox.filter((entry) => entry !== item);
      state.takenReports.delete(item.id);
      if (item.reportReceiptKey) await $.store.set(item.reportReceiptKey, "ready");
      return;
    }
    if (!state.outbox.includes(item)) return;
    if (
      submitted?.drop &&
      !item.reportTurnVerified &&
      !item.nativeReportAppended &&
      !pending.reportAppended &&
      (!pending.report || !pending.turnId)
    ) {
      // A terminal prompt entered first or a hook refused it. Try again once the
      // session has changed since this attempt, never in a loop against the same
      // state. A terminal turn that ran first has already changed it.
      if (item.leadReport) {
        markOutboxUnknown(state, item, pending);
        return;
      }
      item.status = "pending";
      item.retryRevision = pending.reportHeld ? null : pending.expectedRevision;
    } else if (
      state.pendingSend === pending &&
      pending.observed &&
      !pending.competing &&
      pending.turnId &&
      submitted?.text === pending.text
    ) {
      if (item.reportReceiptKey) {
        // The new protocol needs native row attribution as well as turn start.
        markOutboxUnknown(state, item, pending);
      } else {
        if (item.kind === "steer")
          recordInputMessage(state, item.id, item.requestId, pending.messageId);
        state.outbox = state.outbox.filter((entry) => entry !== item);
      }
    } else {
      markOutboxUnknown(state, item, pending);
    }
  } catch {
    if (state.outbox.includes(item)) {
      if (item.reportReceiptKey && !nativeInvoked) {
        item.status = "pending";
        item.retryReportAt = Date.now() + 5_000;
      } else markOutboxUnknown(state, item, pending);
    }
  } finally {
    if (state.pendingSend === pending) state.pendingSend = null;
    if (state.dispatching === item) state.dispatching = null;
    state.dirty = true;
  }
}
