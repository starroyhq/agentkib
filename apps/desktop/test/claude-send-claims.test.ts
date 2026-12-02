// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ClaudeSendClaims } from "../../../packages/backend/src/agents/claude/claude-send-claims";
import { ClaudeSendHistory } from "../../../packages/backend/src/agents/claude/claude-send-history";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
} from "../../../packages/backend/src/managed-ledger";

const temporary: string[] = [];
afterEach(async () => {
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true });
});

async function fixture(actor = "this-device") {
  const root = await mkdtemp(join(tmpdir(), "agentkib-send-claims-"));
  temporary.push(root);
  const id = "fixture-session";
  const claims = new ClaudeSendClaims(root, 64);
  const requestId = randomUUID();
  const input = {
    requestId: randomUUID(),
    deviceId: "this-device",
    sendClaimSequence: claims.snapshot(id),
  };
  claimManagedCommand(root, requestId, id, "fixture", actor, {
    operation: "send",
    executionMode: "claude-managed",
  });
  claims.claimed(id, requestId, actor);
  return {
    id,
    input,
    claims,
    dispatched: () => dispatchManagedCommand(root, requestId),
    finish: (result: Record<string, unknown>) => finishManagedCommand(root, requestId, result),
  };
}

it("waits for a same-device claim to resolve to a verified refusal", async () => {
  const f = await fixture();
  let now = 0;
  const history = new ClaudeSendHistory({
    now: () => now,
    read: (read) => read(),
    sleep: async (ms) => {
      now += ms;
      if (now === 200)
        f.finish({ accepted: false, completed: false, controlOutcome: "not-dispatched" });
    },
  });
  await history.waitForClaims(f.id, f.input, f.claims);
  expect(now).toBe(200);
  expect(f.claims.pending(f.id, f.input)).toBe(false);
});

it.each(["accepted", "dispatched", "other-device"] as const)(
  "treats the intervening %s claim as a real conflict",
  async (state) => {
    const f = await fixture(state === "other-device" ? "other-device" : "this-device");
    if (state === "accepted") f.finish({ accepted: true, controlOutcome: "accepted" });
    else if (state === "dispatched") f.dispatched();
    else f.finish({ accepted: false, controlOutcome: "not-dispatched" });
    expect(() => f.claims.pending(f.id, f.input)).toThrow("turn-interleaved");
  },
);

it("rejects with the retryable reason after four seconds of unknown outcome", async () => {
  const f = await fixture();
  f.finish({ accepted: false, controlOutcome: "unknown" });
  let now = 0;
  const history = new ClaudeSendHistory({
    now: () => now,
    read: (read) => read(),
    sleep: async (ms) => {
      now += ms;
    },
  });
  await expect(history.waitForClaims(f.id, f.input, f.claims)).rejects.toThrow(
    "send-admission-unsettled",
  );
  expect(now).toBe(4000);
});
