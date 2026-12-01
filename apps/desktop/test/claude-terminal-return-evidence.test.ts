import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaudeTerminalHandoverSource } from "../../../packages/backend/src/agents/claude/claude-bridge";
import {
  listClaudeRecords,
  readClaudeRecord,
  verifyClaudeRecordDirectory,
  writeClaudeRecord,
  type ClaudeRecord,
} from "../../../packages/backend/src/agents/claude/claude-managed-record";
import {
  adoptExitedClaudeTerminal,
  automaticClaudeHandoverRefusal,
  ClaudeTerminalAdoptionState,
  installReturnedClaudeTerminal,
} from "../../../packages/backend/src/agents/claude/claude-terminal-auto-adoption";
import { readClaudeTerminalReturnEvidence } from "../../../packages/backend/src/agents/claude/claude-terminal-return-evidence";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";

const worker = "worker";
const handoverAt = "2026-11-29T05:34:00Z";
const directories: string[] = [];

function tempDataDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "agentkib-terminal-return-evidence-"));
  directories.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const accepted = { accepted: true, controlOutcome: "accepted" };
const notDispatched = { accepted: false, controlOutcome: "not-dispatched" };
const unknown = { accepted: false, controlOutcome: "unknown" };

type Receipt = {
  operation: string;
  mode: string;
  result?: object;
  phase?: string;
  sessionId?: string;
};

const release = { operation: "release", mode: "claude-managed", result: accepted };
const managedSend = { operation: "send", mode: "claude-managed", result: accepted };
const followerSend = { operation: "send", mode: "claude-follower", result: accepted };

function ledger(receipts: Receipt[]) {
  const dir = tempDataDir();
  const db = openManagedLedger(dir, true)!;
  try {
    const insert = db.prepare(
      "INSERT INTO managed_commands (request_id,session_id,fingerprint,phase,evidence,result) VALUES (?,?,?,?,?,?)",
    );
    receipts.forEach(
      ({ sessionId = worker, phase = "resolved", mode, operation, result }, index) => {
        insert.run(
          `request-${index}`,
          sessionId,
          "fixture",
          phase,
          JSON.stringify({ operation, executionMode: mode }),
          result === undefined ? null : JSON.stringify(result),
        );
      },
    );
  } finally {
    db.close();
  }
  return dir;
}

describe("legacy Claude terminal return evidence", () => {
  it("requires a recorded handover for a readable ledger with no release", () => {
    const dir = ledger([{ ...release, sessionId: "another-worker" }]);
    expect(readClaudeTerminalReturnEvidence(dir, worker, handoverAt)).toBe(true);
    expect(readClaudeTerminalReturnEvidence(dir, worker)).toBe(false);
    expect(readClaudeTerminalReturnEvidence(dir, worker, "invalid-date")).toBe(false);
  });

  it.each([
    managedSend,
    { ...managedSend, operation: "adopt-terminal" },
    { ...followerSend, operation: "handover-terminal" },
  ])("proves automatic release after accepted $mode $operation", (adoption) => {
    expect(readClaudeTerminalReturnEvidence(ledger([release, adoption]), worker)).toBe(true);
    expect(readClaudeTerminalReturnEvidence(ledger([adoption, release]), worker, handoverAt)).toBe(
      false,
    );
  });

  it.each(["send", "steer", "queue-add"])(
    "proves terminal writing from accepted %s after the latest release",
    (operation) => {
      const follower = { ...followerSend, operation, result: { accepted: true } };
      const dir = ledger([release, follower]);
      expect(readClaudeTerminalReturnEvidence(dir, worker)).toBe(true);
      expect(
        readClaudeTerminalReturnEvidence(ledger([release, follower, release]), worker, handoverAt),
      ).toBe(false);
    },
  );

  it("ignores confirmed non-dispatches but does not ignore incomplete handbacks", () => {
    const preflightRefusal = { ...release, result: notDispatched };
    const dir = ledger([preflightRefusal]);
    expect(readClaudeTerminalReturnEvidence(dir, worker, handoverAt)).toBe(true);
    expect(
      readClaudeTerminalReturnEvidence(
        ledger([release, managedSend, preflightRefusal]),
        worker,
        handoverAt,
      ),
    ).toBe(true);
    for (const incomplete of [
      { ...release, phase: "prepared", result: undefined },
      { ...release, phase: "dispatched", result: undefined },
      { ...release, result: unknown },
    ]) {
      expect(
        readClaudeTerminalReturnEvidence(ledger([managedSend, incomplete]), worker, handoverAt),
      ).toBe(false);
    }
  });

  it("rejects unrelated actions, sessions and unaccepted durable receipts", () => {
    const dir = ledger([
      release,
      { ...managedSend, result: notDispatched },
      { ...managedSend, result: unknown },
      { ...managedSend, operation: "settings" },
      { ...followerSend, phase: "dispatched", result: undefined },
      { ...followerSend, result: { accepted: true, controlOutcome: "unknown" } },
      { ...followerSend, result: { accepted: 1, controlOutcome: "accepted" } },
      { ...followerSend, result: unknown },
      { ...followerSend, operation: "stop" },
      { ...followerSend, sessionId: "another-worker" },
    ]);
    expect(readClaudeTerminalReturnEvidence(dir, worker, handoverAt)).toBe(false);
  });

  it("fails closed when the ledger is missing, corrupt or unreadable", () => {
    const dir = tempDataDir();
    expect(readClaudeTerminalReturnEvidence(dir, worker, handoverAt)).toBe(false);
    const database = path.join(dir, "codex-managed", "executions.sqlite");
    mkdirSync(path.dirname(database));
    writeFileSync(database, "not a SQLite database");
    expect(readClaudeTerminalReturnEvidence(dir, worker, handoverAt)).toBe(false);

    const brokenRow = ledger([release]);
    const db = openManagedLedger(brokenRow)!;
    try {
      db.exec("UPDATE managed_commands SET evidence='incomplete JSON'");
    } finally {
      db.close();
    }
    expect(readClaudeTerminalReturnEvidence(brokenRow, worker, handoverAt)).toBe(false);
  });
});

