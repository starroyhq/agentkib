import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

test(
  "DSH boot has no IP network and cannot pass the gate by exiting early",
  { skip: process.platform !== "darwin" },
  () => {
    const prefix = mkdtempSync("/private/tmp/dsh-early-exit-");
    try {
      const pkg = join(prefix, "node_modules/@deepseek-ai/dsh");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(
        join(pkg, "package.json"),
        JSON.stringify({ version: "0.2.3-alpha.3", type: "module" }),
      );
      writeFileSync(
        join(pkg, "profile-boot.js"),
        `import {createSocket} from "node:dgram";
         const socket = createSocket("udp4");
         const error = await new Promise(resolve => {
           socket.once("error", resolve);
           socket.bind(0, "127.0.0.1", () => process.exit(2));
         });
         if (!["EPERM", "EACCES"].includes(error.code)) throw error;
         console.log("synthetic-private-value", process.cwd());
         console.error("synthetic-private-value", import.meta.url);
         process.exit(0);`,
      );
      const run = () =>
        spawnSync(
          process.execPath,
          [join(import.meta.dirname, "../../scripts/test-dsh-contract.mjs"), prefix],
          { encoding: "utf8", timeout: 40000 },
        );
      const early = run();
      assert.ifError(early.error);
      assert.equal(early.status, 1);
      assert.equal(early.stdout, "");
      // Only a denied IP bind takes the zero-exit branch in the fixture.
      assert.equal(early.stderr, "DSH 0.2.3-alpha.3 boot incomplete\n");

      writeFileSync(
        join(pkg, "profile-boot.js"),
        'throw new Error("synthetic-private-value " + process.cwd())',
      );
      const failure = run();
      assert.ifError(failure.error);
      assert.equal(failure.status, 1);
      assert.equal(failure.stdout, "");
      assert.equal(failure.stderr, "DSH 0.2.3-alpha.3 boot failed\n");
    } finally {
      rmSync(prefix, { recursive: true, force: true });
    }
  },
);
