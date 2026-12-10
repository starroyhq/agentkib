import { projectContextUsage } from "../../context-usage";
import { managedSessionHasUnknownCommands } from "../../managed-ledger";
import type { CodexExternalTurns } from "./codex-external-turns";
import { ManagedCodexState } from "./managed-codex-state";
import type { ManagedRecord } from "./managed-records";

export function inactiveCodexForkRefusal(
  request: { requestId: string; expectedRevision: number },
  source: ManagedRecord,
  state: {
    dataDir: string;
    runtimeBootId: string;
    preflight: string | null;
    retiring: boolean;
    revision: number | null | undefined;
  },
) {
  const reason =
    state.preflight ??
    (state.retiring ? "control-outcome-unconfirmed" : null) ??
    (source.archived
      ? "session-archived"
      : managedSessionHasUnknownCommands(state.dataDir, source.id)
        ? "control-outcome-unconfirmed"
        : request.expectedRevision !== (state.revision ?? source.snapshot?.revision ?? 0)
          ? "stale-or-disabled-control"
          : null);
  if (reason)
    return {
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason,
      requestId: request.requestId,
      sessionId: source.id,
      runtimeBootId: state.runtimeBootId,
    };
}

export function projectInactiveCodexLive(
  record: ManagedRecord,
  state: {
    runtimeBootId: string;
    controls: boolean;
    starting: boolean;
    retiring: boolean;
    retirementFailed?: boolean;
    reason: string | null;
    ownershipReason: string | null;
    externalTurn: Awaited<ReturnType<CodexExternalTurns["turnOf"]>>;
    workerTurn: Awaited<ReturnType<CodexExternalTurns["workerTurnOf"]>> | null;
    ownerWaitAvailable: boolean;
    sendDisabledReason: string | undefined;
  },
): Record<string, unknown> {
  const { starting, retiring, reason, ownershipReason, workerTurn } = state;
  const snapshot = new ManagedCodexState(record, record.snapshot?.revision ?? 0).snapshot(
    state.runtimeBootId,
    false,
  );
  const priorUsage = record.snapshot?.usage;
  return {
    ...snapshot,
    status: retiring
      ? state.retirementFailed
        ? "outcome-unknown"
        : "idle"
      : starting
        ? "starting"
        : record.archived
          ? "archived"
          : reason && reason !== "codex-owner-busy"
            ? "unsupported"
            : "idle",
    usage: projectContextUsage({
      ...(priorUsage && typeof priorUsage === "object" && !Array.isArray(priorUsage)
        ? priorUsage
        : { available: true, tokenUsage: record.token_usage }),
      reportGeneration: undefined,
      state: "stale",
    }),
    executionLocation: starting || retiring ? "agentkib" : ownershipReason ? "external" : null,
    ownershipReason,
    externalTurn: state.externalTurn,
    ...(workerTurn
      ? { workerProgress: workerTurn.workerProgress, commands: workerTurn.commands }
      : {}),
    ...(state.ownerWaitAvailable ? { ownerWaitAvailable: true } : {}),
    sendEnabled: state.controls && reason === null && !starting && !state.sendDisabledReason,
    ...(state.sendDisabledReason ? { sendDisabledReason: state.sendDisabledReason } : {}),
    stopEnabled: false,
    approvals: [],
    questions: [],
    turnId: null,
    activity: null,
    reason,
  };
}
