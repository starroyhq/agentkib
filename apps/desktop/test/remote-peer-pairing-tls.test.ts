// @vitest-environment node

import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import type { RemoteTlsIdentity } from "../../../packages/backend/src/remote-tls";
import {
  peerFixture,
  peerStatus as status,
  peerWire,
  type PeerStatus,
} from "./fixtures/remote-peer-tls";

type Fixture = Awaited<ReturnType<typeof peerFixture>>;
type PairRequest = { id: string; expires_at: number };
const pairingInvalid = "REMOTE_PAIRING_INVALID";

async function startPairing(f: Fixture, value: string, identity?: RemoteTlsIdentity) {
  return (await f.exchange(
    { op: "pair", code: value, name: "Fixture viewer" },
    identity,
  )) as PairRequest;
}

const pairStatus = (f: Fixture, id: string, identity?: RemoteTlsIdentity) =>
  f.exchange({ op: "pair-status", id }, identity);

async function startControllerPairing(f: Fixture, viewer: RemoteAgent) {
  const response = (await viewer.request({
    operation: "pair",
    address: f.address,
    code: await f.generateCode(),
  })) as PairRequest;
  expect(response).toMatchObject({ id: (await status(f.host)).local.id, status: "pending" });
  return response;
}

function observePairStatusReply() {
  const reply = Promise.withResolvers<void>();
  const previous = peerWire.afterExchange;
  peerWire.afterExchange = (request, outcome) => {
    previous?.(request, outcome);
    if (request.op === "pair-status") reply.resolve();
  };
  return async () => {
    await reply.promise;
    // Allow the controller to process the completed TLS exchange.
    await setImmediate();
  };
}

async function expectConnection(viewer: RemoteAgent, id: string, expected: string) {
  expect((await status(viewer)).connections).toEqual([
    expect.objectContaining({ id, status: expected }),
  ]);
}

it("expires a pending TLS pairing at its code's deadline and refuses a late approval", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = await peerFixture({ pair: false });
  const value = await f.generateCode();
  const { pairing_expires_at: deadline } = await status(f.host);
  vi.setSystemTime(deadline! * 1000 - 1000);
  const request = await startPairing(f, value);
  expect(request.expires_at).toBe(deadline);
  expect((await status(f.host)).pending).toEqual([
    expect.objectContaining({ id: request.id, expires_at: deadline }),
  ]);
  await expect(pairStatus(f, request.id)).resolves.toEqual({ status: "pending" });
  vi.setSystemTime(request.expires_at * 1000);

  await expect(f.host.request({ operation: "approve", id: request.id })).rejects.toThrow(
    "pairing expired",
  );
  await expect(pairStatus(f, request.id)).rejects.toThrow(pairingInvalid);
  expect(await status(f.host)).toMatchObject({ pending: [], authorized: [], pairing_code: null });
});

it("invalidates a pairing code on its fifth unsuccessful attempt", async () => {
  const f = await peerFixture({ pair: false });
  const value = await f.generateCode();
  const mismatch = value === "00000000" ? "00000001" : "00000000";
  for (let attempt = 1; attempt <= 5; attempt++) {
    await expect(startPairing(f, mismatch)).rejects.toThrow(pairingInvalid);
    expect((await status(f.host)).pairing_code).toBe(attempt < 5 ? value : null);
  }
  await expect(startPairing(f, value)).rejects.toThrow(pairingInvalid);
  expect(await status(f.host)).toMatchObject({ pending: [], authorized: [] });
});

it("replaces a pending request when a new code is generated and accepts one new pairing", async () => {
  const f = await peerFixture({ pair: false });
  const first = await startPairing(f, await f.generateCode());
  const newCode = await f.generateCode();
  expect((await status(f.host)).pending).toEqual([]);
  await expect(pairStatus(f, first.id)).rejects.toThrow(pairingInvalid);
  await expect(f.host.request({ operation: "approve", id: first.id })).rejects.toThrow(
    "pairing expired",
  );

  const second = await startPairing(f, newCode);
  expect(second.id).not.toBe(first.id);
  await expect(pairStatus(f, second.id)).resolves.toEqual({ status: "pending" });
  expect((await status(f.host)).pending).toEqual([expect.objectContaining({ id: second.id })]);
});

it("consumes each code once when two fixture viewers request pairing", async () => {
  const f = await peerFixture({ pair: false });
  const value = await f.generateCode();
  const responses = await Promise.allSettled([
    startPairing(f, value),
    startPairing(f, value, f.newIdentity()),
  ]);
  const winner = responses.find((response) => response.status === "fulfilled");
  expect(winner?.status).toBe("fulfilled");
  expect(responses.find((response) => response.status === "rejected")).toMatchObject({
    reason: { message: pairingInvalid },
  });
  expect((await status(f.host)).pending).toEqual([
    expect.objectContaining({ id: winner!.value.id }),
  ]);
});

it("keeps pending and approved status visible only to the requesting TLS identity", async () => {
  const f = await peerFixture({ pair: false });
  const other = f.newIdentity();
  const request = await startPairing(f, await f.generateCode());

  await expect(pairStatus(f, request.id, other)).rejects.toThrow(pairingInvalid);
  await expect(pairStatus(f, request.id)).resolves.toEqual({ status: "pending" });
  await f.host.request({ operation: "approve", id: request.id });
  await expect(pairStatus(f, request.id, other)).rejects.toThrow(pairingInvalid);
  await expect(pairStatus(f, request.id)).resolves.toEqual({ status: "approved" });
  expect((await status(f.host)).authorized).toEqual([
    expect.objectContaining({ id: f.viewer.id, grant_id: request.id }),
  ]);
});

