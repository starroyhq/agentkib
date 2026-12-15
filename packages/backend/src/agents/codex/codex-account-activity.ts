type Resident = {
  session: { connected: boolean; closed: boolean };
  retiring?: boolean;
  state: { status: string; turnId: string | null; pendingTurnStart?: boolean };
};

export function* runningCodexSessions(
  starting: ReadonlyMap<string, Resident>,
  runners: ReadonlyMap<string, Resident>,
  inspect?: (id: string) => void,
) {
  for (const [id, runner] of new Map([...starting, ...runners])) {
    // A disconnect or a shutdown timeout says nothing about an unsettled native write.
    if (runner.session.closed) continue;
    const { status, turnId, pendingTurnStart } = runner.state;
    if (status === "running" && runner.session.connected && !runner.retiring) yield id;
    else if (
      starting.has(id) ||
      pendingTurnStart ||
      ["running", "starting", "awaiting-approval", "waiting-input"].includes(status) ||
      (status === "outcome-unknown" && turnId !== null)
    )
      inspect?.(id);
  }
}
