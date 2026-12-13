// @vitest-environment node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as macProcesses from "../../../packages/backend/src/mac-owned-process-tree";
import * as nativeLaunch from "../../../packages/backend/src/agents/acp/native-launch";
import { AntigravitySessions } from "../../../packages/backend/src/agents/antigravity/antigravity-sessions";
import {
  acquireAntigravityAuthLease,
  previewAntigravityAuthTakeover,
  reconcileExitedAntigravityAuthLease,
  releaseAntigravityAuthOwnership,
  takeOverAntigravityAuthOwnership,
} from "../../../packages/backend/src/agents/antigravity/shared-process-ownership";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  readSharedSlotLease,
  retireSharedSlotLease,
} from "../../../packages/backend/src/sessions/shared-slot-leases";

const confirm = (oldDataDir: string, dataDir: string) =>
  ({ oldDataDir, dataDir, oldDirectoryAbandoned: true, residualRiskAccepted: true }) as const;
const executable = realpathSync(process.execPath);
const hostSessions = { antigravityControlExecutable: () => executable };
const uid = process.geteuid?.() ?? 501;
const observation = (pid: number, ppid: number, path = executable) => ({
  pid,
  ppid,
  executable: path,
  uid,
  pgid: pid,
  startTime: "1797010100:243875",
});

function mockScan(
  authBase: string,
  parent?: "orphan" | "external" | "zombie" | "unreadable" | "agentkib",
) {
  const child = observation(70_001, parent === "orphan" ? 1 : 70_000);
  const localParent = observation(
    70_000,
    10,
    parent === "agentkib" ? "/Applications/Renamed.app/Contents/MacOS/AgentKib" : "/bin/zsh",
  );
  const argv = ["agy", "acp", "--gemini-dir", authBase];
  const verify = vi
    .spyOn(nativeLaunch, "prepareAntigravityTerminalLaunch")
    .mockImplementation(async (candidate) => ({
      executable: candidate,
      check: { executable: "/usr/bin/codesign", arguments: [] },
    }));
  const list = vi.spyOn(macProcesses, "macProcessList").mockReturnValue(
    parent
      ? [
          { ...child, zombie: false },
          { ...localParent, zombie: parent === "zombie" },
        ]
      : [],
  );
  const observe = vi.spyOn(macProcesses, "macProcessObservation").mockImplementation((pid) => {
    if (pid === child.pid) return child;
    if (pid === localParent.pid && parent === "unreadable") throw new Error("private detail");
    return pid === localParent.pid ? localParent : null;
  });
  const readArgs = vi.spyOn(macProcesses, "macProcessArguments").mockReturnValue(argv);
  onTestFinished(() => vi.restoreAllMocks());
  return { verify, list, observe, readArgs, child, localParent, argv };
}

const ownerHash = (directory: string) => createHash("sha256").update(directory).digest("hex");

function fixture() {
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-auth-ownership-")));
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  const directory = (entry: string) => {
    const fullPath = path.join(parent, entry);
    mkdirSync(fullPath);
    return fullPath;
  };
  const auth = directory(".gemini");
  const primary = directory("owner");
  const secondary = directory("successor");
  const other = directory("unrelated");
  const root = path.join(auth, ".agentkib");
  const owner = `ledger-${ownerHash(primary)}`;
  const successor = `ledger-${ownerHash(secondary)}`;
  const unlock = acquireAntigravityAuthLease(auth, primary);
  return {
    auth,
    primary,
    secondary,
    other,
    owner,
    root,
    unlock,
    successor,
    entries: () =>
      readdirSync(root)
        .filter((name) => name !== "shared-acp.lock")
        .sort(),
    begin: () => {
      const reservation = beginSharedSlotLease(primary, {
        authBase: auth,
        slotId: "owned-slot",
        hostInstanceId: "original-host",
        bindingHostId: "binding-host",
      });
      if (reservation.status !== "reserved") throw new Error("Fixture reservation failed");
      return reservation.lease;
    },
  };
}