it("keeps a pending request on a name-only change on the same listener", async () => {
  const f = await peerFixture({ pair: false });
  const request = await startPairing(f, await f.generateCode());

  await f.configureHost(true, f.address, "Renamed fixture host");
  await expect(pairStatus(f, request.id)).resolves.toEqual({ status: "pending" });
  expect(await status(f.host)).toMatchObject({
    local: { name: "Renamed fixture host" },
    pending: [expect.objectContaining({ id: request.id })],
  });
});

it.each(["change listen port", "turn sharing off and on"])(
  "clears pending approval when the user chooses to %s",
  async (setting) => {
    const f = await peerFixture({ pair: false });
    const request = await startPairing(f, await f.generateCode());
    let newAddress = f.address;
    if (setting === "change listen port") {
      const [host, port] = f.address.split(":");
      newAddress = `${host}:${Number(port) + 1}`;
      await f.configureHost(true, newAddress);
    } else {
      await f.configureHost(false);
      expect(await status(f.host)).toMatchObject({ local: { enabled: false }, pending: [] });
      await f.configureHost(true);
    }

    await expect(
      f.exchange({ op: "pair-status", id: request.id }, f.viewer, newAddress),
    ).rejects.toThrow(pairingInvalid);
    await expect(f.host.request({ operation: "approve", id: request.id })).rejects.toThrow(
      "pairing expired",
    );
    expect(await status(f.host)).toMatchObject({ pending: [], authorized: [] });
  },
);

it.each([
  { decision: "approve", connection: "online" },
  { decision: "reject", connection: "rejected" },
])("polls via TLS until the host decides to $decision", async ({ decision, connection }) => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  const f = await peerFixture({ pair: false });
  const viewer = f.makeController();
  const firstReply = observePairStatusReply();
  const { id: hostId } = await startControllerPairing(f, viewer);
  const [pending] = (await status(f.host)).pending;
  await firstReply();

  await f.host.request({ operation: decision, id: pending.id });
  const decisionReply = observePairStatusReply();
  await vi.advanceTimersByTimeAsync(1500);
  await decisionReply();
  await expectConnection(viewer, hostId, connection);
});

it("stops polling when the controller reaches the pairing deadline", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const f = await peerFixture({ pair: false });
  const viewer = f.makeController();
  const firstReply = observePairStatusReply();
  let polls = 0;
  peerWire.beforeRequest = ({ op }) => {
    if (op === "pair-status") polls++;
  };
  const { id: hostId, expires_at: expires } = await startControllerPairing(f, viewer);
  await firstReply();
  vi.setSystemTime(expires * 1000);

  await vi.advanceTimersByTimeAsync(1500);
  await expectConnection(viewer, hostId, "expired");
  expect(polls).toBe(1);
});

it("stops polling when another TLS certificate is now on the paired endpoint", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const f = await peerFixture({ pair: false });
  const viewer = f.makeController();
  const firstReply = observePairStatusReply();
  const { id: hostId } = await startControllerPairing(f, viewer);
  await firstReply();
  await f.configureHost(false);
  const replacement = f.makeController();
  const configured = (await replacement.request({
    operation: "configure",
    enabled: true,
    address: f.address,
    name: "Replacement fixture host",
  })) as PeerStatus;
  expect(configured.local.id).not.toBe(hostId);

  const replacementReply = observePairStatusReply();
  await vi.advanceTimersByTimeAsync(1500);
  await replacementReply();
  expect((await status(viewer)).connections).toEqual([
    expect.objectContaining({ id: hostId, status: "identity-changed", error: "identity-changed" }),
  ]);
});

it("ignores the superseded poll's result when the controller initiates pairing again", async () => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  const f = await peerFixture({ pair: false });
  const viewer = f.makeController();
  const firstPoll = Promise.withResolvers<string>();
  const resumeFirst = Promise.withResolvers<void>();
  const oldOutcome = Promise.withResolvers<unknown>();
  let firstPendingId: string | undefined;
  peerWire.beforeRequest = async (request) => {
    if (request.op !== "pair-status" || firstPendingId !== undefined) return;
    firstPendingId = String(request.id);
    firstPoll.resolve(firstPendingId);
    await resumeFirst.promise;
  };
  peerWire.afterExchange = (request, outcome) => {
    if (request.op === "pair-status" && request.id === firstPendingId) oldOutcome.resolve(outcome);
  };
  try {
    await startControllerPairing(f, viewer);
    expect(await firstPoll.promise).toBe((await status(f.host)).pending[0].id);
    const latestReply = observePairStatusReply();
    const { id: hostId } = await startControllerPairing(f, viewer);
    const [latest] = (await status(f.host)).pending;
    expect(latest.id).not.toBe(firstPendingId);
    await latestReply();
    resumeFirst.resolve();
    expect(await oldOutcome.promise).toMatchObject({ error: { message: pairingInvalid } });
    // Drain the controller continuation for the completed TLS attempt before checking its state.
    await setImmediate();
    expect((await status(viewer)).connections).toEqual([
      expect.objectContaining({ id: hostId, status: "pending" }),
    ]);

    await f.host.request({ operation: "approve", id: latest.id });
    const decisionReply = observePairStatusReply();
    await vi.advanceTimersByTimeAsync(1500);
    await decisionReply();
    await expectConnection(viewer, hostId, "online");
  } finally {
    resumeFirst.resolve();
  }
});
