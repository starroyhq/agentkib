import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

test(
  "an isolated acceptance command and its descendant exit when their launcher is killed",
  { skip: process.platform === "win32" },
  async () => {
    const module = new URL("./spawn-test-group.mjs", import.meta.url).href;
    const owner = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
          import { spawnTestGroup } from ${JSON.stringify(module)};
          const child = spawnTestGroup(process.execPath, ["-e", \`
            const { spawn } = require("node:child_process");
            const leaf = spawn(process.execPath, ["-e", "setTimeout(() => {}, 6000)"], {
              stdio: "inherit"
            });
            console.log(JSON.stringify({ leader: process.pid, leaf: leaf.pid }));
            setTimeout(() => {}, 6000);
          \`], { stdio: "inherit" });
          console.log(child.pid);
        `,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const output = createInterface({ input: owner.stdout });
    const lines = output[Symbol.asyncIterator]();
    const done = once(owner, "close");
    const deadline = new AbortController();
    let group;
    let closed = false;
    try {
      const [pid, ready] = await Promise.race([
        (async () => {
          const launch = await lines.next();
          group = Number(launch.value);
          return [group, (await lines.next()).value];
        })(),
        delay(3_000, undefined, { signal: deadline.signal }).then(() => {
          throw new Error("Acceptance command did not start");
        }),
      ]);
      const { leader, leaf } = JSON.parse(ready);
      assert.equal(leader, pid);
      process.kill(leaf, 0);
      owner.kill("SIGKILL");
      await Promise.race([
        done,
        delay(2_000, undefined, { signal: deadline.signal }).then(() => {
          throw new Error("Acceptance command survived the death of its launcher");
        }),
      ]);
      closed = true;
      for (const pid of [leader, leaf])
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } finally {
      deadline.abort();
      owner.kill("SIGKILL");
      if (group && !closed) {
        try {
          process.kill(-group, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
      output.close();
      await done;
    }
  },
);
