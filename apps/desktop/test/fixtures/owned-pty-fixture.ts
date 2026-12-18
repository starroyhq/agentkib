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
  return {
    command: [process.execPath, supervisor, lease, String(ownerPid)].map(shQuote).join(" "),
    nativeCommand(executable: string, args: readonly string[]) {
      return [supervisor, "--command", lease, String(ownerPid), executable, ...args];
    },
    async close() {
      rmSync(lease, { force: true });
      const deadline = performance.now() + 2_000;
      let live = activeGroups();
      while (live.length && performance.now() < deadline) {
        await delay(20);
        live = activeGroups();
      }
      if (live.length) throw new Error("Test PTY fixture did not release its process groups");
    },
  };
}
