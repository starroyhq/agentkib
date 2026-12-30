// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareOpenCodeTargetIntent } from "../../../packages/backend/src/agents/opencode/target-intent";
import {
  OpenCodeTargetProvider,
  type OpenCodeImportEffectGate,
  type OpenCodePrivilegedTargetLease,
  type OpenCodeSnapshotSource,
  type OpenCodeSnapshotWitness,
} from "../../../packages/backend/src/agents/opencode/target-provider";
import type { OpenCodeImportAction } from "../../../packages/backend/src/sessions/opencode-import-authority";
import { createApprovedOpenCodeTargetFixture } from "./fixtures/opencode-1x-approved-target";

type WriterProof = Awaited<ReturnType<OpenCodePrivilegedTargetLease["confirmWriterStopped"]>>;

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) close();
});

function fixture() {
  const approved = createApprovedOpenCodeTargetFixture();
  cleanup.push(() => approved.close());
  const intent = prepareOpenCodeTargetIntent(approved.input);
  const { claim, ids } = intent;
  const leaseId = "fixture-physical-lease";
  const done: WriterProof = {
    leaseId,
    operationId: claim.operationId,
    planHash: claim.planHash,
    state: "stopped",
  };
  const main = { identity: claim.database.file, sha256: "d".repeat(64), bytes: 4_096 };
  const wal = {
    identity: {
      ...claim.database.file,
      path: claim.database.file.path + "-wal",
      inode: String(BigInt(claim.database.file.inode) + 1n),
    },
    sha256: "e".repeat(64),
    bytes: 512,
  };
  const source = { main, wal, journalPresent: false, shmPresent: true };
  const copy = {
    main: { sha256: main.sha256, bytes: main.bytes },
    wal: { sha256: wal.sha256, bytes: wal.bytes },
  };
  const witness: OpenCodeSnapshotWitness = {
    leaseId,
    snapshotId: "frozen-once",
    claim,
    schema: "1.18.32",
    sourceBefore: source,
    sourceAfter: source,
    copy,
    queried: ids,
    occupied: [],
    noActiveOrganization: true,
  };
  const observe = vi.fn<OpenCodePrivilegedTargetLease["observeFrozenSnapshot"]>(
    async () => witness,
  );
  const recheck = vi.fn((): OpenCodeSnapshotWitness | null => witness);
  const start = vi.fn<OpenCodePrivilegedTargetLease["startImport"]>(() => ({
    settled: Promise.resolve(done),
  }));
  const confirm = vi.fn<OpenCodePrivilegedTargetLease["confirmWriterStopped"]>(async () => done);
  const release = vi.fn<OpenCodePrivilegedTargetLease["release"]>(async () => {});
  const releaseHost = vi.fn<() => void>();
  const provider = new OpenCodeTargetProvider(() => releaseHost, {
    async acquireTarget(requested, acquisitionId) {
      return {
        acquisitionId,
        claim: requested,
        leaseId,
        observeFrozenSnapshot: observe,
        recheckFrozenSnapshot: recheck,
        startImport: start,
        confirmWriterStopped: confirm,
        release,
      };
    },
    async reconcileTargetCustody(requested, acquisitionId) {
      return { claim: requested, acquisitionId, state: "not-held" };
    },
  });
  const gate: OpenCodeImportEffectGate = (authority, commit) => {
    expect(authority).toEqual(claim.authority);
    return commit();
  };
  return {
    intent,
    provider,
    done,
    witness,
    gate,
    observe,
    recheck,
    start,
    confirm,
    release,
    releaseHost,
  };
}

