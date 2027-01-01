// @vitest-environment node
import {
  READ_DELIVERY_CANCEL,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  readDeliveryTarget,
  type ReadDeliveryRole,
  type ReadDeliveryTarget,
} from "@agentkib/backend/read-delivery-ipc";
import { expect, it, vi } from "vitest";
import { LocalConversationResponse, prepareConversationJson } from "./conversation-transport";
import {
  bindStagedReadProjection,
  handoffReadOnce,
  SessionReadDelivery,
  stagedReadResponse,
} from "./read-delivery";
import type { HostSessionRequest } from "./service-types";

const sessionId = "sample-session";
const denied = { status: 409, code: "session-unavailable" };

function request(role: ReadDeliveryRole, id = sessionId): HostSessionRequest {
  return {
    host: {
      request: {
        sessionId: id,
        operation: role === "capabilities" ? "capabilities" : "queue-list",
        ...(role === "owner-wait" && { ownerWaitOnly: true }),
      },
    },
  };
}

function currentReply(target: ReadDeliveryTarget) {
  return {
    target,
    candidate: { id: target.role, instance: "sample-host", target },
    result:
      target.role === "capabilities"
        ? { sessionId: target.sessionId, features: {} }
        : { sessionId: target.sessionId, data: [] },
  };
}

function fixture(
  response: (target: ReadDeliveryTarget) => unknown = currentReply,
  role: ReadDeliveryRole = "capabilities",
) {
  const reads = vi.fn(response);
  const cancel = vi.fn();
  const prepare = vi.fn();
  const readWithoutDelivery = vi.fn(async () => undefined);
  const delivery = new SessionReadDelivery(
    {
      dataDir: "fixture-only",
      connect: () => ({
        current: () => true,
        async request<T>(method: string, params: unknown): Promise<T> {
          if (method === READ_DELIVERY_CANCEL) return cancel(params) as T;
          if (method === READ_DELIVERY_PREPARE) return prepare(params) as T;
          if (method !== READ_DELIVERY_READ) throw new Error("Unexpected method");
          const target = readDeliveryTarget(params);
          if (!target) throw new Error("The private read must name its target");
          return reads(target) as T;
        },
      }),
    },
    { sessionId, role, workspaceId: "fixture" },
  );
  return { delivery, reads, cancel, prepare, readWithoutDelivery };
}

it("requires a separate observation for an empty owner page when capability projection uses it", async () => {
  const { delivery, reads, readWithoutDelivery } = fixture();
  await delivery.read(request("capabilities"), readWithoutDelivery, true);
  delivery.expectOwnerWait();
  expect(() => delivery.stage(new LocalConversationResponse(), () => {})).toThrow(
    expect.objectContaining(denied),
  );

  expect(await delivery.read(request("owner-wait"), readWithoutDelivery, true)).toEqual({
    sessionId,
    data: [],
  });
  expect(reads.mock.calls.map(([target]) => target.role)).toEqual(["capabilities", "owner-wait"]);
  expect(delivery.stage(new LocalConversationResponse(), () => {})).toBe(true);
  expect(readWithoutDelivery).not.toHaveBeenCalled();
  delivery.close();
});

