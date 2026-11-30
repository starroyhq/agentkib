// @vitest-environment node

import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import {
  peerPairingCommitment,
  peerPairingVerification,
} from "../../../packages/backend/src/remote-peer-pairing";
import type { RemoteTlsIdentity } from "../../../packages/backend/src/remote-tls";
import {
  holdReply,
  message,
  peerFixture,
  peerStatus as status,
  peerWire,
  type PeerStatus,
} from "./fixtures/remote-peer-tls";

type Fixture = Awaited<ReturnType<typeof peerFixture>>;
type ControllerPairing = { id: string; verification: string; expires_at: number };
const pairingInvalid = "REMOTE_PAIRING_INVALID";
const pairingAttemptsExhausted = "REMOTE_PAIRING_ATTEMPTS_EXHAUSTED";
const pairingUpdateRequired = "REMOTE_PAIRING_UPDATE_REQUIRED";

const pairStatus = (f: Fixture, id: string, identity?: RemoteTlsIdentity) =>
  f.exchange({ op: "pair-status", id }, identity);

async function startControllerPairing(f: Fixture, viewer: RemoteAgent) {
  const response = (await viewer.request({
    operation: "pair",
    address: f.address,
    code: await f.generateCode(),
  })) as ControllerPairing;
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

it("encodes the pairing hash and verification code in a fixed role order", () => {
  const client = "11".repeat(32);
  const host = "22".repeat(32);
  const nonce = "33".repeat(32);
  const challenge = "44".repeat(32);
  expect(peerPairingCommitment(nonce)).toBe(
    "deb0e38ced1e41de6f92e70e80c418d2d356afaaa99e26f5939dbc7d3ef4772a",
  );
  expect(peerPairingVerification(client, host, nonce, challenge)).toBe("581 384");
  expect(peerPairingVerification(host, client, nonce, challenge)).not.toBe("581 384");
});

it("pairs through the desktop controller and shows the same verification digits on both peers", async () => {
  const f = await peerFixture({ pair: false });
  const viewer = f.makeController();
  const requests: Array<{ request: Record<string, unknown>; peerId: string }> = [];
  peerWire.beforeRequest = (request, _signal, peerId) => {
    requests.push({ request, peerId });
  };
  const viewerId = (await status(viewer)).local.id;
  const gate = holdReply("pair-begin");
  const pairing = startControllerPairing(f, viewer);
  let challenge: string;
  try {
    const outcome = await Promise.race([
      gate.settled,
      pairing.then(() => {
        throw new Error("Pairing completed before the TLS challenge reply");
      }),
    ]);
    expect(outcome).toEqual({ result: { nonce: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    challenge = (outcome as { result: { nonce: string } }).result.nonce;
    expect(requests).toEqual([
      {
        peerId: viewerId,
        request: { op: "pair-begin", commitment: expect.stringMatching(/^[a-f0-9]{64}$/) },
      },
    ]);
    expect(await status(viewer)).toMatchObject({
      outgoing_pairing: [{ address: f.address, phase: "waiting-for-peer" }],
      connections: [],
    });
    expect(await status(f.host)).toMatchObject({ pending: [], authorized: [] });
  } finally {
    gate.send();
  }
  const response = await pairing;
  const { pending, authorized } = await status(f.host);

  expect(requests[1]).toMatchObject({
    peerId: viewerId,
    request: {
      op: "pair-finish",
      challenge,
      nonce: expect.stringMatching(/^[a-f0-9]{64}$/),
      code: expect.stringMatching(/^\d{8}$/),
    },
  });
  const nonce = requests[1]!.request.nonce as string;
  expect(requests[0]!.request.commitment).toBe(peerPairingCommitment(nonce));
  expect(challenge).not.toBe(nonce);
  expect(response).toMatchObject({
    name: "Fixture host",
    phase: "compare-digits",
    verification: peerPairingVerification(viewerId, f.hostId, nonce, challenge),
  });
  expect(pending).toEqual([
    expect.objectContaining({
      device_id: viewerId,
      phase: "compare-digits",
      verification: response.verification,
    }),
  ]);
  expect(await status(viewer)).not.toHaveProperty("outgoing_pairing");
  expect(authorized).toEqual([]);
});

it.each(["revoked", "unsupported remote operation"])(
  "asks the desktop user to update a host that refuses the new pairing operation with %s",
  async (legacyFailure) => {
    const f = await peerFixture({ pair: false });
    const viewer = f.makeController();
    const operations: unknown[] = [];
    peerWire.beforeRequest = ({ op }) => {
      operations.push(op);
      throw new Error(legacyFailure);
    };

    await expect(
      viewer.request({
        operation: "pair",
        address: f.address,
        code: await f.generateCode(),
      }),
    ).rejects.toHaveProperty("message", pairingUpdateRequired);
    expect(operations).toEqual(["pair-begin"]);
    expect(await status(f.host)).toMatchObject({ pending: [], authorized: [] });
    expect((await status(viewer)).connections).toEqual([]);
    expect(await status(viewer)).not.toHaveProperty("outgoing_pairing");
  },
);

it("declines the old pairing request and preserves the current code for an updated viewer", async () => {
  const f = await peerFixture({ pair: false });
  const code = await f.generateCode();

  await expect(f.exchange({ op: "pair", code, name: "Fixture viewer" })).rejects.toHaveProperty(
    "message",
    pairingUpdateRequired,
  );
  expect(await status(f.host)).toMatchObject({ pairing_code: code, pending: [], authorized: [] });
  await expect(f.requestPairing(code)).resolves.toHaveProperty("id", expect.any(String));
});

it("checks the original certificate before sending a reveal after a peer identity change", async () => {
  const f = await peerFixture({ pair: false });
  const viewer = f.makeController();
  const replacement = f.makeController();
  const replacementAddress = "192.168.20.10:39092";
  await replacement.request({
    operation: "configure",
    enabled: true,
    address: replacementAddress,
    name: "Replacement fixture host",
  });
  const endpoint = peerWire.endpoints.get(replacementAddress);
  if (!endpoint) throw new Error("Missing replacement loopback listener");
  const received: unknown[] = [];
  peerWire.beforeRequest = ({ op }) => {
    received.push(op);
  };
  peerWire.afterExchange = (request, outcome) => {
    if (request.op === "pair-begin" && "result" in outcome)
      peerWire.endpoints.set(f.address, endpoint);
  };

  await expect(startControllerPairing(f, viewer)).rejects.toHaveProperty(
    "message",
    "REMOTE_IDENTITY_CHANGED",
  );
  expect(received).toEqual(["pair-begin"]);
  expect(await status(viewer)).not.toHaveProperty("outgoing_pairing");
  expect(await status(f.host)).toMatchObject({ pending: [], authorized: [] });
  expect(await status(replacement)).toMatchObject({ pending: [], authorized: [] });
});

it("reconnects with an existing saved grant through TLS v1 without pairing again", async () => {
  const grant = { existingGrantId: "saved-v1-pairing-grant" };
  const f = await peerFixture({ pair: grant });
  const operations: unknown[] = [];
  peerWire.beforeRequest = ({ op }) => {
    operations.push(op);
  };
  const viewer = await f.pairedController();

  await expect(f.exchange({ op: "hello" })).resolves.toMatchObject({ id: f.hostId, version: 1 });
  await expect(viewer.request({ operation: "catalog", id: f.hostId })).resolves.toMatchObject({
    sessions: [{ id: f.sessionId }],
  });
  await expect(f.history()).resolves.toMatchObject({ events: [{ content: message }] });
  await f.restartHost();
  await expect(f.history()).resolves.toMatchObject({ events: [{ content: message }] });
  expect(operations).not.toContain("pair-begin");
  expect(operations).not.toContain("pair-finish");
  expect(f.readHostConfig().authorized).toMatchObject({
    [f.viewer.id]: { grant_id: grant.existingGrantId },
  });
  await f.host.request({ operation: "revoke", id: f.viewer.id });
  await expect(f.history()).rejects.toHaveProperty("message", "REMOTE_REVOKED");
});

it("expires a pending TLS pairing at its code's deadline and refuses a late approval", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = await peerFixture({ pair: false });
  const value = await f.generateCode();
  const { pairing_expires_at: deadline } = await status(f.host);
  vi.setSystemTime(deadline! * 1000 - 1000);
  const request = await f.requestPairing(value);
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
    await expect(f.requestPairing(mismatch)).rejects.toHaveProperty(
      "message",
      attempt < 5 ? "REMOTE_PAIRING_WRONG_CODE" : pairingAttemptsExhausted,
    );
    expect((await status(f.host)).pairing_code).toBe(attempt < 5 ? value : null);
  }
  await expect(f.requestPairing(value)).rejects.toHaveProperty("message", pairingAttemptsExhausted);
  expect(await status(f.host)).toMatchObject({
    pairing_reason: pairingAttemptsExhausted,
    pending: [],
    authorized: [],
  });
  await f.generateCode();
  expect(await status(f.host)).not.toHaveProperty("pairing_reason");
});

it("counts each pairing start against the budget even when no finish is sent", async () => {
  const f = await peerFixture({ pair: false });
  const code = await f.generateCode();
  let active = await f.beginPairing();
  for (let attempt = 1; attempt < 5; attempt++) {
    active = await f.beginPairing();
    expect(active.challenge).toMatch(/^[a-f0-9]{64}$/);
  }
  await expect(f.beginPairing()).rejects.toHaveProperty("message", pairingAttemptsExhausted);
  expect(await status(f.host)).toMatchObject({ pairing_code: code, pending: [], authorized: [] });
  expect(await status(f.host)).not.toHaveProperty("pairing_reason");
  const approvedChallenge = await f.finishPairing(active, code);
  expect((await status(f.host)).pending).toEqual([
    expect.objectContaining({ id: approvedChallenge.id, phase: "compare-digits" }),
  ]);
});

it("refuses an unmatching reveal with a fixed error and keeps approval empty", async () => {
  const f = await peerFixture({ pair: false });
  const code = await f.generateCode();
  const attempt = await f.beginPairing();
  const changed = Buffer.from(attempt.nonce, "hex");
  changed[0] = changed[0]! ^ 1;
  await expect(
    f.finishPairing({ ...attempt, nonce: changed.toString("hex") }, code),
  ).rejects.toHaveProperty("message", "REMOTE_PAIRING_MISMATCH");
  expect(await status(f.host)).toMatchObject({ pending: [], authorized: [] });
  await expect(f.requestPairing(code)).resolves.toHaveProperty("id", expect.any(String));
});

it("keeps a TLS pairing challenge bound to its original authenticated client", async () => {
  const f = await peerFixture({ pair: false });
  const code = await f.generateCode();
  const otherIdentity = f.newIdentity();
  expect(otherIdentity.id).not.toBe(f.viewer.id);
  const original = await f.beginPairing();

  await expect(f.finishPairing(original, code, otherIdentity)).rejects.toHaveProperty(
    "message",
    pairingInvalid,
  );
  expect(await status(f.host)).toMatchObject({ pairing_code: code, pending: [], authorized: [] });

  const { id } = await f.finishPairing(original, code);
  expect((await status(f.host)).pending).toEqual([
    expect.objectContaining({
      id,
      device_id: f.viewer.id,
      phase: "compare-digits",
      verification: peerPairingVerification(
        f.viewer.id,
        f.hostId,
        original.nonce,
        original.challenge,
      ),
    }),
  ]);
  expect((await status(f.host)).authorized).toEqual([]);
});

it("only completes the latest challenge once for the same TLS peer", async () => {
  const f = await peerFixture({ pair: false });
  const code = await f.generateCode();
  const obsolete = await f.beginPairing();
  const current = await f.beginPairing();
  await expect(f.finishPairing(obsolete, code)).rejects.toHaveProperty("message", pairingInvalid);
  expect((await status(f.host)).pending).toEqual([]);

  const { id } = await f.finishPairing(current, code);
  await expect(f.finishPairing(current, code)).rejects.toHaveProperty("message", pairingInvalid);
  expect((await status(f.host)).pending).toEqual([
    expect.objectContaining({ id, status: "pending" }),
  ]);
  await f.host.request({ operation: "approve", id });
  await expect(f.finishPairing(current, code)).rejects.toHaveProperty("message", pairingInvalid);
  expect((await status(f.host)).authorized).toEqual([
    expect.objectContaining({ id: f.viewer.id, grant_id: id }),
  ]);
});

it("reports a challenge expiring at the pairing code deadline with a fixed timeout", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = await peerFixture({ pair: false });
  const code = await f.generateCode();
  const { pairing_expires_at: deadline } = await status(f.host);
  vi.setSystemTime(deadline! * 1000 - 1000);
  const attempt = await f.beginPairing();
  vi.setSystemTime(deadline! * 1000);

  await expect(f.finishPairing(attempt, code)).rejects.toHaveProperty(
    "message",
    "REMOTE_PAIRING_TIMED_OUT",
  );
  expect(await status(f.host)).toMatchObject({
    pairing_code: null,
    pairing_reason: "REMOTE_PAIRING_TIMED_OUT",
    pending: [],
    authorized: [],
  });
});

it("replaces a pending request when a new code is generated and accepts one new pairing", async () => {
  const f = await peerFixture({ pair: false });
  const first = await f.requestPairing(await f.generateCode());
  const newCode = await f.generateCode();
  expect((await status(f.host)).pending).toEqual([]);
  await expect(pairStatus(f, first.id)).rejects.toThrow(pairingInvalid);
  await expect(f.host.request({ operation: "approve", id: first.id })).rejects.toThrow(
    "pairing expired",
  );

  const second = await f.requestPairing(newCode);
  expect(second.id).not.toBe(first.id);
  await expect(pairStatus(f, second.id)).resolves.toEqual({ status: "pending" });
  expect((await status(f.host)).pending).toEqual([expect.objectContaining({ id: second.id })]);
});

it("consumes each code once when two fixture viewers request pairing", async () => {
  const f = await peerFixture({ pair: false });
  const value = await f.generateCode();
  const responses = await Promise.allSettled([
    f.requestPairing(value),
    f.requestPairing(value, f.newIdentity()),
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
  const request = await f.requestPairing(await f.generateCode());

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
  const request = await f.requestPairing(await f.generateCode());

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
    const request = await f.requestPairing(await f.generateCode());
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
  expect((await status(viewer)).connections[0]?.error).toBe("REMOTE_PAIRING_TIMED_OUT");
  expect(polls).toBe(1);
});

it("keeps the fixed invalid code when the host replaces an unexpired request", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const f = await peerFixture({ pair: false });
  const viewer = f.makeController();
  const firstReply = observePairStatusReply();
  const { id: hostId } = await startControllerPairing(f, viewer);
  await firstReply();
  await f.generateCode();

  const replacedReply = observePairStatusReply();
  await vi.advanceTimersByTimeAsync(1500);
  await replacedReply();
  await expectConnection(viewer, hostId, "expired");
  expect((await status(viewer)).connections[0]?.error).toBe(pairingInvalid);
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
