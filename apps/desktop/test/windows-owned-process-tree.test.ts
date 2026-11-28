// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { nativeBindings } from "../../../packages/backend/src/native-files";
import {
  windowsProcessTree,
  type WindowsProcessTree,
} from "../../../packages/backend/src/native-process";

const gatedLauncher = `
  process.once("message", () => {
    const { spawn } = require("node:child_process");
    const detached = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
      detached: true, stdio: "ignore", windowsHide: true,
    });
    detached.once("error", () => {
      process.exitCode = 1;
      process.disconnect();
    });
    detached.once("spawn", () => {
      detached.unref();
      process.send(detached.pid, () => process.disconnect());
    });
  });
`;

describe.skipIf(process.platform !== "win32")("owned process tree on Windows", () => {
  it("confirms a detached member exited even after the gated launcher already exited", async () => {
    const deadline = AbortSignal.timeout(10000);
    const launcher = spawn(process.execPath, ["-e", gatedLauncher], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    let tree: WindowsProcessTree | undefined;
    try {
      await once(launcher, "spawn", { signal: deadline });
      tree = windowsProcessTree(launcher.pid!);
      const exited = once(launcher, "exit", { signal: deadline });
      const childReported = once(launcher, "message", { signal: deadline });
      launcher.send("start");
      const [[code], [pid]] = await Promise.all([exited, childReported]);
      expect(code).toBe(0);
      expect(Number.isSafeInteger(pid)).toBe(true);

      const kernel32 = nativeBindings().load("kernel32.dll");
      const open = kernel32.func("__stdcall", "OpenProcess", "intptr_t", [
        "uint32_t",
        "int",
        "uint32_t",
      ]);
      const wait = kernel32.func("__stdcall", "WaitForSingleObject", "uint32_t", [
        "intptr_t",
        "uint32_t",
      ]);
      const close = kernel32.func("__stdcall", "CloseHandle", "int", ["intptr_t"]);
      const child = open(0x00100000, 0, pid);
      expect(child).toBeTruthy();
      try {
        expect(wait(child, 0)).toBe(258); // WAIT_TIMEOUT
      } finally {
        close(child);
      }
      await tree.terminateAndConfirm(); // The kernel confirms the original Job is empty.
      await tree.terminateAndConfirm(); // The recorded proof survives releasing the Job handle.
    } finally {
      tree?.close();
      if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill();
    }
  });
});
