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

/** Owns only the synthetic REPLs that confirmed an isolated group in this fixture. */
export function ownFixturePtys(root: string, ownerPid = process.pid) {
  const lease = path.join(root, "pty-lifetime");
  const groups = lease + ".groups";
  writeFileSync(lease, "", { flag: "wx", mode: 0o600 });
  function activeGroups() {
    if (!existsSync(groups)) return [];
    return [
      ...new Set(readFileSync(groups, "utf8").split("\n").filter(Boolean).map(Number)),
    ].filter((group) => Number.isSafeInteger(group) && group > 1 && groupAlive(group));
  }
  const signalGroups = (groupsToSignal: readonly number[], signal: NodeJS.Signals) => {
    for (const group of groupsToSignal) {
      try {
        process.kill(-group, signal);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ESRCH") throw error;
      }
    }
  };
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
      // The lease is the normal owner signal. The explicit group reap makes
      // teardown independent of a suspended supervisor or a late IPC callback.
      rmSync(lease, { force: true });
      const deadline = performance.now() + 2_000;
      let live = activeGroups();
      signalGroups(live, "SIGTERM");
      live = await waitForGroups(Math.min(deadline, performance.now() + 250));
      if (live.length) signalGroups(live, "SIGKILL");
      live = await waitForGroups(deadline);
      if (live.length)
        throw new Error(`Test PTY fixture did not release its process groups: ${live.join(",")}`);
      rmSync(groups, { force: true });
    },
  };
}
