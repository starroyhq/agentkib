// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaudeRecord } from "../../../packages/backend/src/agents/claude/claude-managed-record";
import { projectClaudeRecoveryFeatures } from "../../../packages/backend/src/agents/claude/claude-reconciliation-state";
import {
  canObserveClaudeWriterCleanup,
  recordClaudeWriterCleanup,
  recoverClaudeWriterCleanup,
} from "../../../packages/backend/src/agents/claude/claude-writer-cleanup";
import * as macSystem from "../../../packages/backend/src/mac-boot-identity";
import type { MacOwnedExitEvidence } from "../../../packages/backend/src/mac-owned-process-tree";

function fencedRecord(identities?: MacOwnedExitEvidence): ClaudeRecord {
  const record: ClaudeRecord = {
    version: 1,
    id: "claude-session",
    nativeId: "native",
    workspaceId: "workspace",
    workspace: "/tmp/workspace",
    registeredWorkspace: "/tmp/workspace",
    home: "/tmp/home",
    title: "Claude Code",
    createdAt: "2026-12-04T00:00:00.000Z",
    adopted: false,
    released: false,
    fresh: false,
    fingerprint: null,
    completedRequests: [],
    snapshot: {
      status: "outcome-unknown",
      revision: 3,
      reason: "Claude process cleanup unconfirmed: owned root exited before frozen capture",
    },
  };
  recordClaudeWriterCleanup(record, {
    cleanupEvidence: identities,
    cleanupExitObservation: null,
    isRetiring: false,
  });
  return record;
}

function project(record: ClaudeRecord, { canEndProcess = false, reconciling = false } = {}) {
  const features: Record<string, { available: boolean; reason?: unknown }> = {};
  projectClaudeRecoveryFeatures(
    features,
    {
      status: record.snapshot.status,
      reconciliation: reconciling ? { phase: "reconciling" } : null,
    },
    { canEndProcess, canFork: false },
  );
  return features;
}

describe("writer-cleanup-restart", () => {
  beforeEach(() => {
    vi.spyOn(macSystem, "macBootIdentity").mockReturnValue({
      machine: "a".repeat(64),
      boot: "b".repeat(64),
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it("offers reconciliation instead of a machine restart for a boot-only fence", () => {
    const record = fencedRecord();
    expect(canObserveClaudeWriterCleanup(record)).toBe(true);
    expect(project(record)).toEqual({});
  });

  it.each(["idle", "background", "unavailable", "receipt-arrived"] as const)(
    "checks a boot-only fence in the same boot with %s evidence",
    async (evidence) => {
      const record = fencedRecord();
      const save = vi.fn();
      let allowed = true;
      const verifyOwnership = vi.fn(async () => {
        if (evidence === "background") throw new Error("claude-background-session-running");
        if (evidence === "unavailable") throw new Error("claude-owner-check-unavailable");
        if (evidence === "receipt-arrived") allowed = false;
      });
      const recovery = recoverClaudeWriterCleanup(record, undefined, {
        read: () => structuredClone(record),
        save,
        stillAllowed: () => allowed,
        verifyOwnership,
      });
      if (evidence === "background")
        await expect(recovery).rejects.toThrow("claude-background-session-running");
      else if (evidence === "unavailable")
        await expect(recovery).rejects.toThrow("claude-owner-check-unavailable");
      else await expect(recovery).resolves.toBe(evidence === "idle");
      expect(verifyOwnership).toHaveBeenCalledExactlyOnceWith(true);
      if (evidence === "idle") {
        expect(save).toHaveBeenCalledWith(
          expect.objectContaining({ snapshot: expect.objectContaining({ status: "idle" }) }),
        );
        expect(save.mock.calls[0]?.[0]).not.toHaveProperty("writerCleanup");
      } else expect(save).not.toHaveBeenCalled();
    },
  );

  it("checks a resident runner only after its root is confirmed exited", async () => {
    const record = fencedRecord();
    const runner = {
      cleanupEvidence: undefined,
      cleanupExitObservation: null,
      isRetiring: false,
      cleanupRootExited: false,
    };
    recordClaudeWriterCleanup(record, runner);
    const save = vi.fn();
    const verifyOwnership = vi.fn(async () => {});
    const options = {
      read: () => structuredClone(record),
      save,
      stillAllowed: () => true,
      verifyOwnership,
    };
    await expect(recoverClaudeWriterCleanup(record, runner, options)).resolves.toBe(false);
    expect(verifyOwnership).not.toHaveBeenCalled();
    runner.cleanupRootExited = true;
    await expect(recoverClaudeWriterCleanup(record, runner, options)).resolves.toBe(true);
    expect(save).toHaveBeenCalledOnce();
  });

  it("omits the hint when a captured process tree can be observed exiting", () => {
    expect(project(fencedRecord([[23, "1", "12"]]))).not.toHaveProperty("writer-cleanup-restart");
  });

  it("offers ending the process without a restart hint when the action is available", () => {
    expect(project(fencedRecord(), { canEndProcess: true })).toEqual({
      "end-process": { available: true },
    });
  });

  it("omits the hint while reconciliation is in progress", () => {
    expect(project(fencedRecord(), { reconciling: true })).toEqual({
      reconcile: { available: false, reason: "reconciling" },
    });
  });
});
