import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ownFixturePtys } from "./fixtures/owned-pty-fixture";

describe.runIf(process.platform === "darwin" || process.platform === "linux")(
  "isolated native test command",
  () => {
    it.each([
      { failure: "none", ran: true, result: [23, null] },
      { failure: "before-ready", ran: false, result: [1, null] },
      { failure: "after-ready", ran: true, result: [1, null] },
      { failure: "supervisor-exit", ran: true, result: [1, null] },
      { failure: "caller-exit", ran: true, result: [46, null] },
    ] as const)(
      "drains descendants with a watchdog failure of $failure",
      async ({ failure, ran, result }) => {
        const root = mkdtempSync(path.join(tmpdir(), "agentkib-watchdog-test-"));
        const scope = ownFixturePtys(root);
        const marker = path.join(root, "watchdog-exit");
        const started = path.join(root, "started");
        const natural = path.join(root, "descendant-outlasted-cleanup");
        const preload = path.join(root, "watchdog-injection.cjs");
        const native = path.join(root, "native.cjs");
        const descendant = path.join(root, "descendant.cjs");
        writeFileSync(
          preload,
          `
        const mode = ${JSON.stringify(failure)};
        const role = process.argv[2];
        if (mode === "before-ready" && role === "--watch-command") {
          require("node:child_process").execFileSync = () => { throw new Error("watchdog identity unavailable"); };
        }
        if (
          (mode === "after-ready" && role === "--watch-command") ||
          (mode === "supervisor-exit" && role === "--supervise-command") ||
          (mode === "caller-exit" && role === "--command")
        ) {
          require("node:fs").watch(${JSON.stringify(root)}, (_, name) => {
            if (name === "watchdog-exit") process.exit(46);
          });
        }
      `,
        );
        writeFileSync(
          descendant,
          `
        process.on("SIGHUP", () => {});
        process.send("ready");
        process.disconnect();
        setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(natural)}, "ran"), 2_500);
      `,
        );
        writeFileSync(
          native,
          `
        const fs = require("node:fs");
        fs.writeFileSync(${JSON.stringify(started)}, "ran");
        const child = require("node:child_process").fork(${JSON.stringify(descendant)});
        child.once("message", () => {
          if (${JSON.stringify(failure)} !== "none") {
            fs.writeFileSync(${JSON.stringify(marker)}, "stop");
            setTimeout(() => process.exit(23), 1_000);
          } else {
            process.exit(23);
          }
        });
      `,
        );
        const child = spawn(process.execPath, scope.nativeCommand(process.execPath, [native]), {
          cwd: root,
          detached: true,
          stdio: ["ignore", "pipe", "ignore"],
          env: { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` },
        });
        child.stdout?.resume();
        const done = once(child, "close");
        try {
          expect(await done).toEqual(result);
          expect(existsSync(started)).toBe(ran);
          expect(existsSync(natural)).toBe(false);
        } finally {
          try {
            await scope.close();
          } finally {
            rmSync(root, { recursive: true, force: true });
          }
        }
      },
    );
  },
);
