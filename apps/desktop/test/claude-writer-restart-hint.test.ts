// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaudeRecord } from "../../../packages/backend/src/agents/claude/claude-managed-record";
import { projectClaudeRecoveryFeatures } from "../../../packages/backend/src/agents/claude/claude-reconciliation-state";
import { recordClaudeWriterCleanup } from "../../../packages/backend/src/agents/claude/claude-writer-cleanup";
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
    { record, canEndProcess, canFork: false },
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

  it("offers a restart when the fence matches this boot and has no other recovery", () => {
    expect(project(fencedRecord())).toEqual({ "writer-cleanup-restart": { available: true } });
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