const released: ClaudeRecord = {
  version: 1,
  id: worker,
  workspaceId: "workspace",
  workspace: "/fixture",
  registeredWorkspace: "/fixture",
  home: "/fixture/home",
  nativeId: "native",
  adopted: true,
  title: "Fixture Worker",
  createdAt: handoverAt,
  terminalHandover: true,
  terminalHandoverAt: handoverAt,
  terminalReturn: "manual",
  released: true,
  fresh: false,
  fingerprint: null,
  snapshot: {},
  completedRequests: [],
};

describe("Claude terminal return publication", () => {
  it("lists records with a newer terminal return marker without falling back to legacy evidence", () => {
    const dataDir = ledger([followerSend]);
    const directory = path.join(realpathSync(dataDir), "claude-managed");
    verifyClaudeRecordDirectory(directory, true);
    const unknownReturn = {
      ...released,
      nativeId: "1a493fc8-a92c-41f1-bbc3-395e73da3695",
      terminalReturn: "future-owner",
    };
    const other = {
      ...released,
      id: "other-worker",
      nativeId: "ae24ddfe-6ce6-4305-adfa-aa8c94ea5ea0",
    };
    const unknownFile = path.join(directory, `${worker}.json`);
    writeClaudeRecord(unknownFile, unknownReturn);
    writeClaudeRecord(path.join(directory, `${other.id}.json`), other);

    const loaded = readClaudeRecord(unknownFile, worker);
    expect(loaded).toEqual(unknownReturn);
    expect(listClaudeRecords(directory)).toEqual(expect.arrayContaining([other, unknownReturn]));
    expect(
      automaticClaudeHandoverRefusal(dataDir, { ...unknownReturn, terminalReturn: undefined }),
    ).toBeUndefined();
    expect(automaticClaudeHandoverRefusal(dataDir, loaded)).toBe(
      "claude-terminal-handover-resume-unconfirmed",
    );
  });

  it("leaves an unissued handover lease absent when the verified return cannot be saved", () => {
    const accept = vi.fn();
    const save = vi.fn(() => {
      throw new Error("simulated record write failure");
    });
    expect(() => installReturnedClaudeTerminal(released, save, accept)).toThrow(
      "simulated record write failure",
    );
    expect(save).toHaveBeenCalledExactlyOnceWith({ ...released, terminalReturn: "terminal" });
    expect(accept).not.toHaveBeenCalled();
    expect(released.terminalReturn).toBe("manual");
  });

  it("keeps the issued lease after a host-created session cannot save its optional marker", () => {
    const accept = vi.fn();
    const save = vi.fn(() => {
      expect(accept).toHaveBeenCalledOnce();
      throw new Error("simulated record write failure");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      installReturnedClaudeTerminal({ ...released, terminalHandover: undefined }, save, accept);
      expect(save).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledExactlyOnceWith("Claude terminal return could not be recorded");
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps a delayed refusal tied to the bridge source checked by that attempt", async () => {
    const observed: ClaudeTerminalHandoverSource = {
      bindingId: "binding",
      lastLeaseId: "observed-lease",
      revision: 1,
      reason: null,
      reports: [],
      target: {
        sessionId: worker,
        nativeId: released.nativeId,
        workspace: released.workspace,
        registeredWorkspace: released.workspace,
        workspaceId: released.workspaceId,
      },
    };
    let current = observed;
    const pending = Promise.withResolvers<unknown>();
    const refused = vi.fn();
    const adopt = vi.fn();
    const result = adoptExitedClaudeTerminal({
      sessionId: worker,
      runtimeBootId: "runtime",
      projection: new ClaudeTerminalAdoptionState(),
      canAdopt: () => true,
      record: () => released,
      source: () => current,
      returnRefusal: () => undefined,
      live: () => pending.promise,
      adopt,
      refused,
    });
    current = { ...observed, lastLeaseId: "replacement-lease" };
    pending.resolve({ sendEnabled: false, reason: "claude-owner-busy" });
    expect(await result).toBe(false);
    expect(refused).toHaveBeenCalledExactlyOnceWith("claude-owner-busy", observed);
    expect(adopt).not.toHaveBeenCalled();
  });
});
