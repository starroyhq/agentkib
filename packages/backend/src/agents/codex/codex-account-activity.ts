type Resident = {
  session: { connected: boolean };
  retiring?: boolean;
  state: { status: string };
};

export function* runningCodexSessions(
  starting: ReadonlyMap<string, Resident>,
  runners: ReadonlyMap<string, Resident>,
  inspect?: (id: string) => void,
) {
  for (const [id, runner] of new Map([...starting, ...runners])) {
    if (runner.retiring) continue;
    if (starting.has(id)) inspect?.(id);
    if (!runner.session.connected) continue;
    if (runner.state.status === "running") yield id;
    else if (["starting", "awaiting-approval", "waiting-input"].includes(runner.state.status))
      inspect?.(id);
  }
}
