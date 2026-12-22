// @vitest-environment node
import type { ReadDeliveryTicket } from "@agentkib/backend/read-delivery-coordination";
import {
  handoffReadDelivery,
  readDeliveryBinding,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  type ReadDeliveryReply,
} from "@agentkib/backend/read-delivery-ipc";
import { openReadDeliveryService } from "@agentkib/backend/read-delivery-service";
import { mkdir, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { REMOTE_ERROR_CODES, REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import type { HostSessionRequest } from "../electron/main/web/service";
import { fixture } from "./fixtures/codex-auto-continue";
import { startHost } from "./session-baseline/harness";

describe.each(["desktop", "paired"] as const)(
  "Codex HOME-bound queue delivery on %s",
  (transport) => {
    it.each(["native reply", "native failure"] as const)(
      "discards the whole paused queue after a HOME switch during %s",
      async (outcome) => {
        const f = fixture();
        f.setServerUserAgent("agentkib/0.167.0");
        const sessionId = f.summary.id;
        const oldText = "Original paused queue item";
        expect(await f.send()).toMatchObject({ accepted: true });
        const queued = (await f.send({ operation: "queue-add", text: oldText })) as {
          queuedSubmission: { id: string };
        };
        expect(queued).toMatchObject({ accepted: true });
        expect(await f.send({ operation: "queue-pause" })).toMatchObject({ accepted: true });

        const picked = join(f.root, "selected-home");
        const alternate = join(f.root, "another-home");
        await mkdir(alternate);
        await symlink(f.home, picked, "junction");
        vi.spyOn(f.readers, "codexHome").mockReturnValue(picked);
        const host = await startHost({
          root: f.root,
          workspace: f.workspace,
          rpc: async (method, input) => {
            const { request } = (input as HostSessionRequest).host;
            if (method === "session.request" && request.operation === "catalog")
              return { sessions: [f.summary] };
            if (method !== "session.request" || request.operation !== "queue-list")
              throw new Error("unexpected session read");
            try {
              return await f.web.managedQueueList(request);
            } catch (error) {
              if (!(error instanceof Error)) throw error;
              throw new RuntimeRequestError({
                code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
                message: "Backend request failed",
                data: { detail: error.message },
              });
            }
          },
        });
        try {
          const path = "/managed/queue?sessionId=" + sessionId;
          const read = () => (transport === "desktop" ? host.desktop(path) : host.http(path));
          expect(await read()).toMatchObject({
            status: 200,
            body: { paused: true, data: [{ id: queued.queuedSubmission.id, text: oldText }] },
          });
          const inNative = Promise.withResolvers<void>();
          const finish = Promise.withResolvers<void>();
          f.intercept((method) => {
            if (method !== "thread/queue/list") return;
            inNative.resolve();
            return finish.promise.then(() => {
              if (outcome === "native failure") throw new Error("synthetic list failure");
              return {
                data: [{ id: "old-native", input: [{ type: "text", text: "Old native item" }] }],
                nextCursor: null,
              };
            });
          });
          const pending = read();
          try {
            await inNative.promise;
            await unlink(picked);
            await symlink(alternate, picked, "junction");
          } finally {
            finish.resolve();
          }
          expect(await pending).toEqual({
            status: 409,
            body: {
              error: REMOTE_ERROR_CODES.staleState,
              reason: REMOTE_ERROR_CODES.codexHomeChanged,
            },
          });
          f.intercept(() => undefined);
          await unlink(picked);
          await symlink(f.home, picked, "junction");
          expect(await read()).toMatchObject({
            status: 200,
            body: { paused: true, data: [{ id: queued.queuedSubmission.id, text: oldText }] },
          });
          expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
        } finally {
          await host.dispose();
        }
      },
    );
  },
);

describe.each(["before preparation", "before final handoff"] as const)(
  "private Codex queue proof %s",
  (stage) => {
    it.each([
      { outcome: "reply", change: false },
      { outcome: "reply", change: true },
      { outcome: "fallback", change: false },
      { outcome: "fallback", change: true },
    ])(
      "carries the original HOME after native $outcome, changed=$change",
      async ({ outcome, change }) => {
        const f = fixture();
        f.setServerUserAgent("agentkib/0.167.0");
        const sessionId = f.summary.id;
        const text = "Paused fixture item";
        expect(await f.send()).toMatchObject({ accepted: true });
        expect(await f.send({ operation: "queue-add", text })).toMatchObject({ accepted: true });
        expect(await f.send({ operation: "queue-pause" })).toMatchObject({ accepted: true });
        const entry = join(f.root, "read-home");
        const alternate = join(f.root, "alternate-home");
        await mkdir(alternate);
        await symlink(f.home, entry, "junction");
        vi.spyOn(f.readers, "codexHome").mockReturnValue(entry);
        f.intercept((method) => {
          if (method !== "thread/queue/list") return;
          if (outcome === "fallback") throw new Error("synthetic list failure");
          return { data: [], nextCursor: null };
        });
        const authority = openReadDeliveryService(f.root);
        const client = {};
        const request = { operation: "queue-list", sessionId };
        const unchanged = f.methods.filter((method) => method !== "thread/queue/list");
        try {
          const response = await authority.request(
            client,
            READ_DELIVERY_READ,
            { host: { request } },
            () => true,
            async () => ({
              result: await f.web.managedQueueList(request),
            }),
          );
          const candidateReply = response.result as ReadDeliveryReply<unknown>;
          expect(candidateReply).toMatchObject({
            result: { paused: true, data: [expect.objectContaining({ text })] },
            candidate: { source: { homeEntry: entry } },
          });
          const { candidate, result } = candidateReply;
          const prepared = Buffer.from(JSON.stringify(result));
          const binding = readDeliveryBinding(["queue-fixture", "original-request"], prepared);
          const claim = () =>
            authority.request(
              client,
              READ_DELIVERY_PREPARE,
              { candidate: candidate!.id, binding },
              () => true,
              async () => ({}),
            );
          let ticket = stage === "before final handoff" ? await claim() : undefined;
          if (ticket) expect(ticket).toHaveProperty("result.slot");
          if (change) {
            await unlink(entry);
            await symlink(alternate, entry, "junction");
          }
          ticket ??= await claim();
          const receive = vi.fn();
          const deliver = () =>
            handoffReadDelivery(
              f.root,
              candidate!,
              ticket.result as ReadDeliveryTicket,
              binding,
              () => {},
              receive,
            );
          if (change) {
            if (stage === "before preparation")
              expect(ticket).toMatchObject({
                error: { data: { detail: REMOTE_ERROR_CODES.codexHomeChanged } },
              });
            else expect(deliver).toThrow(REMOTE_ERROR_CODES.codexHomeChanged);
            expect(receive).not.toHaveBeenCalled();
            await unlink(entry);
            await symlink(f.home, entry, "junction");
          } else {
            deliver();
            expect(receive).toHaveBeenCalledOnce();
          }
          expect(await f.web.managedQueueList(request)).toMatchObject({
            paused: true,
            data: [expect.objectContaining({ text })],
          });
          expect(f.methods.filter((method) => method !== "thread/queue/list")).toEqual(unchanged);
        } finally {
          authority.close();
        }
      },
    );
  },
);
