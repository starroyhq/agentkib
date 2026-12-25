import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, watch } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  armProcessExit,
  waitForFixtureExit,
  waitForPipeClose,
} from "../../apps/desktop/test/fixtures/process-exit-witness.mjs";

const desktop = fileURLToPath(new URL("../../apps/desktop/", import.meta.url));
const desktopRequire = createRequire(path.join(desktop, "package.json"));
const vitest = path.join(path.dirname(desktopRequire.resolve("vitest/package.json")), "vitest.mjs");

function sqliteAuxState(root) {
  return ["-wal", "-shm"].map((suffix) => {
    const file = path.join(root, "executions.sqlite" + suffix);
    const bytes = readFileSync(file);
    assert.ok(bytes.length > 0, `SQLite ${suffix} must be present during the probe`);
    const meta = statSync(file, { bigint: true });
    return {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      modified: meta.mtimeNs,
      size: bytes.length,
    };
  });
}

async function verifyQuietSqlite(root, deadline) {
  const before = sqliteAuxState(root);
  const contents = (states) => states.map(({ size, sha256 }) => ({ size, sha256 }));
  const verifyContents = () => assert.deepEqual(contents(sqliteAuxState(root)), contents(before));
  const timeout = new AbortController();
  let observer;
  try {
    const changed = new Promise((_, reject) => {
      observer = watch(root, (_, file) => {
        const index = ["executions.sqlite-wal", "executions.sqlite-shm"].indexOf(file);
        if (index < 0) return;
        try {
          // Darwin may deliver a change notification after the writer exited.
          // Confirm against actual file state, rather than event delivery time.
          const meta = statSync(path.join(root, file), { bigint: true });
          if (meta.mtimeNs !== before[index].modified || meta.size !== BigInt(before[index].size))
            verifyContents();
        } catch (error) {
          reject(error);
        }
      });
      observer.once("error", reject);
    });
    await Promise.race([
      changed,
      delay(Math.max(0, deadline - performance.now()), undefined, { signal: timeout.signal }),
    ]);
    verifyContents();
  } finally {
    timeout.abort();
    observer?.close();
  }
}

function parentOf(pid) {
  const stat = execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
  return Number(stat.trim());
}

test(
  "real Vitest interruption drains the owner and SQLite writer",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const launch of [false, true]) {
      for (const interrupt of ["coordinator", "fork"]) {
        await t.test(
          `${interrupt} interrupted ${launch ? "with a live writer" : "before launch"}`,
          async () => {
            const root = mkdtempSync(path.join(tmpdir(), "agentkib-vitest-interruption-"));
            const server = createServer();
            server.listen(0, "127.0.0.1");
            const connection = once(server, "connection", { signal: AbortSignal.timeout(12_000) });
            void connection.catch(() => {});
            await once(server, "listening");
            const coordinator = spawn(
              process.execPath,
              [
                vitest,
                "run",
                "test/vitest-owner-interruption.test.ts",
                "--project",
                "desktop",
                "--pool",
                "forks",
                "--maxWorkers",
                "1",
                "--no-cache",
              ],
              {
                cwd: desktop,
                env: {
                  ...process.env,
                  AGENTKIB_P21_INTERRUPTION: JSON.stringify({
                    port: server.address().port,
                    root,
                    launch,
                  }),
                },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            let log = "";
            for (const stream of [coordinator.stdout, coordinator.stderr]) {
              stream.setEncoding("utf8").on("data", (text) => {
                log = (log + text).slice(-4_000);
              });
            }
            const closed = once(coordinator, "close");
            let socket, observer, ready;
            let observed = false;
            try {
              [socket] = await connection;
              const eof = once(socket, "end");
              const output = createInterface({ input: socket });
              const [line] = await once(output, "line", { signal: AbortSignal.timeout(8_000) });
              output.close();
              const candidate = JSON.parse(line);
              for (const pid of [candidate.fork, candidate.owner])
                assert.ok(Number.isSafeInteger(pid) && pid > 1);
              assert.equal(parentOf(candidate.fork), coordinator.pid);
              assert.equal(parentOf(candidate.owner), candidate.fork);
              ready = candidate;
              const pids = [ready.fork, ready.owner];
              if (launch) {
                assert.ok(Number.isSafeInteger(ready.writer.group) && ready.writer.group > 1);
                pids.push(ready.writer.pid);
                sqliteAuxState(root);
              }
              observer = await armProcessExit({ group: ready.writer?.group, pids });
              if (launch)
                assert.ok(
                  observer.members.some(
                    (row) => row.pid === ready.writer.pid && row.group === ready.writer.group,
                  ),
                );
              const deadline = performance.now() + 2_000;
              process.kill(interrupt === "fork" ? ready.fork : coordinator.pid, "SIGKILL");
              await waitForFixtureExit(observer, eof, deadline);
              observed = true;
              // The file observer never opens a SQLite connection or revokes the lease.
              await Promise.all([
                waitForPipeClose(closed, deadline),
                launch ? verifyQuietSqlite(root, deadline) : undefined,
              ]);
            } catch (error) {
              throw new Error(`Vitest interruption failed: ${error.message}\n${log}`, {
                cause: error,
              });
            } finally {
              coordinator.kill("SIGKILL");
              if (ready && !observed) {
                for (const pid of [ready.fork, ready.owner, -(ready.writer?.group ?? 0)]) {
                  if (!pid) continue;
                  try {
                    process.kill(pid, "SIGKILL");
                  } catch (error) {
                    if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
                  }
                }
              }
              socket?.destroy();
              server.close();
              await observer?.close();
              await closed;
              rmSync(root, { recursive: true, force: true });
            }
          },
        );
      }
    }
  },
);