describe.skipIf(process.platform === "win32")("OpenCode B2 provider edge witnesses", () => {
  it.each(["send", "queue", "stop", "restart"] as const)(
    "rejects managed %s at the provider acquisition entry",
    async (action) => {
      const approved = createApprovedOpenCodeTargetFixture();
      cleanup.push(() => approved.close());
      approved.setScope({
        ...approved.scope,
        // The production scope cannot grant managed actions. This hostile input
        // exercises the claim boundary after intent preparation and before custody.
        actions: [...approved.scope.actions, action] as unknown as OpenCodeImportAction[],
      });
      // The real registry rejects this hostile action before intent preparation. Keep
      // the approval object so this test reaches the provider's copyClaim boundary.
      vi.spyOn(approved.registry, "read").mockReturnValue(approved.authority);
      const intent = prepareOpenCodeTargetIntent({
        ...approved.input,
        action: action as unknown as OpenCodeImportAction,
      });
      const custody = vi.fn();
      const privileged = {
        acquireTarget: vi.fn(),
        reconcileTargetCustody: vi.fn(),
      };
      const provider = new OpenCodeTargetProvider(custody, privileged);

      await expect(provider.acquireTarget(intent)).rejects.toThrow("physical-target-unverified");
      expect(custody).not.toHaveBeenCalled();
      expect(privileged.acquireTarget).not.toHaveBeenCalled();
    },
  );

  const mismatches = [
    ["terminal state", { state: "unconfirmed" }],
    ["lease", { leaseId: "earlier-lease" }],
    ["operation", { operationId: "earlier-operation" }],
    ["plan digest", { planHash: "0".repeat(64) }],
  ] as const satisfies ReadonlyArray<readonly [string, Partial<WriterProof>]>;

  describe.each(["initial completion", "explicit stop proof"] as const)("%s", (phase) => {
    it.each(mismatches)("does not release custody for a different %s", async (_field, patch) => {
      const { provider, intent, gate, start, done, confirm, release, releaseHost } = fixture();
      const target = await provider.acquireTarget(intent);
      await target.observeFrozenSnapshot();
      const wrong = { ...done, ...patch };
      start.mockReturnValueOnce({
        settled:
          phase === "initial completion"
            ? Promise.resolve(wrong)
            : Promise.reject(new Error("completion acknowledgement lost")),
      });
      await expect(target.runOnce(gate)).resolves.toBe("unconfirmed");
      if (phase === "explicit stop proof") {
        confirm.mockResolvedValueOnce(wrong);
        await expect(target.confirmStopped()).resolves.toBe(false);
      }
      await expect(target.release()).rejects.toThrow("outcome-unknown");
      await expect(provider.acquireTarget(intent)).rejects.toThrow("import-busy");
      expect(release).not.toHaveBeenCalled();
      expect(releaseHost).not.toHaveBeenCalled();
      await expect(target.confirmStopped()).resolves.toBe(true);
      await expect(provider.acquireTarget(intent)).rejects.toThrow("import-busy");
      await target.release();
      expect(release).toHaveBeenCalledTimes(1);
      expect(releaseHost).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);
    });
  });

  const otherHash = "f".repeat(64);
  const alteredPair = [
    [
      "source WAL",
      (base: OpenCodeSnapshotWitness): OpenCodeSnapshotWitness => ({
        ...base,
        sourceAfter: {
          ...base.sourceAfter,
          wal: { ...base.sourceAfter.wal!, sha256: otherHash },
        },
      }),
    ],
    [
      "copied WAL",
      (base: OpenCodeSnapshotWitness): OpenCodeSnapshotWitness => ({
        ...base,
        copy: { ...base.copy, wal: { ...base.copy.wal!, sha256: otherHash } },
      }),
    ],
  ] as const;

  it.each(alteredPair)("rejects a changed %s during the initial copy", async (_part, mutate) => {
    const { provider, intent, witness, gate, observe, start } = fixture();
    observe.mockResolvedValueOnce(mutate(witness));
    const target = await provider.acquireTarget(intent);
    await expect(target.observeFrozenSnapshot()).rejects.toThrow("physical-target-unverified");
    await expect(target.runOnce(gate)).rejects.toThrow("preview-required");
    expect(start).not.toHaveBeenCalled();
    await target.release();
  });

  it.each(["main", "wal"] as const)(
    "rejects internally consistent changed %s bytes under the original snapshot ID",
    async (member) => {
      const { provider, intent, witness, gate, recheck, start } = fixture();
      const target = await provider.acquireTarget(intent);
      await target.observeFrozenSnapshot();
      const changed = { ...witness.sourceBefore[member]!, sha256: otherHash };
      const source: OpenCodeSnapshotSource = { ...witness.sourceBefore, [member]: changed };
      recheck.mockReturnValueOnce({
        ...witness,
        sourceBefore: source,
        sourceAfter: source,
        copy: { ...witness.copy, [member]: { bytes: changed.bytes, sha256: changed.sha256 } },
      });
      await expect(target.runOnce(gate)).rejects.toThrow("physical-target-unverified");
      expect(start).not.toHaveBeenCalled();
      await target.release();
    },
  );

  it("accepts the stable same-ID main and WAL on recheck", async () => {
    const { provider, intent, gate, start, recheck, witness } = fixture();
    const target = await provider.acquireTarget(intent);
    await target.observeFrozenSnapshot();
    await expect(target.runOnce(gate)).resolves.toBe("stopped");
    expect(recheck).toHaveBeenCalledExactlyOnceWith(witness.snapshotId);
    expect(start).toHaveBeenCalledExactlyOnceWith(
      witness.snapshotId,
      intent.payload,
      expect.any(AbortSignal),
    );
    await target.release();
  });

  describe.each([
    ["snapshot", 20_000],
    ["command", 60_000],
  ] as const)("%s deadline", (phase, deadline) => {
    beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));

    it.each([-1, 0, 1])("handles reply %i ms from the deadline", async (delta) => {
      const { provider, intent, witness, done, gate, observe, start } = fixture();
      const target = await provider.acquireTarget(intent);
      const snapshotReply = Promise.withResolvers<OpenCodeSnapshotWitness>();
      const commandReply = Promise.withResolvers<WriterProof>();
      let waiting: Promise<string>;
      let signal: AbortSignal;
      if (phase === "snapshot") {
        observe.mockReturnValueOnce(snapshotReply.promise);
        waiting = target.observeFrozenSnapshot().then(
          () => "ready",
          (error: Error) => error.message,
        );
        signal = observe.mock.calls[0]![1];
      } else {
        await target.observeFrozenSnapshot();
        start.mockReturnValueOnce({ settled: commandReply.promise });
        waiting = target.runOnce(gate);
        signal = start.mock.calls[0]![2];
      }
      const delivered = vi.fn<(outcome: string) => void>();
      const timely = phase === "snapshot" ? "ready" : "stopped";
      const expired = phase === "snapshot" ? "outcome-unknown" : "unconfirmed";
      void waiting.then(delivered);
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(signal.aborted).toBe(false);
      expect(delivered).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(delta + 1);
      if (delta >= 0) {
        expect(signal.aborted).toBe(true);
        expect(delivered).toHaveBeenCalledWith(expired);
      }
      snapshotReply.resolve(witness);
      commandReply.resolve(done);
      await vi.advanceTimersByTimeAsync(0);
      expect(signal.aborted).toBe(delta >= 0);
      expect(delivered).toHaveBeenCalledExactlyOnceWith(delta < 0 ? timely : expired);
      if (phase === "snapshot" && delta >= 0) {
        await expect(target.runOnce(gate)).rejects.toThrow("preview-required");
        expect(start).not.toHaveBeenCalled();
      }
      if (phase === "command" && delta >= 0) {
        await expect(target.release()).rejects.toThrow("outcome-unknown");
        await expect(target.confirmStopped()).resolves.toBe(true);
      }
      await target.release();
    });
  });
});
