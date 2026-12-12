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
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { macProcessExecutableIdentity } from "../../../packages/backend/src/mac-owned-process-tree";
import {
  acquireAntigravityAuthLease,
  releaseAntigravityAuthOwnership,
  takeOverAntigravityAuthOwnership,
} from "../../../packages/backend/src/agents/antigravity/shared-process-ownership";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  readSharedSlotLease,
  retireSharedSlotLease,
} from "../../../packages/backend/src/sessions/shared-slot-leases";

const ownerHash = (directory: string) => createHash("sha256").update(directory).digest("hex");

function fixture() {
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-auth-ownership-")));
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  const directory = (entry: string) => {
    const fullPath = path.join(parent, entry);
    mkdirSync(fullPath);
    return fullPath;
  };
  const auth = directory("auth");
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
      const identity = macProcessExecutableIdentity(child.pid!);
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

    it("requires the root lock, confirmed exact original path and positive ENOENT before takeover", () => {
      const f = fixture();
      const migrate = (oldDataDir = f.primary, confirmed = true) =>
        takeOverAntigravityAuthOwnership(f.auth, f.secondary, { oldDataDir, confirmed });
      try {
        expect(() => migrate()).toThrow("session-managed-by-another-runtime");
      } finally {
        f.unlock();
      }
      expect(() => migrate()).toThrow("session-unavailable");
      rmdirSync(f.primary);
      symlinkSync(f.other, f.primary);
      expect(() => migrate()).toThrow("session-unavailable");
      rmSync(f.primary);
      expect(() => migrate(f.other + "/missing")).toThrow("session-unavailable");
      expect(() => migrate(f.primary, false)).toThrow("session-unavailable");
      expect(() => acquireAntigravityAuthLease(f.auth, f.secondary)).toThrow("session-unavailable");
      expect(f.entries()).toEqual([f.owner]);

      migrate();
      expect(f.entries()).toEqual([
        f.successor,
        expect.stringMatching(new RegExp(`^takeover-${ownerHash(f.primary)}-\\d+$`)),
      ]);
      acquireAntigravityAuthLease(f.auth, f.secondary)();
      mkdirSync(f.primary);
      expect(() => acquireAntigravityAuthLease(f.auth, f.primary)).toThrow("session-unavailable");
    });

    it("blocks ordinary acquisition throughout takeover and resumes only with the same successor", () => {
      const f = fixture();
      f.unlock();
      rmdirSync(f.primary);
      const pending = `ledger-takeover-pending-${ownerHash(f.primary)}-${ownerHash(f.secondary)}-12345`;
      renameSync(path.join(f.root, f.owner), path.join(f.root, pending));

      expect(() => acquireAntigravityAuthLease(f.auth, f.secondary)).toThrow("session-unavailable");
      expect(() => acquireAntigravityAuthLease(f.auth, f.other)).toThrow("session-unavailable");
      expect(() =>
        takeOverAntigravityAuthOwnership(f.auth, f.other, {
          oldDataDir: f.primary,
          confirmed: true,
        }),
      ).toThrow("session-unavailable");
      mkdirSync(path.join(f.root, f.successor));
      expect(() => acquireAntigravityAuthLease(f.auth, f.secondary)).toThrow("session-unavailable");

      takeOverAntigravityAuthOwnership(f.auth, f.secondary, {
        oldDataDir: f.primary,
        confirmed: true,
      });
      expect(f.entries()).toEqual([f.successor, `takeover-${ownerHash(f.primary)}-12345`]);
    });
  },
);
