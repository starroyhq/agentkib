import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  armProcessExit,
  waitForFixtureExit,
} from "../../apps/desktop/test/fixtures/process-exit-witness.mjs";

const supervisor = fileURLToPath(
  new URL("../../apps/desktop/test/fixtures/owned-pty-fixture.cjs", import.meta.url),
);
const execLauncher = new URL("./spawn-test-group.mjs", import.meta.url).href;
// This Python parent leaves its exited child waitable until the test releases
// stdin. Node's ChildProcess would normally collect the status as soon as it exits.
const retainOwner = `
import json, subprocess, sys
child = subprocess.Popen(json.loads(sys.argv[1]), stdin=subprocess.PIPE)
print(child.pid, flush=True)
try:
    child.stdin.write(b'go\\n')
    child.stdin.flush()
    sys.stdin.read(1)
finally:
    child.kill()
    child.wait()
    child.stdin.close()
`;

test(
  "fixture groups expire while their owner is still waitable",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    for (const [mode, suspend] of [
      ["pty", false],
      ["pty", true],
      ["native", false],
      ["native", true],
      ["exec", false],
    ]) {
      await t.test(`${mode}, suspended supervisor: ${suspend}`, async () => {
        const root = mkdtempSync(path.join(tmpdir(), "agentkib-unreaped-owner-"));
        const payload = path.join(root, "payload.cjs");
        const lease = path.join(root, "lifetime");
        writeFileSync(lease, "");
        const server = createServer().listen(0, "127.0.0.1");
        const connection = once(server, "connection", { signal: AbortSignal.timeout(5_000) });
        void connection.catch(() => {});
        await once(server, "listening");
        writeFileSync(
          payload,
          `
        const socket = require("node:net").connect(${server.address().port}, "127.0.0.1");
        socket.once("connect", () => {
          socket.write(JSON.stringify({ pid: process.pid, group: ${mode === "exec" ? "process.pid" : "process.ppid"} }) + "\\n");
        });
        setTimeout(() => process.exit(1), 12_000).unref();
      `,
        );
        const ownerCode = `
        import { createInterface } from "node:readline";
        import { spawnTestGroup } from ${JSON.stringify(execLauncher)};
        const input = createInterface({ input: process.stdin });
        input.once("close", () => process.exit(0));
        input.once("line", () => {
          if (${mode === "exec"}) spawnTestGroup(process.execPath, [process.argv[1]], { stdio: "inherit" });
        });
        setTimeout(() => process.exit(1), 12_000).unref();
      `;
        const reaper = spawn(
          "python3",
          [
            "-u",
            "-c",
            retainOwner,
            JSON.stringify([process.execPath, "--input-type=module", "-e", ownerCode, payload]),
          ],
          { stdio: ["pipe", "pipe", "inherit"] },
        );
        const ownerLine = createInterface({ input: reaper.stdout });
        const reaped = once(reaper, "close");
        let launcher, socket, group, observer;
        let exited = false;
        try {
          const [ownerId] = await once(ownerLine, "line", { signal: AbortSignal.timeout(5_000) });
          const owner = Number(ownerId);
          assert.ok(Number.isSafeInteger(owner) && owner > 1);
          if (mode !== "exec") {
            const extra = mode === "native" ? [process.execPath] : [];
            const entry = mode === "native" ? ["--command"] : [];
            launcher = spawn(
              process.execPath,
              [supervisor, ...entry, lease, ownerId, ...extra, payload],
              {
                detached: true,
                stdio: ["ignore", "ignore", "inherit"],
              },
            );
          }
          [socket] = await connection;
          const payloadLine = createInterface({ input: socket });
          const eof = once(socket, "end");
          const [message] = await once(payloadLine, "line", { signal: AbortSignal.timeout(5_000) });
          payloadLine.close();
          const ready = JSON.parse(message);
          group = ready.group;
          assert.ok(Number.isSafeInteger(group) && group > 1);
          observer = await armProcessExit({ group, pids: [ready.pid] });
          assert.ok(observer.members.some((row) => row.pid === group && row.group === group));
          if (suspend) process.kill(group, "SIGSTOP");
          const deadline = performance.now() + 2_000;
          process.kill(owner, "SIGKILL");
          await waitForFixtureExit(observer, eof, deadline);
          exited = true;
          const ownerStatus = execFileSync("/bin/ps", ["-o", "stat=", "-p", ownerId], {
            encoding: "utf8",
          });
          assert.match(ownerStatus.trim(), /^Z/, "reaper must retain the exited owner throughout");
        } finally {
          if (group && !exited) {
            try {
              process.kill(-group, "SIGKILL");
            } catch (error) {
              if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
            }
          }
          launcher?.kill("SIGKILL");
          socket?.destroy();
          server.close();
          await observer?.close();
          reaper.stdin.end();
          ownerLine.close();
          await reaped;
          rmSync(root, { recursive: true, force: true });
        }
      });
    }
  },
);