it.each(["absent proof", "different role", "wrong request", "absent page"] as const)(
  "will not stage a capability response when the owner observation has %s",
  async (fault) => {
    const { delivery, cancel, prepare, readWithoutDelivery } = fixture((target) => {
      const reply = currentReply(target);
      if (target.role === "capabilities") return reply;
      switch (fault) {
        case "absent proof":
          return { ...reply, candidate: undefined };
        case "different role":
          return {
            ...reply,
            candidate: { ...reply.candidate, target: { ...target, role: "queue" } },
          };
        case "wrong request":
          return {
            ...reply,
            candidate: { ...reply.candidate, target: { ...target, requestId: "another-request" } },
          };
        case "absent page":
          return { ...reply, result: { sessionId } };
      }
    });

    await delivery.read(request("capabilities"), readWithoutDelivery, true);
    delivery.expectOwnerWait();
    await expect(
      delivery.read(request("owner-wait"), readWithoutDelivery, true),
    ).rejects.toMatchObject(denied);
    expect(() => delivery.stage(new LocalConversationResponse(), () => {})).toThrow(
      expect.objectContaining(denied),
    );
    expect(cancel.mock.calls).toEqual([
      [{ candidate: "capabilities" }],
      ...(fault === "absent page" ? [[{ candidate: "owner-wait" }]] : []),
    ]);
    expect(prepare).not.toHaveBeenCalled();
    expect(readWithoutDelivery).not.toHaveBeenCalled();
  },
);

it.each([
  { next: "queue", id: sessionId },
  { next: "owner-wait", id: sessionId },
  { next: "queue", id: "another-session" },
] as const)("stops a second unplanned $next read for $id before RPC", async ({ next, id }) => {
  const { delivery, reads, cancel, readWithoutDelivery } = fixture(currentReply, "queue");
  await delivery.read(request("queue"), readWithoutDelivery, true);
  await expect(delivery.read(request(next, id), readWithoutDelivery, true)).rejects.toMatchObject(
    denied,
  );
  expect(reads).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledExactlyOnceWith({ candidate: "queue" });
  expect(() => delivery.stage(new LocalConversationResponse(), () => {})).toThrow(
    expect.objectContaining(denied),
  );
});

it("does not attempt another transport write if the first write throws after beginning", () => {
  const res = new LocalConversationResponse();
  const begin = vi.fn(() => {
    throw new Error("Transport stopped");
  });
  const next = vi.fn();
  const closed = vi.fn();
  res.once("close", closed);
  expect(() => handoffReadOnce(res, begin)).toThrow("Transport stopped");
  expect(res.destroyed).toBe(true);
  expect(closed).toHaveBeenCalledOnce();
  expect(() => handoffReadOnce(res, next)).toThrow(expect.objectContaining(denied));
  expect(begin).toHaveBeenCalledOnce();
  expect(next).not.toHaveBeenCalled();
});

it("cannot authorize a changed queue pause reason from the returned read object", async () => {
  const observed = {
    sessionId,
    data: [],
    paused: true,
    requiresResume: true,
    reason: "authorization-changed",
  };
  const { delivery, readWithoutDelivery, prepare } = fixture(
    (target) => ({ ...currentReply(target), result: observed }),
    "queue",
  );
  await delivery.read(request("queue"), readWithoutDelivery, true);
  const response = new LocalConversationResponse();
  delivery.stage(response, () => {});
  observed.reason = "user-paused";
  expect(() =>
    bindStagedReadProjection(response, 200, prepareConversationJson(response, observed, false)),
  ).toThrow(expect.objectContaining(denied));
  expect(prepare).not.toHaveBeenCalled();
  expect(() => stagedReadResponse(response)).toThrow(expect.objectContaining(denied));
  delivery.close();
});

it("hands off the prepared projection independently of later in-memory response state", async () => {
  const { delivery, readWithoutDelivery } = fixture();
  const projected = { sessionId, features: {} };
  const response = new LocalConversationResponse();
  await delivery.read(request("capabilities"), readWithoutDelivery, true);
  delivery.stage(response, () => {});
  const prepared = prepareConversationJson(response, projected, false);
  bindStagedReadProjection(response, 200, prepared);
  prepared.bytes.fill(0);
  response.statusCode = 409;
  response.body = { sessionId, features: { "queue-list": { available: true } } };
  const first = stagedReadResponse(response);
  expect(first).toEqual({ status: 200, body: projected });
  (first.body as typeof projected).features = { "queue-list": { available: false } };
  expect(stagedReadResponse(response)).toEqual({ status: 200, body: projected });
  delivery.close();
});
