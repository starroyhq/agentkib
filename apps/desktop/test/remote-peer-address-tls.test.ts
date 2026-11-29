// @vitest-environment node

import { expect, it, vi } from "vitest";
import {
  announcePeer,
  announcePublishedPeer,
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

it.each([
  ["IPv4", "192.168.20.12:39091", false],
  ["IPv4 without an A record", "192.168.20.12:39091", true],
  ["port", movedAddress, false],
])(
  "uses the published %s change only after the new TLS endpoint responds",
  async (_, destination, omitAddressRecord) => {
    useHeartbeatClock();
    peerWire.interfaceAddresses = ["192.168.20.10", "192.168.20.12"];
    if (omitAddressRecord) peerWire.interfacesWithoutMac.add("192.168.20.12");
    const f = await peerFixture();
    const controller = await connectController(f);
    await f.host.request({ operation: "discover" });
    announcePublishedPeer(f.hostId);
    expect(await controller.request({ operation: "discover" })).toMatchObject({
      discovered: [{ id: f.hostId, address: f.address }],
    });
    const grant = f.readHostConfig().authorized[f.viewer.id]?.grant_id;
    expect(grant).toEqual(expect.any(String));
    peerWire.interfaceAddresses.unshift("192.168.20.11");
    expect((await f.configureHost(true, destination)).local).toMatchObject({
      id: f.hostId,
      address: destination,
    });
    await expect(controller.request({ operation: "catalog", id: f.hostId })).rejects.toThrow(
      "REMOTE_OFFLINE",
    );
    // Announce the new binding without the old listener's goodbye.
    announcePublishedPeer(f.hostId);
    expect(await controller.request({ operation: "discover" })).toMatchObject({
      discovered: [{ id: f.hostId, address: destination }],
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
      { id: f.hostId, address: destination, status: "online" },
    ]);
    expect(f.readViewerConfig().connections[f.hostId]?.address).toBe(destination);
    expect(f.readHostConfig().authorized[f.viewer.id]?.grant_id).toBe(grant);
  },
);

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
