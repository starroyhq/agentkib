type Resident = {
  session: { connected: boolean };
  retiring?: boolean;
  state: { status: string; turnId: string | null; pendingTurnStart?: boolean };
};

export function* runningCodexSessions(
  starting: ReadonlyMap<string, Resident>,
  runners: ReadonlyMap<string, Resident>,
  inspect?: (id: string) => void,
) {
  for (const [id, runner] of new Map([...starting, ...runners])) {
    if (runner.retiring) continue;
    if (starting.has(id) || runner.state.pendingTurnStart) inspect?.(id);
    if (!runner.session.connected) continue;
    if (runner.state.status === "running") yield id;
    else if (
      ["starting", "awaiting-approval", "waiting-input"].includes(runner.state.status) ||
      (runner.state.status === "outcome-unknown" && runner.state.turnId !== null)
    )
      inspect?.(id);
  }
}
