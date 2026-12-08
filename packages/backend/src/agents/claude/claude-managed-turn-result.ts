import { conversationReadKey, ReadStateLedger } from "../../read-state-ledger";
import { usageLimitAutoContinue } from "../../usage-limit";
import type { ClaudeHostStateStore } from "./claude-host-state";
import type { ClaudeLoginGate, ClaudeLoginTarget } from "./claude-login-hold";
import type { ClaudeManagedRunnerProcess, ClaudeRunnerOptions } from "./claude-managed-runner";

function recordClaudeManagedTurnRead(
  dataDir: string,
  record: { home: string; nativeId: string },
  turnId: string,
  itemId: string | null,
  outcome: "completed" | "cancelled" | "failed",
  startedAt: string | null,
): void {
  new ReadStateLedger(dataDir).record(
    conversationReadKey("claude-code", record.home, record.nativeId),
    {
      id: `turn:${turnId}`,
      turnId,
      itemId: itemId && !itemId.startsWith("live:") ? itemId : null,
      outcome,
      completedAt: new Date().toISOString(),
    },
    false,
    startedAt,
  );
}

export function observeClaudeManagedAuthFailure(
  login: ClaudeLoginGate,
  record: ClaudeLoginTarget,
  runner: ClaudeManagedRunnerProcess,
  deviceId: string | undefined,
  turnId: string,
  itemId?: string,
) {
  const phase = runner.authFailure(turnId);
  const keySource = runner.state.apiKeySource;
  if (
    phase &&
    deviceId &&
    (!keySource || keySource === "none") &&
    login.failure(record, { turnId, deviceId }, phase, itemId)
  )
    return phase;
}

type Result = Parameters<NonNullable<ClaudeRunnerOptions["onResult"]>>;

export function finishClaudeManagedTurn(
  context: {
    dataDir: string;
    record: ClaudeLoginTarget & { nativeId: string };
    runner: ClaudeManagedRunnerProcess;
    host: ClaudeHostStateStore;
    login: ClaudeLoginGate;
    deviceId?: string;
    accountKey: string | null;
    activeTurn?: { id: string; startedAt: string };
    report(
      turnId: string,
      outcome: string,
      durationMs: number | null,
      itemId?: string,
      replyText?: string,
    ): void;
    catalogChanged?: () => void;
  },
  result: Result[0],
  observation: Result[1],
): void {
  const { dataDir, record, runner, host, login, deviceId, accountKey, activeTurn } = context;
  const { turnId, success, terminalReason, usage } = result;
  const cancelled =
    !success &&
    (runner.state.lastOutcome === "cancelled" ||
      ["cancelled", "aborted", "interrupted"].includes(terminalReason ?? ""));
  const outcome = success ? "completed" : cancelled ? "cancelled" : "failed";
  const authFailure =
    !success && !cancelled
      ? observeClaudeManagedAuthFailure(login, record, runner, deviceId, turnId, observation.itemId)
      : undefined;
  if (authFailure !== "before-execution")
    recordClaudeManagedTurnRead(
      dataDir,
      record,
      turnId,
      runner.state.streamItemId,
      outcome,
      activeTurn?.id === turnId ? activeTurn.startedAt : null,
    );
  if (!authFailure)
    context.report(
      turnId,
      outcome === "failed" && runner.state.usageLimit ? "usage-limit" : outcome,
      observation.durationMs,
      observation.itemId,
      observation.replyText,
    );
  context.catalogChanged?.();
  host.complete(record.id, turnId, {
    success,
    authFailure,
    ...(cancelled && { cancelled: true }),
    usage,
    usageLimit: success ? null : runner.state.usageLimit,
    accountKey,
    deviceId: deviceId ?? null,
    autoContinue: usageLimitAutoContinue(dataDir),
  });
  login.finished(record, turnId, success);
}
