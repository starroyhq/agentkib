// @vitest-environment node
import {
  READ_DELIVERY_CANCEL,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
} from "@agentkib/backend/read-delivery-ipc";
import { openReadDeliveryService } from "@agentkib/backend/read-delivery-service";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CodexOwnerWait } from "../../../packages/backend/src/agents/codex/owner-wait";
import { withPersonStop } from "../../../packages/backend/src/sessions/person-stop";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import type { HostSessionRequest } from "../electron/main/web/service";
import { fixture, nativeId } from "./fixtures/codex-auto-continue";
import { startHost } from "./session-baseline/harness";

const nativeRows = Array.from({ length: 100 }, (_, n) => ({
  id: `native-${n}`,
  input: [{ type: "text", text: `Fixture item ${n}` }],
}));

describe.each(["desktop direct", "paired HTTP", "paired WebSocket"] as const)(
  "Codex hosted queue size over %s",
  (transport) => {
    it.each(["paused-empty", "paused-with-item", "paused-after-person-stop"] as const)(
      "preserves native oversize with %s hosted queue",
      async (hostState) => {
        const f = fixture();
        f.setServerUserAgent("agentkib/0.167.0");
        expect(await f.send()).toMatchObject({ accepted: true });
        const queued = await f.send({ operation: "queue-add", text: "Paused fixture item" });
        expect(queued).toMatchObject({ accepted: true });
        const { id: hostItem } = queued.queuedSubmission as { id: string };
        let expectedReason = "user-paused";
        if (hostState === "paused-after-person-stop") {
          const live = await f.live();
          const stop = {
            operation: "stop",
            sessionId: f.summary.id,
            requestId: randomUUID(),
            deviceId: "fixture",
            runtimeBootId: live.runtimeBootId,
            expectedRevision: live.revision,
            experimentalEnabled: true,
            turnId: live.turnId,
          };
          f.intercept((method) => (method === "turn/interrupt" ? {} : undefined));
          expect(await withPersonStop(stop, () => f.web.managedControl(stop))).toMatchObject({
            accepted: true,
          });
          f.servers.at(-1)!.complete({ status: "interrupted" });
          expect(await f.live()).toMatchObject({ status: "idle" });
          expectedReason = "cancelled";
        } else {
          expect(await f.send({ operation: "queue-pause" })).toMatchObject({ accepted: true });
        }
        if (hostState === "paused-empty")
          expect(
            await f.send({ operation: "queue-delete", queuedSubmissionId: hostItem }),
          ).toMatchObject({ accepted: true });

        let page: "oversize" | "limit" | "unavailable" | "empty" | "recovered" = "oversize";
        f.intercept((method, params) => {
          if (method !== "thread/queue/list") return;
          if (page === "unavailable") throw new Error("Synthetic queue page unavailable");
          if (page === "empty") return { data: [], nextCursor: null };
          if (page === "recovered") return { data: [nativeRows[0]], nextCursor: null };
          if (params.cursor === "second")
            return { data: [{ ...nativeRows[0], id: "last-page" }], nextCursor: null };
          return { data: nativeRows, nextCursor: page === "oversize" ? "second" : null };
        });

        const client = {};
        const authority = openReadDeliveryService(f.root);
        let prepares = 0;
        const readQueue = ({ host }: HostSessionRequest) => f.web.managedQueueList(host.request);
        const host = await startHost({
          root: f.root,
          workspace: f.workspace,
          rpc: async (_method, input) => {
            const request = input as HostSessionRequest;
            if (request.host.request.operation === "catalog") return { sessions: [f.summary] };
            throw new Error("Expected the protected queue route");
          },
          readDelivery: {
            dataDir: f.root,
            connect: () => ({
              current: () => true,
              async request<T>(method: string, input: unknown): Promise<T> {
                if (
                  method !== READ_DELIVERY_READ &&
                  method !== READ_DELIVERY_PREPARE &&
                  method !== READ_DELIVERY_CANCEL
                )
                  throw new Error("Unexpected private queue method");
                const reply = await authority.request(
                  client,
                  method,
                  input,
                  () => true,
                  async () => ({ result: await readQueue(input as HostSessionRequest) }),
                );
                if (reply.error)
                  throw new RuntimeRequestError(
                    reply.error as ConstructorParameters<typeof RuntimeRequestError>[0],
                  );
                if (method === READ_DELIVERY_PREPARE) prepares++;
                return reply.result as T;
              },
            }),
          },
        });
        const socket = transport === "paired WebSocket" ? await host.socket() : undefined;
        try {
          const read =
            socket?.request ?? (transport === "desktop direct" ? host.desktop : host.http);
          const hostRows =
            hostState === "paused-empty" ? [] : [expect.objectContaining({ id: hostItem })];
          for (const family of ["codex", "managed"]) {
            const path = `/${family}/queue?sessionId=${f.summary.id}`;
            page = "oversize";
            const before = f.requests.length;
            const beforeTickets = prepares;
            expect(await read(path)).toEqual({
              status: 409,
              body: { error: REMOTE_ERROR_CODES.queueTooLarge },
            });
            expect(prepares).toBe(beforeTickets);
            expect(f.requests.slice(before)).toEqual([
              { method: "thread/queue/list", params: expect.objectContaining({ cursor: null }) },
              {
                method: "thread/queue/list",
                params: expect.objectContaining({ cursor: "second" }),
              },
            ]);

            page = "limit";
            expect(await read(path)).toMatchObject({
              status: 200,
              body: {
                paused: true,
                requiresResume: true,
                reason: expectedReason,
                data: nativeRows.map(({ id }) => expect.objectContaining({ id })),
              },
            });

            page = "unavailable";
            const beforePartial = f.methods.length;
            expect(await read(path)).toMatchObject({
              status: 200,
              body: { paused: true, requiresResume: true, reason: expectedReason, data: hostRows },
            });
            expect(f.methods.slice(beforePartial)).toEqual(["thread/queue/list", "thread/read"]);

            page = "empty";
            const beforeEmpty = f.methods.length;
            expect(await read(path)).toMatchObject({
              status: 200,
              body: { paused: true, requiresResume: true, reason: expectedReason, data: hostRows },
            });
            expect(f.methods.slice(beforeEmpty)).toEqual(["thread/queue/list"]);

            page = "recovered";
            expect(await read(path)).toMatchObject({
              status: 200,
              body: {
                paused: true,
                requiresResume: true,
                reason: expectedReason,
                data: [expect.objectContaining({ id: nativeRows[0].id }), ...hostRows],
              },
            });
            expect(prepares).toBe(beforeTickets + 4);
          }
        } finally {
          socket?.close();
          await host.dispose();
          authority.close();
        }
      },
    );
  },
);

