import { requireReadDeliveryDirectory } from "@agentkib/backend/read-delivery-ipc";
// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { CodexHostQueue } from "../../../packages/backend/src/agents/codex/codex-host-queue";
import {
  CodexOwnerWait,
  type OwnerWaitEntry,
} from "../../../packages/backend/src/agents/codex/owner-wait";

async function directory() {
  const dir = await mkdtemp(join(tmpdir(), "ak-queue-authority-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const sessionId = "session";

function ownerWait(dir: string, bootId: string, revoked = false) {
  const deliver = vi.fn();
  const changed = vi.fn();
  const owner = new CodexOwnerWait({
    dataDir: dir,
    bootId,
    deliver,
    changed,
    canDeliver: () => (revoked ? "revoked" : "ready"),
    report: vi.fn(),
  });
  onTestFinished(() => owner.stop());
  return { owner, deliver, changed };
}

function waitingEntry(bootId: string): OwnerWaitEntry {
  return {
    request: {
      operation: "send",
      sessionId,
      requestId: randomUUID(),
      deviceId: "desktop-local",
      runtimeBootId: bootId,
      expectedRevision: 1,
      experimentalEnabled: true,
      text: "Synthetic wait",
    },
    nativeId: "native",
    workspaceId: "workspace",
    home: "/fixture/home",
    lock: "/fixture/home/writer.lock",
    acceptedAt: 1,
    restrictNativePolicy: false,
    worker: {
      sessionId,
      leadId: "lead",
      laneId: "lane",
      workspaceId: "workspace",
      deviceId: "device",
    },
  };
}

it("keeps an old revoked Worker wait intact during pure observation", async () => {
  const dir = await directory();
  const old = ownerWait(dir, "old");
  const next = ownerWait(dir, "next", true);
  const entry = waitingEntry("old");
  expect(old.owner.accept(entry, "fixture", {})).toMatchObject({ accepted: true });

  const observed = next.owner.observe(sessionId);
  expect(old.owner.read(sessionId)?.request.requestId).toBe(entry.request.requestId);
  expect(observed).toMatchObject({ request: { requestId: entry.request.requestId } });
  expect(next.owner.paused(observed!)).toBe(true);
  expect(next.deliver).not.toHaveBeenCalled();
  expect(next.changed).not.toHaveBeenCalled();
});

it("observes a stopped host queue from an earlier boot without recovering its durable state", async () => {
  const dir = await directory();
  const native = vi.fn(async () => ({ data: [], complete: true }));
  const send = vi.fn();
  const open = (bootId: string) => {
    const live = {
      sessionId,
      runtimeBootId: bootId,
      workspaceId: "workspace",
      executionMode: "codex-managed",
      status: "idle",
      sendEnabled: true,
      revision: 1,
    };
    return {
      live,
      queue: new CodexHostQueue(
        dir,
        bootId,
        () => ({ enabled: true, nativeId: "native", workspaceId: "workspace", agent: "codex" }),
        async () => live,
        send,
        () => {},
        { reconcile: async () => ({ outcome: "unknown" }) },
        native,
      ),
    };
  };
  const { queue: old } = open("old");
  expect(
    await old.serial.control({
      sessionId,
      operation: "queue-add",
      deviceId: "desktop-local",
      runtimeBootId: "old",
      requestId: randomUUID(),
      expectedRevision: 1,
      experimentalEnabled: true,
      text: "Synthetic queue item",
    }),
  ).toMatchObject({ accepted: true });
  old.serial.stopUserQueue(sessionId);
  const scope = old.serial.scope(sessionId)!;
  const before = old.serial.stateStore.peek(scope.key);
  const { queue: next, live } = open("next");
  const capabilities = {};
  Object.assign(capabilities, next.capabilityObservation(sessionId, live, true));
  const page = await next
    .readPlan(sessionId, 100, undefined, () => false)!
    .list(async () => ({
      kind: "page",
      page: { ...(await native()), nextCursor: null },
      directory: requireReadDeliveryDirectory("native-directory", dir),
    }));

  expect(old.serial.stateStore.peek(scope.key)).toEqual(before);
  expect(capabilities).toMatchObject({
    "queue-list": { available: true },
    "queue-delete": { available: false },
    "queue-add": { available: false },
  });
  expect(page).toMatchObject({
    complete: true,
    paused: true,
    reason: "cancelled",
    data: [
      {
        text: "Synthetic queue item",
        actions: { update: { available: false }, delete: { available: false } },
      },
    ],
  });
  expect(send).not.toHaveBeenCalled();
});
