// @vitest-environment node

import { readFileSync, renameSync } from "node:fs";
import { basename } from "node:path";
import { parseAst } from "vite";
import { expect, it, vi } from "vitest";
import { holdReply, peerFixture, peerStatus, peerWire } from "./fixtures/remote-peer-tls";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

function persistedConfigurations() {
  return vi
    .mocked(renameSync)
    .mock.calls.filter(
      ([, target]) => typeof target === "string" && basename(target) === "devices.json",
    ).length;
}

function observeListenerChecks() {
  const interval = vi.spyOn(globalThis, "setInterval");
  return async () => {
    const check = interval.mock.calls.findLast(([, delay]) => delay === 30_000)?.[0];
    if (!check) throw new Error("Missing periodic peer listener check");
    await check();
  };
}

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
  "preserves saved sharing and retries the listener when startup has %s",
  async (failure) => {
    const f = await peerFixture();
    const initialConfig = f.readHostConfig();
    const before = persistedConfigurations();
    const checkListener = observeListenerChecks();
    const beforeListen = vi.fn(() => {
      throw new Error("fixture bind failed");
    });
    if (failure === "no interface") peerWire.hasInterface = false;
    else peerWire.beforeListen = beforeListen;

    expect((await f.restartHost()).local).toMatchObject({
      enabled: true,
      address: f.address,
      listening: false,
    });
    expect(f.readHostConfig()).toEqual(initialConfig);
    expect(persistedConfigurations()).toBe(before);
    expect(beforeListen).toHaveBeenCalledTimes(failure === "listen failed" ? 1 : 0);
    await expect(f.catalog()).rejects.toThrow("REMOTE_OFFLINE");

    peerWire.hasInterface = true;
    peerWire.beforeListen = undefined;
    await checkListener();
    expect((await peerStatus(f.host)).local).toMatchObject({
      enabled: true,
      address: f.address,
      listening: true,
    });
    expect(f.readHostConfig()).toEqual(initialConfig);
    await expect(f.catalog()).resolves.toMatchObject({ sessions: [{ id: f.sessionId }] });
  },
);

it("releases and resumes the same listener when its interface disappears and returns", async () => {
  const f = await peerFixture();
  const checkListener = observeListenerChecks();
  expect((await f.restartHost()).local).toMatchObject({ listening: true });
  const initialConfig = f.readHostConfig();

  peerWire.hasInterface = false;
  await checkListener();
  expect((await peerStatus(f.host)).local).toMatchObject({
    enabled: true,
    address: f.address,
    listening: false,
  });
  expect(f.readHostConfig()).toEqual(initialConfig);
  await expect(f.catalog()).rejects.toThrow("REMOTE_OFFLINE");

  peerWire.hasInterface = true;
  await checkListener();
  expect((await peerStatus(f.host)).local).toMatchObject({
    enabled: true,
    address: f.address,
    listening: true,
  });
  expect(f.readHostConfig()).toEqual(initialConfig);
  await expect(f.catalog()).resolves.toMatchObject({ sessions: [{ id: f.sessionId }] });
});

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

it("commits two listener configuration requests in order while the first binding is pending", async () => {
  const f = await peerFixture();
  const finalAddress = "192.168.20.10:39093";
  const gate = holdBind();
  const beforeFirstBind = peerWire.beforeListen!;
  const secondStarted = Promise.withResolvers<string | null>();
  peerWire.beforeListen = (address) => {
    if (address === finalAddress) {
      secondStarted.resolve(f.readHostConfig().address);
      return;
    }
    return beforeFirstBind(address);
  };

  const first = f.configureHost(true, nextAddress).catch((error: unknown) => error);
  let second: Promise<unknown> | undefined;
  try {
    expect(await Promise.race([gate.started, first])).toBe(nextAddress);
    second = f.configureHost(true, finalAddress).catch((error: unknown) => error);
    gate.finish("listen");
    expect(await Promise.race([secondStarted.promise, second])).toBe(nextAddress);
    expect(await first).toMatchObject({
      local: { enabled: true, listening: true, address: nextAddress },
    });
    expect(await second).toMatchObject({
      local: { enabled: true, listening: true, address: finalAddress },
    });
  } finally {
    gate.finish("listen");
    await first;
    await second;
  }
  expect(f.readHostConfig()).toMatchObject({ enabled: true, address: finalAddress });
  await expect(f.exchange({ op: "catalog" }, f.viewer, finalAddress)).resolves.toMatchObject({
    sessions: [{ id: f.sessionId }],
  });
});

it("keeps a durable revocation when the replacement listener starts", async () => {
  const f = await peerFixture();
  const gate = holdBind();
  const switching = f.configureHost(true, nextAddress).catch((error: unknown) => error);
  try {
    expect(await Promise.race([gate.started, switching])).toBe(nextAddress);
    await f.host.request({ operation: "revoke", id: f.viewer.id });
    expect((await peerStatus(f.host)).authorized).toEqual([]);
    expect(f.readHostConfig().authorized).toEqual({});
  } finally {
    gate.finish("listen");
    await switching;
  }
  expect(await switching).toMatchObject({
    local: { enabled: true, address: nextAddress, listening: true },
    authorized: [],
  });
  expect((await peerStatus(f.host)).authorized).toEqual([]);
  expect(f.readHostConfig()).toMatchObject({
    enabled: true,
    address: nextAddress,
    authorized: {},
  });
});

