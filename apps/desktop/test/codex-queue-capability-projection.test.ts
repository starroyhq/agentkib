import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { REMOTE_CAPABILITIES } from "@agentkib/runtime-protocol";
import {
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  type ReadDeliveryReply,
} from "@agentkib/backend/read-delivery-ipc";
import { openReadDeliveryService } from "@agentkib/backend/read-delivery-service";
import { describe, expect, it, vi } from "vitest";
import { ManagedCodexState } from "../../../packages/backend/src/agents/codex/managed-codex-state";
import { readManagedRecord } from "../../../packages/backend/src/managed-ledger";
import { acquirePortableFileLease } from "../../../packages/backend/src/managed-session-lock";
import { cleanups, fixture, forkId, nativeId } from "./fixtures/codex-auto-continue";

function readers(f: ReturnType<typeof fixture>) {
  const sessionId = f.summary.id;
  return {
    capabilities: () =>
      f.web.managedQuery({ operation: "capabilities", sessionId, experimentalEnabled: true }),
    queue: () => f.web.managedQueueList({ operation: "queue-list", sessionId }),
  };
}

describe("Codex queue capability source agreement", () => {
  describe.each(["0.147.0", "0.167.0"])("resident Codex %s", (version) => {
    it.each(["HOME", "thread", "execution directory", "native directory"] as const)(
      "withdraws every dependent feature when the %s is already invalid",
      async (change) => {
        const f = fixture();
        const cwd = path.join(f.workspace, "fixture-execution");
        mkdirSync(cwd);
        const nativeEntry = path.join(f.workspace, "fixture-native-entry");
        if (change === "native directory") symlinkSync(cwd, nativeEntry, "junction");
        f.setCwd(change === "native directory" ? nativeEntry : cwd);
        f.setServerUserAgent(`agentkib/${version}`);
        if (version === "0.147.0") f.withoutQueue();
        expect(await f.send()).toMatchObject({ accepted: true });
        expect(await f.send({ operation: "queue-add", text: "Host item" })).toMatchObject({
          accepted: true,
        });
        expect(await f.send({ operation: "queue-pause" })).toMatchObject({ accepted: true });

        const { capabilities, queue } = readers(f);
        const available = await capabilities();
        expect(available.features).toMatchObject({
          queue: { available: true },
          "queue-list": { available: true },
          "queue-add": { available: true },
          "queue-delete": { available: true },
          "queue-resume": { available: true },
          [REMOTE_CAPABILITIES.session.stopPausesQueue]: { available: true },
        });

        const directory =
          change === "HOME" ? f.home : change === "native directory" ? nativeEntry : cwd;
        if (change === "native directory")
          expect(readManagedRecord(f.root, f.summary.id)?.cwd).toBe(cwd);
        const displaced = path.join(f.root, "displaced");
        const thread =
          change === "thread"
            ? vi.spyOn(ManagedCodexState.prototype, "nativeId", "get").mockReturnValue(forkId)
            : undefined;
        const replace = change === "HOME";
        if (!thread) {
          renameSync(directory, displaced);
          if (replace) mkdirSync(directory);
        }
        const reason = {
          HOME: "codex-home-changed",
          thread: "native-session-unconfirmed",
          "execution directory": "codex-session-directory-missing",
          "native directory": "codex-session-directory-missing",
        }[change];

        try {
          const nativeCalls = [...f.methods];
          const result = await capabilities();
          expect(result).toMatchObject({ reason });
          expect(result.features).toMatchObject({
            queue: { available: false, reason },
            "queue-list": { available: false, reason },
            "queue-add": { available: false, reason },
            "queue-update": { available: false, reason },
            "queue-delete": { available: false, reason },
            "queue-reorder": { available: false, reason },
            "queue-pause": { available: false, reason },
            "queue-resume": { available: false, reason },
            [REMOTE_CAPABILITIES.session.stopPausesQueue]: { available: false, reason },
          });
          expect(result.features?.send).toEqual(available.features?.send);
          await expect(queue()).rejects.toMatchObject({ refusal: { code: reason } });
          expect(f.methods).toEqual(nativeCalls);
        } finally {
          thread?.mockRestore();
          if (!thread) {
            if (replace) rmSync(directory, { recursive: true });
            renameSync(displaced, directory);
          }
        }
        await expect(queue()).resolves.toMatchObject({
          paused: true,
          data: [{ text: "Host item" }],
        });
        await expect(capabilities()).resolves.toMatchObject({
          features: { "queue-list": { available: true } },
        });
      },
    );
  });

  it.each(["during observation", "before preparation"] as const)(
    "invalidates an original negative capability when its directory recovers %s",
    async (stage) => {
      const f = fixture();
      const sessionId = f.summary.id;
      const cwd = path.join(f.workspace, "fixture-execution");
      mkdirSync(cwd);
      f.setCwd(cwd);
      f.setServerUserAgent("agentkib/0.167.0");
      expect(await f.send()).toMatchObject({ accepted: true });
      const { capabilities } = readers(f);
      const original = path.join(f.root, "displaced");
      renameSync(cwd, original);
      const nativeCalls = [...f.methods];
      if (stage === "during observation") {
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<Awaited<ReturnType<typeof f.version>>>();
        f.version.mockImplementationOnce(() => {
          started.resolve();
          return finish.promise;
        });
        const reading = capabilities();
        try {
          await started.promise;
          renameSync(original, cwd);
        } finally {
          finish.resolve({ executable: "fixture", reason: null });
        }
        await expect(reading).rejects.toMatchObject({
          refusal: { code: "session-unavailable" },
        });
      } else {
        const service = openReadDeliveryService(f.root);
        const client = {};
        try {
          const result = await service.request(
            client,
            READ_DELIVERY_READ,
            {
              deliveryRequestId: randomUUID(),
              deleteProtection: "not-required-v1",
              host: {
                request: { operation: "capabilities", sessionId, experimentalEnabled: true },
              },
            },
            () => true,
            async () => ({ result: await capabilities() }),
          );
          expect(result).toMatchObject({
            result: {
              result: { features: { "queue-list": { available: false } } },
              candidate: {
                source: {
                  kind: "limited-capabilities",
                  directories: expect.arrayContaining([
                    expect.objectContaining({ role: "execution-directory", state: "absent" }),
                  ]),
                },
              },
            },
          });
          const { candidate } = result.result as ReadDeliveryReply<unknown>;
          if (!candidate) throw new Error("The initial negative observation must be deliverable");
          renameSync(original, cwd);
          const prepare = await service.request(
            client,
            READ_DELIVERY_PREPARE,
            { candidate: candidate.id, binding: "a".repeat(43), target: candidate.target },
            () => true,
            async () => ({}),
          );
          expect(prepare).not.toHaveProperty("result");
          expect(prepare).toMatchObject({
            error: { data: { readRefusal: { code: "codex-session-directory-unverified" } } },
          });
        } finally {
          service.close();
        }
      }
      expect(f.methods).toEqual(nativeCalls);
      await expect(capabilities()).resolves.toMatchObject({
        features: { "queue-list": { available: true } },
      });
    },
  );

  describe.each(["indexed", "persisted"])("%s personal waiting item", (source) => {
    it.each(["absent", "ordinary file"])(
      "preserves the original source refusal when the directory is an %s",
      async (failure) => {
        const f = fixture();
        const sessionId = f.summary.id;
        const cwd = path.join(f.workspace, "fixture-execution");
        mkdirSync(cwd);
        f.setCwd(cwd);
        if (source === "persisted") {
          expect(await f.send()).toMatchObject({ accepted: true });
          f.servers.at(-1)!.complete();
          expect(await f.live()).toMatchObject({ status: "idle" });
          await expect(
            f.web.managedLifecycle({
              operation: "release",
              sessionId,
              deviceId: "fixture",
              requestId: randomUUID(),
            }),
          ).resolves.toMatchObject({ accepted: true, released: true });
        }
        const writers = path.join(f.home, "thread-writer-locks");
        mkdirSync(writers, { recursive: true });
        cleanups.push(acquirePortableFileLease(path.join(writers, `${nativeId}.lock`)));
        const requestId = randomUUID();
        const live = await f.live();
        expect(await f.sendWithState(live, { deviceId: "desktop-local", requestId })).toMatchObject(
          {
            accepted: true,
            status: "waiting-for-owner",
          },
        );
        expect(Boolean(readManagedRecord(f.root, sessionId))).toBe(source === "persisted");
        const { capabilities, queue } = readers(f);
        await expect(capabilities()).resolves.toMatchObject({ ownerWaitQueue: true });
        await expect(queue()).resolves.toMatchObject({ data: [{ id: requestId }] });

        const displaced = path.join(f.root, "displaced");
        renameSync(cwd, displaced);
        if (failure === "ordinary file") writeFileSync(cwd, "fixture");
        const reason =
          failure === "ordinary file"
            ? "codex-session-directory-not-directory"
            : "codex-session-directory-missing";
        try {
          const nativeCalls = [...f.methods];
          const result = await capabilities();
          expect(result).not.toHaveProperty("ownerWaitQueue");
          expect(result).toMatchObject({
            reason,
            features: {
              "queue-list": { available: false, reason },
              "queue-delete": { available: false, reason },
              send: { available: false, reason },
            },
          });
          await expect(queue()).rejects.toMatchObject({ refusal: { code: reason } });
          expect(f.methods).toEqual(nativeCalls);
        } finally {
          if (failure === "ordinary file") rmSync(cwd);
          renameSync(displaced, cwd);
        }
        await expect(capabilities()).resolves.toMatchObject({ ownerWaitQueue: true });
        await expect(queue()).resolves.toMatchObject({ data: [{ id: requestId }] });
      },
    );
  });
});
