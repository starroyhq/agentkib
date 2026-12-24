import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(
  new URL("../../apps/desktop/test/fixtures/owned-pty-fixture.cjs", import.meta.url),
);

// POSIX test launchers know their command's absolute path. Start the watchdog
// before exec so the owner can die even before its test observes the first PID.
export function spawnTestGroup(file, args, options) {
  return spawn(process.execPath, [launcher, "--exec-command", String(process.pid), file, ...args], {
    ...options,
    detached: true,
  });
}
