// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import {
  macOwnedGroupRemainders,
  macProcessObservation,
  type MacOwnedIdentity,
} from "../../../packages/backend/src/mac-owned-process-tree";
import { startClaudeNativeTerminal, wrapClaudeNativeTerminal } from "./fixtures/claude-native-pty";

async function terminalReady(
  terminal: ReturnType<typeof wrapClaudeNativeTerminal>,
  marker: RegExp,
) {
  const { child } = terminal;
  const { promise, resolve, reject } = Promise.withResolvers<RegExpExecArray>();
  const onOutput = () => {
    const ready = marker.exec(terminal.text);
    if (ready) resolve(ready);
  };
  const onClose = () => reject(new Error("Synthetic terminal closed before announcing readiness"));
  const deadline = setTimeout(
    () => reject(new Error("Synthetic terminal readiness timed out")),
    3000,
  );
  child.stdout.on("data", onOutput);
  child.once("close", onClose);
  try {
    onOutput();
    return await promise;
  } finally {
    clearTimeout(deadline);
    child.stdout.off("data", onOutput);
    child.off("close", onClose);
  }
}

it.skipIf(process.platform !== "darwin").each(["crashes", "hangs on close"] as const)(
  "cleans the verified terminal group when the wrapper %s",
  async (ending) => {
    // Run the wrapper protocol on pipes. The two fixture processes can outlive
    // the wrapper long enough for cleanup to be observable, with a hard bound.
    const worker = spawn(
      process.execPath,
      [
        "-e",
        `
const { spawn } = require("node:child_process");
const childCode = \`
  const { spawn } = require("node:child_process");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 12000)"], { stdio: "ignore" });
  child.once("spawn", () => console.log(child.pid));
  setTimeout(() => {}, 12000);
\`;
const child = spawn(process.execPath, ["-e", childCode], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
child.stdout.once("data", (pid) => {
  console.log(JSON.stringify({ owner: child.pid }));
  console.log(JSON.stringify({ data: [child.pid, Number(String(pid).trim())].join(" ") }));
});
process.stdin.resume();
if (${ending === "hangs on close"}) {
  process.on("SIGTERM", () => {});
  setTimeout(() => {}, 12000);
}
`,
      ],
      { stdio: "pipe" },
    );
    const terminal = wrapClaudeNativeTerminal(worker);
    let identity: MacOwnedIdentity | undefined;
    try {
      const [, rawPid, rawChild] = await terminalReady(terminal, /^(\d+) (\d+)$/);
      const pid = Number(rawPid);
      const descendant = Number(rawChild);
      const leader = macProcessObservation(pid!);
      expect(leader).toMatchObject({ ppid: worker.pid, pgid: pid });
      expect(macProcessObservation(descendant!)).toMatchObject({ pgid: pid });
      const [seconds, micros] = leader!.startTime.split(":");
      identity = [leader!.pid, seconds!, micros!];
      if (ending === "crashes") {
        const closed = once(worker, "close");
        worker.kill("SIGKILL");
        await closed;
      }
    } finally {
      await terminal.close();
    }
    expect(worker.signalCode).toBe("SIGKILL");
    expect(macOwnedGroupRemainders(identity!, Date.now())).toEqual([]);
  },
);

it.skipIf(process.platform !== "darwin").each(["normal", "exception", "owner EOF"] as const)(
  "reaps a synthetic PTY group on %s",
  async (ending) => {
    const terminal = startClaudeNativeTerminal(
      process.execPath,
      [
        "-e",
        `const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 12000)"], { stdio: "ignore" });
child.once("spawn", () => console.log("owned:" + process.pid + ":" + child.pid));
process.on("SIGTERM", () => {});
setTimeout(() => {}, 12000);`,
      ],
      tmpdir(),
      { PATH: process.env.PATH },
    );
    const injected = new Error("fixture failed after PTY startup");
    let identity: MacOwnedIdentity | undefined;
    const run = async () => {
      try {
        const [, rawPid, rawChild] = await terminalReady(terminal, /owned:(\d+):(\d+)[\r\n]/);
        const leader = macProcessObservation(Number(rawPid));
        expect(leader).toMatchObject({ ppid: terminal.child.pid, pgid: Number(rawPid) });
        const [seconds, micros] = leader!.startTime.split(":");
        identity = [leader!.pid, seconds!, micros!];
        expect(macProcessObservation(Number(rawChild))).toMatchObject({ pgid: leader!.pid });
        if (ending === "exception") throw injected;
        if (ending === "owner EOF") {
          const closed = once(terminal.child, "close");
          terminal.child.stdin.end();
          const [code] = await closed;
          expect(code).toBe(0);
        }
      } finally {
        await terminal.close();
      }
    };
    if (ending === "exception") await expect(run()).rejects.toBe(injected);
    else await run();
    expect(macOwnedGroupRemainders(identity!, Date.now())).toEqual([]);
  },
);
