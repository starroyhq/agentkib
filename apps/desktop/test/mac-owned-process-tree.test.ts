// @vitest-environment node
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { macBootIdentity } from "../../../packages/backend/src/mac-boot-identity";
import {
  MacOwnedProcessTree,
  macOwnedExitConfirmed,
  macOwnedGroupRemainders,
  stopMacOwnedGroupRemainders,
} from "../../../packages/backend/src/mac-owned-process-tree";

it.skipIf(process.platform !== "darwin")(
  "reads the stable macOS machine and boot identities",
  () => {
    const identity = macBootIdentity();
    expect(identity).toEqual({
      machine: expect.stringMatching(/^[a-f0-9]{64}$/),
      boot: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(macBootIdentity()).toEqual(identity);
  },
);

const started: ChildProcess[] = [];
afterEach(() => {
  for (const child of started.splice(0)) {
    try {
      if (child.pid && child.exitCode === null && child.signalCode === null)
        process.kill(-child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

/** The root's direct children as `ps` shows them: PID and state ("Z" for one not yet reaped). */
function childrenOf(pid: number): Array<{ pid: number; state: string }> {
  const { stdout } = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,stat="], { encoding: "utf8" });
  return stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([, parent]) => Number(parent) === pid)
    .map(([child, , state]) => ({ pid: Number(child), state: state ?? "" }));
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function shell(script: string): ChildProcess {
  const child = spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" });
  started.push(child);
  return child;
}

describe.skipIf(process.platform !== "darwin")("owned process tree on macOS", () => {
  it("ends a root whose child has exited without being reaped", async () => {
    // The shell starts a short-lived child and becomes `sleep`, which never waits for it: the
    // child ends up exited but not reaped. Claude Code is in this state for a moment after each
    // `git` it runs at startup.
    const root = shell("/bin/sleep 0.2 & exec /bin/sleep 30");
    const tree = MacOwnedProcessTree.attach(root);
    await until(() => childrenOf(root.pid!).some((child) => child.state.startsWith("Z")));
    await tree.terminate(root);
    expect(root.signalCode).toBe("SIGKILL");
  });

  it("does not prove the tree exited when the root is gone before a complete freeze", async () => {
    const root = shell("exec /bin/sleep 30");
    const tree = MacOwnedProcessTree.attach(root);
    const closed = once(root, "close");
    root.kill("SIGKILL");
    await closed;
    await expect(tree.terminate(root)).rejects.toThrow("owned root exited before frozen capture");
    expect(tree.exitEvidence()).toBeUndefined();
    expect(macOwnedExitConfirmed(undefined)).toBe(false);
  });

  it("identifies a live same-group descendant after the root exits and stops only that identity", async () => {
    const root = spawn("/bin/sh", ["-c", "/bin/sleep 30 & printf '%s\\n' $!; read -r stop"], {
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    started.push(root);
    const rootId = MacOwnedProcessTree.attach(root).rootIdentity();
    const [data] = await once(root.stdout, "data");
    const pid = Number(String(data).trim());
    const exited = once(root, "exit");
    const closed = once(root, "close");
    try {
      root.stdin.end("\n");
      await exited;
      expect(macOwnedExitConfirmed([rootId])).toBe(true);
      const fence = Date.now();
      const remaining = macOwnedGroupRemainders(rootId, fence);
      expect(remaining.map(([pid]) => pid)).toEqual([pid]);
      stopMacOwnedGroupRemainders(rootId, remaining);
      await closed;
      expect(macOwnedGroupRemainders(rootId, fence)).toEqual([]);
    } finally {
      if (running(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("ends the children still running, next to one that has exited", async () => {
    const root = shell("/bin/sleep 0.2 & /bin/sleep 31 & exec /bin/sleep 30");
    const tree = MacOwnedProcessTree.attach(root);
    await until(() => {
      const children = childrenOf(root.pid!);
      return (
        children.some((child) => child.state.startsWith("Z")) &&
        children.some((child) => !child.state.startsWith("Z"))
      );
    });
    const live = childrenOf(root.pid!).filter((child) => !child.state.startsWith("Z"));
    expect(live).toHaveLength(1);
    await tree.terminate(root);
    expect(root.signalCode).toBe("SIGKILL");
    await until(() => !running(live[0]!.pid));
    const evidence = tree.exitEvidence();
    expect(evidence?.map(([pid]) => pid)).toContain(live[0]!.pid);
    expect(macOwnedExitConfirmed(JSON.parse(JSON.stringify(evidence)))).toBe(true);
  });
});