it("preserves native oversize when a resident queue also holds a personal waiting item", async () => {
  const f = fixture();
  f.setServerUserAgent("agentkib/0.167.0");
  expect(await f.send()).toMatchObject({ accepted: true });
  const { revision, runtimeBootId } = await f.live();
  const sessionId = f.summary.id;
  const requestId = randomUUID();
  const bootId = String(runtimeBootId);
  const waiting = new CodexOwnerWait({
    dataDir: f.root,
    bootId,
    deliver: async () => ({ status: "paused" }),
    canDeliver: () => "paused",
    changed() {},
    report() {},
  });
  try {
    expect(
      waiting.accept(
        {
          request: {
            operation: "send",
            sessionId,
            requestId,
            deviceId: "desktop-local",
            runtimeBootId: bootId,
            expectedRevision: Number(revision),
            text: "Personal fixture item",
            experimentalEnabled: true,
          },
          nativeId,
          workspaceId: f.summary.workspace_id,
          home: f.home,
          lock: join(f.home, "thread-writer-locks", nativeId + ".lock"),
          acceptedAt: Date.now(),
          restrictNativePolicy: false,
        },
        "fixture fingerprint",
        { operation: "send" },
      ),
    ).toMatchObject({ status: "waiting-for-owner" });
  } finally {
    waiting.stop();
  }
  let rows = nativeRows;
  f.intercept((method) =>
    method === "thread/queue/list" ? { data: rows, nextCursor: null } : undefined,
  );
  const read = () => f.web.managedQueueList({ operation: "queue-list", sessionId });
  expect(await read()).toEqual({ data: [], complete: false, reason: "queue-too-large" });
  rows = nativeRows.slice(0, 99);
  expect(await read()).toMatchObject({
    complete: true,
    data: [
      expect.objectContaining({ id: requestId, ownerWait: true }),
      ...rows.map(({ id }) => expect.objectContaining({ id })),
    ],
  });
});
