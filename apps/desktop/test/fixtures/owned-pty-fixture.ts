import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const supervisor = fileURLToPath(new URL("./owned-pty-fixture.cjs", import.meta.url));

function groupAlive(group: number) {
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

const shQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** Signal each owned group while preserving a per-group EPERM diagnostic. */
export function signalFixtureProcessGroups(
  groupsToSignal: readonly number[],
  signal: NodeJS.Signals,
  send: (pid: number, signal: NodeJS.Signals) => void = (pid, value) => process.kill(pid, value),
): number[] {
  const denied: number[] = [];
  for (const group of groupsToSignal) {
    try {
      send(-group, signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") continue;
      if (code === "EPERM") {
        denied.push(group);
        continue;
      }
      throw error;
    }
  }
  return denied;
}

/** Owns only the synthetic REPLs that confirmed an isolated group in this fixture. */
export function ownFixturePtys(root: string, ownerPid = process.pid) {
  const lease = path.join(root, "pty-lifetime");
  const groups = lease + ".groups";
  const closing = lease + ".closing";
  writeFileSync(lease, "", { flag: "wx", mode: 0o600 });
  function activeGroups() {
    if (!existsSync(groups)) return [];
    return [
      ...new Set(readFileSync(groups, "utf8").split("\n").filter(Boolean).map(Number)),
    ].filter((group) => Number.isSafeInteger(group) && group > 1 && groupAlive(group));
  }
  const signalGroups = (groupsToSignal: readonly number[], signal: NodeJS.Signals) =>
    signalFixtureProcessGroups(groupsToSignal, signal);
  const waitForGroups = async (deadline: number) => {
    let live = activeGroups();
    while (live.length && performance.now() < deadline) {
      await delay(20);
      live = activeGroups();
    }
    return live;
  };
  return {
    command: [process.execPath, supervisor, lease, String(ownerPid)].map(shQuote).join(" "),
    nativeCommand(executable: string, args: readonly string[]) {
      return [supervisor, "--command", lease, String(ownerPid), executable, ...args];
    },
    async close() {
      if (!existsSync(lease) && !existsSync(closing) && !existsSync(groups)) return;
      // Close the registration gate before revoking the lease. A supervisor
      // that races with this point must either register before the final scan
      // or kill itself after observing the closing marker.
      writeFileSync(closing, "", { flag: "w", mode: 0o600 });
      rmSync(lease, { force: true });
      const deadline = performance.now() + 2_000;
      let live = activeGroups();
      const deniedTerm = signalGroups(live, "SIGTERM");
      live = await waitForGroups(Math.min(deadline, performance.now() + 1_500));
      const deniedKill = live.length ? signalGroups(live, "SIGKILL") : [];
      live = await waitForGroups(deadline);
      // Give a late registration one final scheduling turn before deleting the
      // ledger file, while staying inside the same monotonic deadline.
      if (!live.length && performance.now() < deadline) {
        await delay(Math.min(100, Math.max(0, deadline - performance.now())));
        live = activeGroups();
      }
      if (live.length) {
        const denied = [...new Set([...deniedTerm, ...deniedKill])];
        const detail = denied.length ? ` (EPERM groups: ${denied.join(",")})` : "";
        throw new Error(
          `Test PTY fixture did not release its process groups: ${live.join(",")}${detail}`,
        );
      }
      rmSync(groups, { force: true });
      rmSync(closing, { force: true });
    },
  };
}
