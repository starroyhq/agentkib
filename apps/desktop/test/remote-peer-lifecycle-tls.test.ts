// @vitest-environment node

import { expect, it, vi } from "vitest";
import { holdReply, peerFixture, peerStatus, peerWire } from "./fixtures/remote-peer-tls";

const readState = {
  source: "agentkib" as const,
  status: "read" as const,
  freshness: "current" as const,
  version: "fixture-v2",
  firstUnread: null,
  latestResult: null,
};

function observeRequestSignal(operation: string) {
  const started = Promise.withResolvers<AbortSignal>();
  peerWire.requestStarted = (request, signal) => {
    if (request.op === operation) started.resolve(signal);
  };
  return started.promise;
}

function holdBind() {
  const started = Promise.withResolvers<string>();
  const binding = Promise.withResolvers<"listen" | "fail">();
  peerWire.beforeListen = async (address) => {
    started.resolve(address);
    if ((await binding.promise) === "fail") throw new Error("fixture bind failed");
  };
  return { started: started.promise, finish: binding.resolve };
}

it("persists a revocation before disconnecting an admitted directory request", async () => {
  const f = await peerFixture();
  const gate = holdReply("catalog");
  const order: string[] = [];
  let grantAtDisconnect: string | undefined;
  peerWire.requestStarted = (request, signal) => {
    if (request.op !== "catalog") return;
    signal.addEventListener(
      "abort",
      () => {
        grantAtDisconnect = f.readHostConfig().authorized[f.viewer.id]?.grant_id;
        order.push("disconnect");
      },
      { once: true },
    );
  };
  const response = f.catalog().catch((error: unknown) => {
    order.push("client-error");
    return error;
  });
  try {
    expect(await Promise.race([gate.settled, response])).toMatchObject({
      result: { sessions: [{ id: f.sessionId }] },
    });
    expect(f.readHostConfig().authorized[f.viewer.id]?.grant_id).toEqual(expect.any(String));
    await f.host.request({ operation: "revoke", id: f.viewer.id });
    expect(grantAtDisconnect).toBeUndefined();
    expect(await response).toMatchObject({ message: "REMOTE_OFFLINE" });
    expect(order).toEqual(["disconnect", "client-error"]);
  } finally {
    gate.send();
  }
  await expect(f.catalog()).rejects.toThrow("REMOTE_REVOKED");
});

it("keeps an old request disconnected when the same device is paired again", async () => {
  const f = await peerFixture();
  const original = (await peerStatus(f.host)).authorized[0];
  const gate = holdReply("events");
  const response = f.history().catch((error: unknown) => error);
  try {
    expect(await Promise.race([gate.settled, response])).toMatchObject({
      result: { events: expect.any(Array) },
    });
    await f.host.request({ operation: "revoke", id: f.viewer.id });
    await expect(f.history()).rejects.toThrow("REMOTE_REVOKED");
    const grantId = await f.approveViewer();
    expect(grantId).not.toBe(original.grant_id);
    expect((await peerStatus(f.host)).authorized).toMatchObject([
      { id: f.viewer.id, grant_id: grantId },
    ]);
    expect(await response).toMatchObject({ message: "REMOTE_OFFLINE" });
  } finally {
    gate.send();
  }
  await expect(f.history()).resolves.toMatchObject({ events: expect.any(Array) });
});

it("refuses a history reply from the replaced grant without disconnecting its socket first", async () => {
  const f = await peerFixture();
  const [original] = (await peerStatus(f.host)).authorized;
  const started = observeRequestSignal("events");
  const gate = holdReply("events");
  const reply = f.history().catch((error: unknown) => error);
  try {
    expect(await Promise.race([gate.settled, reply])).toMatchObject({
      result: { events: expect.any(Array) },
    });
    const signal = await started;
    const grantId = await f.approveViewer();
    expect(grantId).not.toBe(original.grant_id);
    expect((await peerStatus(f.host)).authorized).toMatchObject([
      { id: f.viewer.id, grant_id: grantId },
    ]);
    expect(signal.aborted).toBe(false);
  } finally {
    gate.send();
  }
  expect(await reply).toMatchObject({ message: "REMOTE_REVOKED" });
  await expect(f.history()).resolves.toMatchObject({ events: expect.any(Array) });
});

it.each(["catalog", "events", "read-state-update"])(
  "disconnects an admitted %s request when sharing stops",
  async (operation) => {
    const update = vi.fn(async () => readState);
    const f = await peerFixture({
      readStates: {
        get: async () => readState,
        update,
        project: (rows) => rows,
      },
    });
    const gate = holdReply(operation);
    const request =
      operation === "catalog"
        ? f.catalog()
        : operation === "events"
          ? f.history()
          : f.exchange({
              op: operation,
              session_id: f.sessionId,
              expectedVersion: "fixture-v1",
              seenResultId: null,
            });
    const response = request.catch((error: unknown) => error);
    try {
      expect(await Promise.race([gate.settled, response])).toHaveProperty("result");
      const stopped = await f.configureHost(false);
      expect(stopped.local.enabled).toBe(false);
      expect(stopped.authorized).toMatchObject([{ id: f.viewer.id }]);
      expect(await response).toMatchObject({ message: "REMOTE_OFFLINE" });
    } finally {
      gate.send();
    }
    expect(update).toHaveBeenCalledTimes(operation === "read-state-update" ? 1 : 0);
    await f.configureHost(true);
    await expect(f.catalog()).resolves.toMatchObject({ sessions: [{ id: f.sessionId }] });
  },
);

