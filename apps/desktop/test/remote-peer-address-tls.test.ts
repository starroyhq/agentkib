// @vitest-environment node

import { expect, it, vi } from "vitest";
import {
  announcePeer,
  holdReply,
  peerFixture,
  peerStatus,
  peerWire,
} from "./fixtures/remote-peer-tls";

const movedAddress = "192.168.20.10:39112";

function observeHeartbeat(address: string) {
  const started = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<unknown>();
  peerWire.requestStarted = (request, _signal, _peerId, endpoint) => {
    if (request.op === "heartbeat" && endpoint === address) started.resolve();
  };
  peerWire.afterExchange = (request, outcome, endpoint) => {
    if (request.op === "heartbeat" && endpoint === address) finished.resolve(outcome);
  };
  return { started: started.promise, finished: finished.promise };
}

async function connectController(f: Awaited<ReturnType<typeof peerFixture>>) {
  const heartbeat = observeHeartbeat(f.address);
  const controller = await f.pairedController();
  await heartbeat.started;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await heartbeat.finished).toMatchObject({ result: { capabilities: expect.any(Array) } });
  await controller.request({ operation: "discover" });
  return controller;
}

function useHeartbeatClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
}

it("uses a discovery hint for the same paired host only after its new TLS endpoint responds", async () => {
  useHeartbeatClock();
  const f = await peerFixture();
  const controller = await connectController(f);
  const grant = f.readHostConfig().authorized[f.viewer.id]?.grant_id;
  expect(grant).toEqual(expect.any(String));
  expect((await f.configureHost(true, movedAddress)).local).toMatchObject({
    id: f.hostId,
    address: movedAddress,
  });
  await expect(controller.request({ operation: "catalog", id: f.hostId })).rejects.toThrow(
    "REMOTE_OFFLINE",
  );
  announcePeer(f.hostId, movedAddress);
  expect(await controller.request({ operation: "discover" })).toMatchObject({
    discovered: [{ id: f.hostId, address: movedAddress }],
  });
  const gate = holdReply("catalog");
  const reply = controller.request({ operation: "catalog", id: f.hostId });
  try {
    expect(await Promise.race([gate.settled, reply])).toMatchObject({
      result: { sessions: [{ id: f.sessionId }] },
    });
    expect((await peerStatus(controller)).connections).toMatchObject([{ address: f.address }]);
    expect(f.readViewerConfig().connections[f.hostId]?.address).toBe(f.address);
  } finally {
    gate.send();
  }
  await expect(reply).resolves.toMatchObject({ sessions: [{ id: f.sessionId }] });
  expect((await peerStatus(controller)).connections).toMatchObject([
    { id: f.hostId, address: movedAddress, status: "online" },
  ]);
  expect(f.readViewerConfig().connections[f.hostId]?.address).toBe(movedAddress);
  expect(f.readHostConfig().authorized[f.viewer.id]?.grant_id).toBe(grant);
});

it("recovers a paired connection on heartbeat after the host changes address", async () => {
  useHeartbeatClock();
  const intervals = vi.spyOn(globalThis, "setInterval");
  const f = await peerFixture();
  const controller = await connectController(f);
  await f.configureHost(true, movedAddress);
  const heartbeat = observeHeartbeat(movedAddress);
  announcePeer(f.hostId, movedAddress);

  const callback = intervals.mock.calls.find(([, ms]) => ms === 10_000)?.[0] as
    | (() => Promise<void> | undefined)
    | undefined;
  expect(callback).toBeTypeOf("function");
  const checked = callback!();
  await heartbeat.started;
  expect(f.readViewerConfig().connections[f.hostId]?.address).toBe(f.address);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await heartbeat.finished).toMatchObject({ result: { capabilities: expect.any(Array) } });
  await checked;
  expect((await peerStatus(controller)).connections).toMatchObject([
    { id: f.hostId, address: movedAddress, status: "online" },
  ]);
});

it("does not replay a read-state update if the host changes address after executing it", async () => {
  useHeartbeatClock();
  const readState = {
    source: "agentkib" as const,
    status: "read" as const,
    freshness: "current" as const,
    version: "fixture-v2",
    firstUnread: null,
    latestResult: null,
  };
  const update = vi.fn(async () => readState);
  const f = await peerFixture({
    readStates: {
      get: async () => readState,
      update,
      project: (rows) => rows,
    },
  });
  const controller = await connectController(f);
  const gate = holdReply("read-state-update");
  const reply = controller
    .request({
      operation: "read-state-update",
      id: f.hostId,
      sessionId: f.sessionId,
      expectedVersion: "fixture-v1",
      seenResultId: null,
    })
    .catch((error: unknown) => error);
  try {
    expect(await Promise.race([gate.settled, reply])).toMatchObject({
      result: { readState },
    });
    announcePeer(f.hostId, movedAddress);
    await f.configureHost(true, movedAddress);
    expect(await reply).toMatchObject({ message: "REMOTE_OFFLINE" });
  } finally {
    gate.send();
  }
  expect(update).toHaveBeenCalledTimes(1);
  expect((await peerStatus(controller)).connections).toMatchObject([{ address: f.address }]);
  expect(f.readViewerConfig().connections[f.hostId]?.address).toBe(f.address);
  await expect(controller.request({ operation: "catalog", id: f.hostId })).resolves.toMatchObject({
    sessions: [{ id: f.sessionId }],
  });
});
