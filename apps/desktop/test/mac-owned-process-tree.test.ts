// @vitest-environment node
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { macBootIdentity } from "../../../packages/backend/src/mac-boot-identity";
import {
  MacOwnedProcessTree,
  macOwnedExitConfirmed,
  macOwnedGroupRemainders,
  macProcessArguments,
  macProcessExecutableIdentity,
  macProcessList,
  macProcessObservation,
  stopMacOwnedGroupRemainders,
} from "../../../packages/backend/src/mac-owned-process-tree";
import {
  acquireAntigravityAuthLease,
  terminateOwnedAntigravityGroup,
} from "../../../packages/backend/src/agents/antigravity/shared-process-host";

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
afterEach(async () => {
  await Promise.all(
    started.splice(0).map(async (child) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      await exited;
    }),
  );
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
  it("keeps the same auth-root ledger owner after the operating system releases its lock", () => {
    const fixture = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-auth-root-owner-")));
    onTestFinished(() => rmSync(fixture, { recursive: true, force: true }));
    const auth = path.join(fixture, "auth");
    const primary = path.join(fixture, "primary");
    const secondary = path.join(fixture, "secondary");
    for (const directory of [auth, primary, secondary]) mkdirSync(directory);

    const release = acquireAntigravityAuthLease(auth, primary);
    try {
      expect(() => acquireAntigravityAuthLease(auth, primary)).toThrow(
        "session-managed-by-another-runtime",
      );
    } finally {
      release();
    }
    expect(() => acquireAntigravityAuthLease(auth, secondary)).toThrow("session-unavailable");
    acquireAntigravityAuthLease(auth, primary)();
  });

  it("uses kernel birth time and executable to fence signals to a detached process", async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    started.push(child);
    await once(child, "spawn");
    const exited = once(child, "exit");
    const observed = macProcessExecutableIdentity(child.pid!);
    const executable = realpathSync(process.execPath);
    expect(observed).toMatchObject({ pid: child.pid, pgid: child.pid, executable });
    if (!observed) throw new Error("missing fixture identity");

    expect(
      await terminateOwnedAntigravityGroup({ ...observed, startTime: "1:0" }, executable),
    ).toBe(true);
    expect(running(child.pid!)).toBe(true);
    expect(await terminateOwnedAntigravityGroup(observed, executable)).toBe(true);
    await exited;
  });

  it("keeps original argument boundaries in a live same-user process", async () => {
    const args = [
      "-e",
      "process.stdin.resume()",
      "--",
      "",
      "--gemini-dir",
      "/tmp/example auth",
      "not-a-flag --gemini-dir /tmp/not-a-root",
      "--gemini-dir=/tmp/other auth",
      "",
    ];
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      env: { AK_ARGV_FIXTURE: "--gemini-dir=/tmp/environment-is-not-an-argument" },
    });
    started.push(child);
    await once(child, "spawn");
    const pid = child.pid!;
    const observed = macProcessObservation(pid);
    expect(observed).toMatchObject({
      pid,
      pgid: pid,
      ppid: process.pid,
      uid: process.geteuid!(),
      executable: realpathSync(process.execPath),
    });
    expect(macProcessList()).toContainEqual({
      pid,
      ppid: process.pid,
      uid: process.geteuid!(),
      zombie: false,
    });
    if (!observed) throw new Error("missing fixture identity");
    expect(macProcessArguments(observed)).toEqual([process.execPath, ...args]);
    expect(() => macProcessArguments({ ...observed, startTime: "1:0" })).toThrow(
      "process changed during argument observation",
    );
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
    expect(macProcessObservation(pid)).toBeNull();
    expect(macProcessArguments(observed)).toBeNull();
  });

  it("does not mistake an empty argv[0] for padding or read past argc", async () => {
    const child = spawn("/bin/zsh", ["-f", "-c", "exec -a '' /bin/sleep 30"], {
      detached: true,
      env: { AK_ARGV_FIXTURE: "--gemini-dir=/tmp/environment-is-not-an-argument" },
      stdio: "ignore",
    });
    started.push(child);
    await once(child, "spawn");
    const pid = child.pid!;
    await until(() => macProcessObservation(pid)?.executable === "/bin/sleep");
    const observed = macProcessObservation(pid);
    if (!observed) throw new Error("missing fixture identity");
    expect(macProcessArguments(observed)).toEqual(["", "30"]);
  });

  it("ends a root whose child has exited without being reaped", async () => {
    // The shell starts a short-lived child and becomes `sleep`, which never waits for it: the
    // child ends up exited but not reaped. Claude Code is in this state for a moment after each
    // `git` it runs at startup.
    const root = shell("/bin/sleep 0.2 & exec /bin/sleep 30");
    const tree = MacOwnedProcessTree.attach(root);
    await until(() => childrenOf(root.pid!).some((child) => child.state.startsWith("Z")));
    await tree.terminate(root, "cleanup");
    expect(root.signalCode).toBe("SIGKILL");
  });

  it("does not prove the tree exited when the root is gone before a complete freeze", async () => {
    const root = shell("exec /bin/sleep 30");
    const tree = MacOwnedProcessTree.attach(root);
    const closed = once(root, "close");
    root.kill("SIGKILL");
    await closed;
    await expect(tree.terminate(root, "cleanup")).rejects.toThrow(
      "owned root exited before frozen capture",
    );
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
    await tree.terminate(root, "cleanup");
    expect(root.signalCode).toBe("SIGKILL");
    await until(() => !running(live[0]!.pid));
    const evidence = tree.exitEvidence();
    expect(evidence?.map(([pid]) => pid)).toContain(live[0]!.pid);
    expect(macOwnedExitConfirmed(JSON.parse(JSON.stringify(evidence)))).toBe(true);
  });
});
