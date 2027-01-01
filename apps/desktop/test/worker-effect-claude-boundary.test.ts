import { describe, expect, it } from "vitest";
import { readBackendTransitionFile } from "./fixtures/transition-write-port-inventory.mjs";
import {
  auditClaudePhysicalBoundary,
  claudeEffectTransferSlots,
} from "./fixtures/worker-effect-claude-boundary.mjs";

describe("Claude Worker physical delivery obligations", () => {
  it("accounts for every transfer and physical write", () => {
    expect(auditClaudePhysicalBoundary()).toEqual({
      missing: [],
      duplicate: [],
      unexpected: [],
      invalidRegistry: [],
      transfers: 63,
      physical: 17,
    });
  });

  it("fails when a transfer slot is removed from the registry", () => {
    const transferSlots = claudeEffectTransferSlots.filter(
      ({ name }) => name !== "poll checks the source stored with that offer",
    );
    expect(auditClaudePhysicalBoundary({ transferSlots }).invalidRegistry).toContain(
      "transfer slots: 62",
    );
  });

  it.each([
    [
      "index.ts",
      "nativeWorker(claudeWorkerControlInput(value), beforeDispatch)",
      "nativeWorker(claudeWorkerControlInput(value), undefined)",
      "delegated request captures source",
    ],
    [
      "agents/claude/claude-send-trace.ts",
      "action?.source ? [action.source, target] : [target]",
      "[target]",
      "stdin seals the original source and live target",
    ],
    [
      "agents/claude/claude-bridge-input-receipts.ts",
      "const source = offer?.source;",
      "const source = undefined;",
      "poll checks the source stored with that offer",
    ],
    [
      "agents/claude/claude-bridge.ts",
      "              currentLease,\n",
      "              () => true,\n",
      "poll forwards current receiving lease",
    ],
    [
      "mac-owned-process-tree.ts",
      'signal(identity, name, first ? stop : "cleanup", this)',
      'signal(identity, name, "cleanup", this)',
      "Mac signal uses grant for first signal only",
    ],
    [
      "agents/claude/claude-runner-spawn.ts",
      "terminate(stop, this, this.processGroupId",
      'terminate("cleanup", this, this.processGroupId',
      "Unix signal passes verified target and owner",
    ],
    [
      "agents/claude/claude-runner-supervisor.ts",
      'terminateSupervisor(stop, this, "terminate"',
      'terminateSupervisor("cleanup", this, "terminate"',
      "Linux supervisor passes exact owner to IPC",
    ],
    [
      "agents/claude/claude-runner-supervisor.ts",
      "job.terminateWorkerAndConfirm(stop, this)",
      "job.terminateAndConfirm()",
      "Windows supervisor passes exact owner to job",
    ],
    [
      "native-process.ts",
      "[captured.action.check, captured.target, owned, available]",
      "[captured.target, owned, available]",
      "process seals original source, bound owner and physical target",
    ],
    [
      "agents/claude/claude-managed-read.ts",
      "claudeScheduledSend(value, this.bootId, permit, source)",
      "claudeScheduledSend(value, this.bootId, permit, undefined)",
      "retained attempt forwards its source to send",
    ],
    [
      "agents/claude/claude-schedule-handoff.ts",
      "combineEffectSources(retained.source, target)",
      "combineEffectSources(target)",
      "retained permit combines source and exact target",
    ],
    [
      "orchestration/worker-effect.ts",
      'capture(dataDir, leadId, laneId, "review")',
      "capture(dataDir, leadId, laneId)",
      "retained review binds the review authority generation",
    ],
    [
      "orchestration/worker-effect.ts",
      "changed.push(epochs.review)",
      "changed.push(epochs.lead)",
      "review validity changes publish to the retained generation",
    ],
  ])("detects a lost production argument in %s", (file, original, replacement, obligation) => {
    const read = (name: string) => {
      const source = readBackendTransitionFile(name);
      if (name !== file) return source;
      expect(source.split(original)).toHaveLength(2);
      return source.replace(original, replacement);
    };
    expect(auditClaudePhysicalBoundary({ read }).missing).toContain(obligation);
  });

  it("detects extraction of the physical stdin method from its transport owner", () => {
    const file = "agents/claude/claude-send-trace.ts";
    const read = (name: string) => {
      const source = readBackendTransitionFile(name);
      if (name !== file) return source;
      return source.replace("stdin.write(data,", "const writer = stdin.write; writer(data,");
    };
    expect(auditClaudePhysicalBoundary({ read })).toMatchObject({
      missing: ["physical stdin"],
      unexpected: [file + ": escaped physical writer stdin.write"],
    });
  });
});