it("disconnects a heartbeat already waiting for its reply when the device is revoked", async () => {
  const f = await peerFixture();
  const started = observeRequestSignal("heartbeat");
  const reply = f.exchange({ op: "heartbeat" }).catch((error: unknown) => error);
  const signal = await Promise.race([started, reply]);
  expect(signal).toBeInstanceOf(AbortSignal);
  expect((signal as AbortSignal).aborted).toBe(false);
  await f.host.request({ operation: "revoke", id: f.viewer.id });
  expect((signal as AbortSignal).aborted).toBe(true);
  expect(await reply).toMatchObject({ message: "REMOTE_OFFLINE" });
  await expect(f.exchange({ op: "heartbeat" })).rejects.toThrow("REMOTE_REVOKED");
});

it("refuses a waiting heartbeat after replacing the grant on its connected socket", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = await peerFixture();
  const [original] = (await peerStatus(f.host)).authorized;
  const started = observeRequestSignal("heartbeat");
  const reply = f.exchange({ op: "heartbeat" }).catch((error: unknown) => error);
  const signal = await Promise.race([started, reply]);
  expect(signal).toBeInstanceOf(AbortSignal);
  const grantId = await f.approveViewer();
  expect(grantId).not.toBe(original.grant_id);
  expect(f.readHostConfig().authorized[f.viewer.id]).toMatchObject({ grant_id: grantId });
  expect((signal as AbortSignal).aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await reply).toMatchObject({ message: "REMOTE_REVOKED" });

  const nextStarted = observeRequestSignal("heartbeat");
  const next = f.exchange({ op: "heartbeat" });
  expect(await Promise.race([nextStarted, next])).toBeInstanceOf(AbortSignal);
  await vi.advanceTimersByTimeAsync(5000);
  await expect(next).resolves.toMatchObject({ capabilities: expect.arrayContaining(["events"]) });
});

it.each(["disconnect", "remove"])(
  "discards an in-flight directory response after the controller requests %s",
  async (operation) => {
    const f = await peerFixture();
    const controller = await f.pairedController();
    const gate = holdReply("catalog");
    const response = controller
      .request({ operation: "catalog", id: f.hostId })
      .catch((error: unknown) => error);
    try {
      expect(await Promise.race([gate.settled, response])).toMatchObject({
        result: { sessions: [{ id: f.sessionId }] },
      });
      await controller.request({ operation, id: f.hostId });
    } finally {
      gate.send();
    }
    expect(await response).toMatchObject({ message: "REMOTE_DISCONNECTED" });
    const { connections } = await peerStatus(controller);
    expect(connections).toMatchObject(
      operation === "remove" ? [] : [{ id: f.hostId, status: "disconnected" }],
    );
  },
);

it("refuses a different certificate at the address of an already paired host", async () => {
  const f = await peerFixture();
  const controller = await f.pairedController();
  await f.configureHost(false);
  const replacement = f.makeController();
  await replacement.request({
    operation: "configure",
    enabled: true,
    address: f.address,
    name: "Replacement fixture host",
  });
  const receive = vi.fn();
  peerWire.beforeRequest = receive;
  await expect(controller.request({ operation: "catalog", id: f.hostId })).rejects.toThrow(
    "REMOTE_IDENTITY_CHANGED",
  );
  expect(receive).not.toHaveBeenCalled();
  expect((await peerStatus(controller)).connections).toMatchObject([
    { id: f.hostId, status: "identity-changed", error: "identity-changed" },
  ]);
});

it.each(["disabled", "cleared"])(
  "discards a completed history page when the index is %s",
  async (change) => {
    const f = await peerFixture();
    const gate = holdReply("events");
    const response = f.history().catch((error: unknown) => error);
    try {
      expect(await Promise.race([gate.settled, response])).toHaveProperty("result");
      if (change === "disabled") f.disableIndex();
      else f.index.clear({ workspaceId: f.workspaceId });
    } finally {
      gate.send();
    }
    expect(await response).toMatchObject({ message: "REMOTE_INDEX_DISABLED" });
  },
);

it("drops a directory reply from a closed host and restores sharing on restart", async () => {
  const f = await peerFixture();
  const gate = holdReply("catalog");
  const response = f.catalog().catch((error: unknown) => error);
  try {
    expect(await Promise.race([gate.settled, response])).toHaveProperty("result");
    const restored = await f.restartHost();
    expect(restored.local).toMatchObject({ id: f.hostId, enabled: true, address: f.address });
    expect(restored.authorized).toMatchObject([{ id: f.viewer.id }]);
    expect(await response).toMatchObject({ message: "REMOTE_OFFLINE" });
  } finally {
    gate.send();
  }
  await expect(f.catalog()).resolves.toMatchObject({ sessions: [{ id: f.sessionId }] });
});

