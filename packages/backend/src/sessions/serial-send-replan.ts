type QueueState = { work: readonly { status: string }[] };

export function requiresAcpQueue(forceQueue: boolean, busy: boolean) {
  return (_state: QueueState, _sessionId: string, paused: boolean) =>
    forceQueue ||
    paused ||
    busy ||
    _state.work.some((work) => work.status === "dispatched" || work.status === "unknown");
}

export function readyForSerialSend(live: Record<string, unknown>, retryQuota = false) {
  return (
    live.status === "idle" &&
    live.sendEnabled === true &&
    live.activity !== "compacting" &&
    (!live.usageLimit || retryQuota)
  );
}