describe.skipIf(process.platform !== "darwin")(
  "Antigravity explicit auth-root ownership changes",
  () => {
    it("retires proven exited lease before releasing the original owner", async () => {
      const f = fixture();
      onTestFinished(f.unlock);
      const lease = f.begin();
      const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
      });
      const childExit = once(child, "exit");
      onTestFinished(async () => {
        child.stdin.end();
        await childExit;
      });
      await once(child, "spawn");
      const identity = macProcesses.macProcessExecutableIdentity(child.pid!);
      if (!identity) throw new Error("Fixture child identity missing");
      expect(
        activateSharedSlotLease(f.primary, lease, {
          pid: identity.pid,
          pgid: identity.pgid,
          startTime: identity.startTime,
        }),
      ).toBe(true);

      try {
        expect(() => releaseAntigravityAuthOwnership(f.auth, f.primary)).toThrow(
          "session-managed-by-another-runtime",
        );
      } finally {
        f.unlock();
      }
      expect(() => releaseAntigravityAuthOwnership(f.auth, f.secondary)).toThrow(
        "session-unavailable",
      );
      expect(() => releaseAntigravityAuthOwnership(f.auth, f.primary)).toThrow(
        "session-unavailable",
      );
      expect(f.entries()).toEqual([f.owner]);

      child.stdin.end();
      await childExit;
      releaseAntigravityAuthOwnership(f.auth, f.primary);
      expect(readSharedSlotLease(f.primary, f.auth)).toMatchObject({
        state: "retired",
        process: { pid: identity.pid, pgid: identity.pgid, startTime: identity.startTime },
      });
      expect(f.entries()).toEqual([]);
      acquireAntigravityAuthLease(f.auth, f.secondary)();
    });

    it.each(["different owner", "pending takeover"] as const)(
      "preserves the exited lease during cold reconciliation with %s",
      (blocker) => {
        const f = fixture();
        onTestFinished(f.unlock);
        const pid = 70_010;
        const processIdentity = { pid, pgid: pid, startTime: "1797010100:243875" };
        const lease = f.begin();
        expect(activateSharedSlotLease(f.primary, lease, processIdentity)).toBe(true);
        const active = readSharedSlotLease(f.primary, f.auth);
        expect(active).toMatchObject({ ...lease, state: "active", process: processIdentity });
        f.unlock();

        const ownerPath = path.join(f.root, f.owner);
        const blockedMarker =
          blocker === "different owner"
            ? f.successor
            : `ledger-takeover-pending-${ownerHash(f.secondary)}-${ownerHash(f.primary)}-12345`;
        const blockedPath = path.join(f.root, blockedMarker);
        if (blocker === "different owner") renameSync(ownerPath, blockedPath);
        else mkdirSync(blockedPath, { mode: 0o700 });
        const before = f.entries();

        const kill = process.kill;
        const probe = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
          if (target === -pid) {
            expect(signal).toBe(0);
            throw Object.assign(new Error("fixture group exited"), { code: "ESRCH" });
          }
          return kill(target, signal);
        });
        onTestFinished(() => probe.mockRestore());
        const reconcile = () =>
          reconcileExitedAntigravityAuthLease(f.primary, { HOME: path.dirname(f.auth) });

        reconcile();
        expect(probe).toHaveBeenCalledWith(-pid, 0);
        expect(readSharedSlotLease(f.primary, f.auth)).toEqual(active);
        expect(f.entries()).toEqual(before);

        if (blocker === "different owner") renameSync(blockedPath, ownerPath);
        else rmdirSync(blockedPath);
        reconcile();
        expect(readSharedSlotLease(f.primary, f.auth)).toMatchObject({
          ...lease,
          state: "retired",
          process: processIdentity,
        });
        expect(f.entries()).toEqual([f.owner]);
      },
    );

    it("does not erase the only fence for an unverified intent or missing ledger", () => {
      const f = fixture();
      f.unlock();
      expect(() => releaseAntigravityAuthOwnership(f.auth, f.primary)).toThrow(
        "session-unavailable",
      );
      const lease = f.begin();
      expect(() => releaseAntigravityAuthOwnership(f.auth, f.primary)).toThrow(
        "session-unavailable",
      );
      expect(retireSharedSlotLease(f.primary, { ...lease, state: "intent" })).toBe(true);
      expect(() => releaseAntigravityAuthOwnership(f.auth, f.primary)).toThrow(
        "session-unavailable",
      );
      expect(f.entries()).toEqual([f.owner]);
    });

    it("requires the root lock, each confirmation, the exact original path and positive ENOENT", async () => {
      const f = fixture();
      mockScan(f.auth);
      const migrate = (
        oldDataDir = f.primary,
        confirmation: unknown = confirm(oldDataDir, f.secondary),
      ) =>
        takeOverAntigravityAuthOwnership(hostSessions, f.auth, f.secondary, {
          oldDataDir,
          confirmation: confirmation as ReturnType<typeof confirm>,
        });
      try {
        await expect(migrate()).rejects.toThrow("session-managed-by-another-runtime");
      } finally {
        f.unlock();
      }
      await expect(migrate()).rejects.toThrow("session-unavailable");
      rmdirSync(f.primary);
      symlinkSync(f.other, f.primary);
      await expect(migrate()).rejects.toThrow("session-unavailable");
      rmSync(f.primary);
      await expect(migrate(f.other + "/missing")).rejects.toThrow("session-unavailable");
      await expect(
        migrate(f.primary, { ...confirm(f.primary, f.secondary), residualRiskAccepted: false }),
      ).rejects.toThrow("session-unavailable");
      await expect(
        migrate(f.primary, { ...confirm(f.primary, f.secondary), oldDirectoryAbandoned: false }),
      ).rejects.toThrow("session-unavailable");
      await expect(migrate(f.primary, confirm(f.primary, f.other))).rejects.toThrow(
        "session-unavailable",
      );
      expect(() => acquireAntigravityAuthLease(f.auth, f.secondary)).toThrow("session-unavailable");
      expect(f.entries()).toEqual([f.owner]);

      await migrate();
      expect(f.entries()).toEqual([
        f.successor,
        expect.stringMatching(new RegExp(`^takeover-${ownerHash(f.primary)}-\\d+$`)),
      ]);
      acquireAntigravityAuthLease(f.auth, f.secondary)();
      mkdirSync(f.primary);
      expect(() => acquireAntigravityAuthLease(f.auth, f.primary)).toThrow("session-unavailable");
    });

    it("blocks ordinary acquisition throughout takeover and rescans only for the same successor", async () => {
      const f = fixture();
      f.unlock();
      rmdirSync(f.primary);
      const scan = mockScan(f.auth, "orphan");
      const pending = `ledger-takeover-pending-${ownerHash(f.primary)}-${ownerHash(f.secondary)}-12345`;
      renameSync(path.join(f.root, f.owner), path.join(f.root, pending));

      expect(() => acquireAntigravityAuthLease(f.auth, f.secondary)).toThrow("session-unavailable");
      expect(() => acquireAntigravityAuthLease(f.auth, f.other)).toThrow("session-unavailable");
      await expect(
        takeOverAntigravityAuthOwnership(hostSessions, f.auth, f.other, {
          oldDataDir: f.primary,
          confirmation: confirm(f.primary, f.secondary),
        }),
      ).rejects.toThrow("session-unavailable");
      expect(scan.list).not.toHaveBeenCalled();
      mkdirSync(path.join(f.root, f.successor));
      expect(() => acquireAntigravityAuthLease(f.auth, f.secondary)).toThrow("session-unavailable");

      const resume = () =>
        takeOverAntigravityAuthOwnership(hostSessions, f.auth, f.secondary, {
          oldDataDir: f.primary,
        });
      await expect(resume()).rejects.toMatchObject({ scan: { status: "blocked" } });
      expect(f.entries()).toEqual([pending, f.successor].sort());
      scan.list.mockReturnValue([]);
      await resume();
      expect(scan.list).toHaveBeenCalledTimes(2);
      expect(f.entries()).toEqual([f.successor, `takeover-${ownerHash(f.primary)}-12345`]);
    });
    it.each(["orphan", "zombie", "unreadable", "agentkib"] as const)(
      "blocks %s candidates without changing the owner or signalling a process",
      async (parent) => {
        const f = fixture();
        f.unlock();
        rmdirSync(f.primary);
        const { list, child, argv } = mockScan(f.auth, parent);
        const actualList = list.getMockImplementation()!;
        let ownershipAtScan: string[] = [];
        let contention: unknown;
        list.mockImplementation(() => {
          ownershipAtScan = f.entries();
          try {
            acquireAntigravityAuthLease(f.auth, f.secondary)();
          } catch (error) {
            contention = error;
          }
          return actualList();
        });
        const signal = vi.spyOn(process, "kill");
        await expect(
          takeOverAntigravityAuthOwnership(hostSessions, f.auth, f.secondary, {
            oldDataDir: f.primary,
            confirmation: confirm(f.primary, f.secondary),
          }),
        ).rejects.toMatchObject({
          scan: {
            status: "blocked",
            processes: [
              { pid: child.pid, pgid: child.pgid, startTime: child.startTime, executable, argv },
            ],
          },
        });
        expect(contention).toEqual(new Error("session-managed-by-another-runtime"));
        expect(ownershipAtScan).toEqual([f.owner]);
        expect(f.entries()).toEqual([f.owner]);
        expect(signal).not.toHaveBeenCalled();
      },
    );

    it.each(["list", "argv"] as const)(
      "keeps the original marker when %s cannot be read",
      async (stage) => {
        const f = fixture();
        f.unlock();
        rmdirSync(f.primary);
        const scan = mockScan(f.auth, "external");
        (stage === "list" ? scan.list : scan.readArgs).mockImplementation(() => {
          throw new Error("private detail");
        });
        await expect(
          takeOverAntigravityAuthOwnership(hostSessions, f.auth, f.secondary, {
            oldDataDir: f.primary,
            confirmation: confirm(f.primary, f.secondary),
          }),
        ).rejects.toMatchObject({
          message: "session-unavailable",
          scan: { status: "unavailable" },
        });
        expect(f.entries()).toEqual([f.owner]);
      },
    );

    it.each(["AGENTKIB_ANTIGRAVITY_ACP_BIN", "PATH"])(
      "blocks the orphan running the host's %s override in both preview and takeover",
      async (key) => {
        const f = fixture();
        f.unlock();
        rmdirSync(f.primary);
        const ambient = path.join(f.other, "agy");
        const configured = path.join(f.secondary, "agy");
        writeFileSync(ambient, "ambient", { mode: 0o700 });
        writeFileSync(configured, "runtime", { mode: 0o700 });
        onTestFinished(() => {
          vi.unstubAllEnvs();
        });
        vi.stubEnv("AGENTKIB_ANTIGRAVITY_ACP_BIN", key === "PATH" ? undefined : ambient);
        vi.stubEnv("PATH", f.other);
        const runtime = new AntigravitySessions(
          { ...process.env, [key]: key === "PATH" ? f.secondary : configured },
          () => 0,
        );
        const sessions = { antigravityControlExecutable: () => runtime.controlExecutable() };
        const { child, verify } = mockScan(f.auth, "orphan");
        child.executable = configured;
        const blocked = { scan: { status: "blocked", processes: [{ executable: configured }] } };
        const preview = () =>
          previewAntigravityAuthTakeover(sessions, f.auth, f.secondary, f.primary);
        const takeover = () =>
          takeOverAntigravityAuthOwnership(sessions, f.auth, f.secondary, {
            oldDataDir: f.primary,
            confirmation: confirm(f.primary, f.secondary),
          });
        const display = await preview();
        await expect(takeover()).rejects.toMatchObject(blocked);
        expect(display).toMatchObject(blocked);
        expect(verify.mock.calls.map(([candidate]) => candidate)).toEqual([configured, configured]);
        expect(f.entries()).toEqual([f.owner]);

        runtime.close();
        const unavailable = { scan: { status: "unavailable" } };
        await expect(preview()).resolves.toMatchObject(unavailable);
        await expect(takeover()).rejects.toMatchObject(unavailable);
        expect(verify).toHaveBeenCalledTimes(2);
        expect(f.entries()).toEqual([f.owner]);
      },
    );

    it("previews both paths without mutating, then rescans inside the confirmed takeover", async () => {
      const f = fixture();
      f.unlock();
      rmdirSync(f.primary);
      const { list } = mockScan(f.auth, "orphan");
      const candidates = list.getMockImplementation()!;
      list.mockReturnValueOnce([]);
      await expect(
        previewAntigravityAuthTakeover(hostSessions, f.auth, f.secondary, f.primary),
      ).resolves.toEqual({
        oldDataDir: f.primary,
        dataDir: f.secondary,
        owner: ownerHash(f.primary),
        resuming: false,
        scan: { status: "clear", processes: [] },
      });
      expect(f.entries()).toEqual([f.owner]);
      list.mockImplementation(candidates);
      await expect(
        takeOverAntigravityAuthOwnership(hostSessions, f.auth, f.secondary, {
          oldDataDir: f.primary,
          confirmation: confirm(f.primary, f.secondary),
        }),
      ).rejects.toMatchObject({ scan: { status: "blocked" } });
      expect(f.entries()).toEqual([f.owner]);
      expect(list).toHaveBeenCalledTimes(2);
    });

    it("fails closed if candidate identity changes after its arguments were read", async () => {
      const f = fixture();
      f.unlock();
      rmdirSync(f.primary);
      const { child, localParent, observe } = mockScan(f.auth, "external");
      let observations = 0;
      observe.mockImplementation((pid) =>
        pid === child.pid ? { ...child, ppid: observations++ === 0 ? child.ppid : 1 } : localParent,
      );
      await expect(
        takeOverAntigravityAuthOwnership(hostSessions, f.auth, f.secondary, {
          oldDataDir: f.primary,
          confirmation: confirm(f.primary, f.secondary),
        }),
      ).rejects.toMatchObject({ scan: { status: "unavailable" } });
      expect(f.entries()).toEqual([f.owner]);
    });

    it("reports an external live parent without blocking and matches only exact argv and executable", async () => {
      const f = fixture();
      f.unlock();
      rmdirSync(f.primary);
      const { child, localParent, list, readArgs, observe } = mockScan(f.auth, "external");
      const lookalikes = [
        observation(71_001, 1),
        observation(71_002, 1, "/elsewhere/agy"),
        observation(71_003, 1),
        { ...observation(71_004, 1), uid: uid + 1 },
      ];
      list.mockReturnValue(
        [child, localParent, ...lookalikes].map((entry) => ({ ...entry, zombie: false })),
      );
      observe.mockImplementation(
        (pid) => [child, localParent, ...lookalikes].find((entry) => entry.pid === pid) ?? null,
      );
      readArgs.mockImplementation(({ pid }) =>
        pid === child.pid
          ? ["agy", "acp", `--gemini-dir=${f.auth}`]
          : ["agy", "acp", `--gemini-dir ${f.auth}`, "--gemini-dir", `${f.auth}-another`],
      );
      await expect(
        takeOverAntigravityAuthOwnership(hostSessions, f.auth, f.secondary, {
          oldDataDir: f.primary,
          confirmation: confirm(f.primary, f.secondary),
        }),
      ).resolves.toMatchObject({
        oldDataDir: f.primary,
        dataDir: f.secondary,
        owner: ownerHash(f.primary),
        scan: { status: "clear", processes: [{ pid: child.pid, classification: "external" }] },
      });
      expect(f.entries()).toHaveLength(2);
      expect(readArgs.mock.calls.map(([entry]) => entry.pid)).toEqual([child.pid, 71_001, 71_003]);
    });
  },
);