it.each(["no interface", "listen failed"])(
  "records that startup disables saved sharing when %s",
  async (failure) => {
    const f = await peerFixture();
    expect(f.readHostConfig().enabled).toBe(true);
    const beforeListen = vi.fn(() => {
      throw new Error("fixture bind failed");
    });
    if (failure === "no interface") peerWire.hasInterface = false;
    else peerWire.beforeListen = beforeListen;
    expect((await f.restartHost()).local.enabled).toBe(false);
    expect(f.readHostConfig().enabled).toBe(false);
    expect(beforeListen).toHaveBeenCalledTimes(failure === "listen failed" ? 1 : 0);
    peerWire.hasInterface = true;
    peerWire.beforeListen = undefined;
    expect((await f.restartHost()).local.enabled).toBe(false);
    await expect(f.catalog()).rejects.toThrow("REMOTE_OFFLINE");
  },
);

it("records the pending approval boundary while sharing is closing", async () => {
  const f = await peerFixture({ pair: false });
  const { id } = (await f.exchange({
    op: "pair",
    code: await f.generateCode(),
    name: "Fixture viewer",
  })) as { id: string };
  const closing = f.configureHost(false);
  const approving = f.host.request({ operation: "approve", id });
  await expect(approving).rejects.toThrow("pairing expired");
  const stopped = await closing;
  expect(stopped.local.enabled).toBe(false);
  expect(stopped.pending).toEqual([]);
  expect(stopped.authorized).toEqual([]);
});

it("keeps a prior device revocation when a stop-sharing request is also pending", async () => {
  const f = await peerFixture();
  const revocation = f.host.request({ operation: "revoke", id: f.viewer.id });
  const stopping = f.configureHost(false);
  await revocation;
  expect(await stopping).toMatchObject({ local: { enabled: false }, authorized: [] });
  expect(Object.keys(f.readHostConfig().authorized)).toEqual([]);
});

const nextAddress = "192.168.20.10:39092";

it.each(["memory", "disk"])(
  "preserves a committed revocation in %s on a successful listener switch",
  async (storage) => {
    const f = await peerFixture();
    await f.host.request({ operation: "revoke", id: f.viewer.id });
    const switched = await f.configureHost(true, nextAddress);
    expect(switched.local).toMatchObject({ enabled: true, address: nextAddress });
    if (storage === "memory") {
      expect((await peerStatus(f.host)).authorized).toEqual([]);
    } else {
      expect(f.readHostConfig()).toMatchObject({ enabled: true, address: nextAddress });
      expect(f.readHostConfig().authorized).toEqual({});
    }
  },
);

it("records the approved grant while a replacement listener is binding", async () => {
  const f = await peerFixture({ pair: false });
  const { id } = (await f.exchange({
    op: "pair",
    code: await f.generateCode(),
    name: "Fixture viewer",
  })) as { id: string };
  const gate = holdBind();
  const switching = f.configureHost(true, nextAddress).catch((error: unknown) => error);
  try {
    expect(await Promise.race([gate.started, switching])).toBe(nextAddress);
    const approved = await f.host.request({ operation: "approve", id });
    expect(approved).toMatchObject({
      local: { enabled: true, address: f.address },
      authorized: [{ id: f.viewer.id, grant_id: id }],
    });
    expect(f.readHostConfig()).toMatchObject({
      enabled: true,
      address: f.address,
      authorized: { [f.viewer.id]: { grant_id: id } },
    });
  } finally {
    gate.finish("listen");
    await switching;
  }
  // The current listener change commits the configuration captured before binding.
  expect(await switching).toMatchObject({
    local: { enabled: true, address: nextAddress },
    pending: [],
    authorized: [],
  });
  expect(f.readHostConfig()).toMatchObject({ enabled: true, address: nextAddress });
  expect(f.readHostConfig().authorized).toEqual({});
});

it("keeps a durable revocation when the replacement listener fails to bind", async () => {
  const f = await peerFixture();
  const gate = holdBind();
  const switching = f.configureHost(true, nextAddress).catch((error: unknown) => error);
  try {
    expect(await Promise.race([gate.started, switching])).toBe(nextAddress);
    await f.host.request({ operation: "revoke", id: f.viewer.id });
    expect((await peerStatus(f.host)).authorized).toEqual([]);
    expect(f.readHostConfig().authorized).toEqual({});
  } finally {
    gate.finish("fail");
    await switching;
  }
  expect(await switching).toMatchObject({ message: "fixture bind failed" });
  expect(await peerStatus(f.host)).toMatchObject({
    local: { enabled: true, address: f.address },
    authorized: [],
  });
  expect(f.readHostConfig()).toMatchObject({ enabled: true, address: f.address });
  expect(f.readHostConfig().authorized).toEqual({});
  await expect(f.catalog()).rejects.toThrow("REMOTE_REVOKED");
});
