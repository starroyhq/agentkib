// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { ownFixturePtys } from "./fixtures/owned-pty-fixture";

type WriterReady = { group: number; pid: number };

it("uses the desktop fork owner guard during real runner interruption", async () => {
  const request = process.env.AGENTKIB_P21_INTERRUPTION;
  if (!request) {
    if (typeof process.send === "function")
      expect(Reflect.get(process, Symbol.for("agentkib.test.fork-owner-lifetime"))).toBeTruthy();
    return;
  }
  const { port, root, launch } = JSON.parse(request) as {
    port: number;
    root: string;
    launch: boolean;
  };
  const channel = connect(port, "127.0.0.1");
  await once(channel, "connect");
  const owner = spawn(
    process.execPath,
    [fileURLToPath(new URL("./fixtures/owned-pty-test-owner.cjs", import.meta.url))],
    { stdio: ["ignore", "pipe", "inherit", "ipc"] },
  );
  const [ready] = await once(owner, "message", { signal: AbortSignal.timeout(5_000) });
  expect(ready).toEqual({ phase: "ready", pid: owner.pid });

  let writer: WriterReady | undefined;
  if (launch) {
    const lease = ownFixturePtys(root, owner.pid!);
    const payload = path.join(root, "writer.cjs");
    writeFileSync(
      payload,
      `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(${JSON.stringify(path.join(root, "executions.sqlite"))});
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE writes (n INTEGER);");
      const insert = db.prepare("INSERT INTO writes VALUES (?)");
      let count = 0;
      setInterval(() => {
        insert.run(++count);
        if (count === 2) console.log(JSON.stringify({ group: process.ppid, pid: process.pid }));
      }, 10);
      setTimeout(() => process.exit(1), 12_000).unref();
    `,
    );
    const output = createInterface({ input: owner.stdout! });
    // A later stdout write could terminate the payload with EPIPE and hide a leak.
    const [line] = await Promise.all([
      once(output, "line", { signal: AbortSignal.timeout(5_000) }),
      new Promise<void>((resolve, reject) => {
        owner.send(
          ["/bin/sh", ["-c", `exec ${lease.command} "$1"`, "agentkib-fixture", payload]],
          (error) => (error ? reject(error) : resolve()),
        );
      }),
    ]);
    writer = JSON.parse(line[0]) as WriterReady;
    output.close();
  }

  await new Promise<void>((resolve, reject) => {
    channel.write(
      JSON.stringify({ fork: process.pid, owner: owner.pid, writer }) + "\n",
      (error) => (error ? reject(error) : resolve()),
    );
  });
  // Keep the main thread unable to process disconnect handlers past the exit budget.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
  throw new Error("The outer probe never interrupted this fork");
});
