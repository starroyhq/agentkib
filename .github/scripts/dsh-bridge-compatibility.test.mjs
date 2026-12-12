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
         console.log("IP bind denied");
         process.exit(0);`,
      );
      const child = spawnSync(
        process.execPath,
        [join(import.meta.dirname, "../../scripts/test-dsh-contract.mjs"), prefix],
        { encoding: "utf8", timeout: 40000 },
      );
      assert.ifError(child.error);
      assert.match(child.stdout, /IP bind denied/, child.stderr);
      assert.equal(child.status, 1);
      assert.match(child.stderr, /Incomplete DSH contracts/);
    } finally {
      rmSync(prefix, { recursive: true, force: true });
    }
  },
);