it("keeps the approved grant when a replacement listener starts", async () => {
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
  expect(await switching).toMatchObject({
    local: { enabled: true, address: nextAddress, listening: true },
    authorized: [{ id: f.viewer.id, grant_id: id }],
  });
  expect(f.readHostConfig()).toMatchObject({
    enabled: true,
    address: nextAddress,
    authorized: { [f.viewer.id]: { grant_id: id } },
  });
  await expect(f.exchange({ op: "catalog" }, f.viewer, nextAddress)).resolves.toMatchObject({
    sessions: [{ id: f.sessionId }],
  });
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

it("combines last-seen writes on both computers and persists grant changes immediately", async () => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  const f = await peerFixture();
  const intervals = vi.spyOn(globalThis, "setInterval");
  const started = observeRequestSignal("heartbeat");
  const initialHeartbeat = Promise.withResolvers<unknown>();
  peerWire.afterExchange = (request, outcome) => {
    if (request.op === "heartbeat") initialHeartbeat.resolve(outcome);
  };
  const controller = await f.pairedController();
  await started;
  // Control the initial heartbeat explicitly and measure the requests below
  // without also scheduling the recurring heartbeat.
  const heartbeat = intervals.mock.calls.findIndex(([, delay]) => delay === 10_000);
  expect(heartbeat).toBeGreaterThanOrEqual(0);
  clearInterval(intervals.mock.results[heartbeat]?.value);
  const before = persistedConfigurations();
  const viewerLastSeen = f.readViewerConfig().connections[f.hostId]?.last_seen;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await initialHeartbeat.promise).toMatchObject({ result: expect.any(Object) });

  const catalog = () => controller.request({ operation: "catalog", id: f.hostId });
  await expect(catalog()).resolves.toMatchObject({ sessions: [{ id: f.sessionId }] });
  await vi.advanceTimersByTimeAsync(25_000);
  await expect(catalog()).resolves.toMatchObject({ sessions: [{ id: f.sessionId }] });
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(catalog()).resolves.toMatchObject({ sessions: [{ id: f.sessionId }] });
  const lastSeen = Math.floor(Date.now() / 1_000);
  expect((await peerStatus(f.host)).authorized).toMatchObject([
    { id: f.viewer.id, last_seen: lastSeen },
  ]);
  expect((await peerStatus(controller)).connections).toMatchObject([
    { id: f.hostId, last_seen: lastSeen },
  ]);
  expect(f.readHostConfig().authorized[f.viewer.id]).toMatchObject({ last_seen: null });
  expect(f.readViewerConfig().connections[f.hostId]?.last_seen).toBe(viewerLastSeen);
  expect(persistedConfigurations()).toBe(before);

  await vi.advanceTimersByTimeAsync(5_000);
  expect(persistedConfigurations()).toBe(before + 2);
  expect(f.readHostConfig().authorized[f.viewer.id]).toMatchObject({ last_seen: lastSeen });
  expect(f.readViewerConfig().connections[f.hostId]?.last_seen).toBe(lastSeen);

  await catalog();
  await f.host.request({ operation: "revoke", id: f.viewer.id });
  expect(persistedConfigurations()).toBe(before + 3);
  expect(f.readHostConfig().authorized).toEqual({});
  await controller.request({ operation: "disconnect", id: f.hostId });
  expect(persistedConfigurations()).toBe(before + 4);
  expect(f.readViewerConfig().connections[f.hostId]?.status).toBe("disconnected");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(persistedConfigurations()).toBe(before + 4);
  expect(f.readHostConfig().authorized).toEqual({});
});

type ConfigAstNode = {
  type: string;
  name?: string;
  operator?: string;
  key?: ConfigAstNode;
  argument?: ConfigAstNode;
  left?: ConfigAstNode;
  object?: ConfigAstNode;
  property?: ConfigAstNode;
};

function targetsConfig(node?: ConfigAstNode): boolean {
  return (
    node?.type === "MemberExpression" &&
    ((node.property?.type === "PrivateIdentifier" && node.property.name === "config") ||
      targetsConfig(node.object))
  );
}

it("assigns the peer configuration only in updateConfig", () => {
  const source = readFileSync(
    new URL("../../../packages/backend/src/remote-agent.ts", import.meta.url),
    "utf8",
  );
  const writes: string[] = [];
  function visit(value: unknown, method: string) {
    if (Array.isArray(value)) {
      for (const child of value) visit(child, method);
      return;
    }
    if (!value || typeof value !== "object" || !("type" in value)) return;
    const node = value as ConfigAstNode;
    if (node.type === "MethodDefinition") method = node.key?.name ?? method;
    if (
      (node.type === "AssignmentExpression" && targetsConfig(node.left)) ||
      ((node.type === "UpdateExpression" ||
        (node.type === "UnaryExpression" && node.operator === "delete")) &&
        targetsConfig(node.argument))
    ) {
      writes.push(method);
    }
    for (const child of Object.values(node)) visit(child, method);
  }
  visit(parseAst(source, { lang: "ts" }, "remote-agent.ts"), "<outside method>");
  expect(writes).toEqual(["updateConfig"]);
});
