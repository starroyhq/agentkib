// @vitest-environment node
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, get, type ServerResponse } from "node:http";
import { gunzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cancelReadDelivery,
  consumeReadDeliveries,
  consumeReadDelivery,
  inspectReadDeliveryInstance,
  type ReadDeliveryTicket,
  openReadDeliveryAuthority,
} from "../../../packages/backend/src/sessions/read-delivery-coordination";

import * as runtimeLeases from "../../../packages/backend/src/managed-session-lock";

import { prepareConversationJson } from "../electron/main/web/conversation-transport";
import { HttpError } from "../electron/main/web/http-error";
import {
  bindStagedReadProjection,
  SessionReadDelivery,
  sendStagedHttpRead,
} from "../electron/main/web/read-delivery";
import { registeredReadDeliverySource } from "../electron/main/web/read-delivery-fixture";
import {
  READ_DELIVERY_CANCEL,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  readDeliveryTarget,
} from "@agentkib/backend/read-delivery-ipc";

const teardown: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const dispose of teardown.splice(0).reverse()) await dispose();
});

function directory(): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "read-delivery-")));
  teardown.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture() {
  const dir = directory();
  const host = openReadDeliveryAuthority(dir);
  teardown.push(() => host.close());
  return { dir, host };
}

describe("read delivery coordination", () => {
  it.each([
    ["registered", "committed"],
    ["registered", "rolled-back"],
    ["unregistered", "committed"],
    ["unregistered", "rolled-back"],
  ] as const)(
    "retires an old %s candidate after an unknown commit and later %s",
    (phase, outcome) => {
      const { dir, host } = fixture();
      const current = host.observe();
      const receive = vi.fn();
      const database = new DatabaseSync(":memory:");
      teardown.push(() => database.close());
      database.exec("CREATE TABLE item (body TEXT); INSERT INTO item VALUES ('A')");
      const read = () => database.prepare("SELECT body FROM item").get()!.body as string;
      const originalInstance = host.instance;
      const old = phase === "registered" ? host.register("A", current) : undefined;

      expect(
        host.write(() => {
          if (old) {
            const table = JSON.parse(
              readFileSync(path.join(dir, "read-delivery", "slots-v1"), "utf8"),
            );
            expect(table.slots[old.slot]).toMatchObject({ state: "pending", serial: old.serial });
          }
          database.exec("BEGIN; UPDATE item SET body = 'B'; COMMIT");
          return { outcome: "unknown", value: read() };
        }),
      ).toBe("B");
      if (old)
        expect(() => consumeReadDelivery(dir, originalInstance, old, "A", receive)).toThrow();

      expect(
        host.write(() => {
          database.exec("BEGIN; UPDATE item SET body = 'B'");
          database.exec(outcome === "committed" ? "COMMIT" : "ROLLBACK");
          return { outcome, value: read() };
        }),
      ).toBe("B");
      expect(current()).toBe(false);
      expect(() => host.register("A", current)).toThrow();

      host.recover();
      expect(host.instance).not.toBe(originalInstance);
      expect(() => host.register("A", current)).toThrow();
      if (old)
        expect(() => consumeReadDelivery(dir, originalInstance, old, "A", receive)).toThrow();
      expect(receive).not.toHaveBeenCalled();

      const value = read();
      const fresh = host.register(value, host.observe());
      consumeReadDelivery(dir, host.instance, fresh, value, () => receive(value));
      expect(receive).toHaveBeenCalledExactlyOnceWith("B");
    },
  );
});

it("spends a compound response once and leaves a healthy ticket untouched if another expires", () => {
  const { dir, host } = fixture();
  const receive = vi.fn();
  const first = { binding: "capabilities", ticket: host.register("capabilities", host.observe()) };
  let latest = true;
  const second = { binding: "owner wait", ticket: host.register("owner wait", () => latest) };
  host.write(() => {
    latest = false;
    return { outcome: "committed", value: undefined };
  });
  expect(() => consumeReadDeliveries(dir, host.instance, [first, second], receive)).toThrow();
  expect(() => consumeReadDeliveries(dir, host.instance, [first, first], receive)).toThrow();
  expect(receive).not.toHaveBeenCalled();

  const updated = {
    binding: "new owner wait",
    ticket: host.register("new owner wait", host.observe()),
  };
  consumeReadDeliveries(dir, host.instance, [first, updated], receive);
  expect(receive).toHaveBeenCalledOnce();
  expect(() =>
    consumeReadDelivery(dir, host.instance, first.ticket, first.binding, receive),
  ).toThrow();
  expect(() =>
    consumeReadDelivery(dir, host.instance, updated.ticket, updated.binding, receive),
  ).toThrow();
});

it("refuses a mismatched second binding without spending either compound response", () => {
  const { dir, host } = fixture();
  const receive = vi.fn();
  const responses = ["first-response", "second-response"].map((response) =>
    ["capabilities", "owner-wait"].map((role) => {
      const binding = `${response}/${role}`;
      return { binding, ticket: host.register(binding, host.observe()) };
    }),
  );
  const [[first, second], [otherFirst, otherSecond]] = responses;
  const mismatched = [first, { ...second, ticket: otherSecond.ticket }];

  expect(() => consumeReadDeliveries(dir, host.instance, mismatched, receive)).toThrow();
  expect(receive).not.toHaveBeenCalled();
  for (const response of [
    [first, second],
    [otherFirst, otherSecond],
  ]) {
    consumeReadDeliveries(dir, host.instance, response, () => receive(response[0].binding));
    expect(() => consumeReadDeliveries(dir, host.instance, response, receive)).toThrow();
  }
  expect(receive.mock.calls).toEqual([[first.binding], [otherFirst.binding]]);
});

it.each([
  "current",
  "invalidated",
  "contended then released",
  "still contended",
  "header array replaced",
] as const)(
  "writes final gzip headers and bytes only while the compressed read is %s",
  async (scenario) => {
    const { dir, host } = fixture();
    const payload = {
      sessionId: "fixture",
      data: [{ id: "queued", text: "Synthetic queue item ".repeat(1024), hasAttachments: false }],
    };
    const observed = {
      sessionId: payload.sessionId,
      data: payload.data.map(({ id, text }) => ({ id, input: [{ type: "text", text }] })),
    };
    const source = await registeredReadDeliverySource(dir, dir, {
      sessionId: "fixture",
      workspaceId: "fixture-workspace",
    });
    const originalHeader = ["immutable"];
    let httpResponse: ServerResponse;
    let valid = true;
    let privateReads = 0;
    let tickets = 0;
    let release: (() => void) | undefined;
    const lease = vi.spyOn(runtimeLeases, "acquirePortableFileLease");
    teardown.push(() => {
      release?.();
      lease.mockRestore();
    });
    const guard = path.join(dir, "read-delivery", "guard.lock");
    const delivery = new SessionReadDelivery(
      {
        dataDir: dir,
        connect: () => ({
          current: () => true,
          async request<T>(method: string, params: unknown): Promise<T> {
            if (method === READ_DELIVERY_READ) {
              privateReads++;
              return {
                result: observed,
                target: readDeliveryTarget(params),
                candidate: {
                  id: "fixture",
                  instance: host.instance,
                  target: readDeliveryTarget(params),
                  source,
                },
              } as T;
            }
            if (method === READ_DELIVERY_PREPARE) {
              tickets++;
              if (scenario === "header array replaced") {
                originalHeader[0] = "modified";
                httpResponse.setHeader("X-Fixture-Header", ["immutable"]);
              }
              const ticket = host.register((params as { binding: string }).binding, () => valid);
              if (scenario === "invalidated")
                host.write(() => {
                  valid = false;
                  return { outcome: "committed", value: undefined };
                });
              if (scenario === "contended then released" || scenario === "still contended") {
                release = runtimeLeases.acquirePortableFileLease(guard);
                if (scenario === "contended then released")
                  setImmediate(() => {
                    release?.();
                    release = undefined;
                  });
              }
              return ticket as T;
            }
            if (method === READ_DELIVERY_CANCEL) return undefined as T;
            throw new Error(`Unexpected private method ${method}`);
          },
        }),
      },
      { sessionId: "fixture", role: "queue", workspaceId: "fixture-workspace" },
    );
    const server = createServer((_request, response) => {
      httpResponse = response;
      response.setHeader("X-Fixture-Header", originalHeader);
      void (async () => {
        try {
          await delivery.read(
            { host: { request: { operation: "queue-list", sessionId: "fixture" } } },
            async () => undefined,
            true,
          );
          delivery.stage(response, () => {});
          const prepared = prepareConversationJson(response, payload, true);
          bindStagedReadProjection(response, 200, prepared);
          await sendStagedHttpRead(response);
        } catch (error) {
          response.writeHead(error instanceof HttpError ? error.status : 500, {
            "Content-Type": "application/json",
          });
          response.end(
            JSON.stringify({ error: error instanceof HttpError ? error.code : "failed" }),
          );
        }
      })();
    });
    teardown.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a listening port");
    const received = await new Promise<{
      status: number | undefined;
      headers: import("node:http").IncomingHttpHeaders;
      body: Buffer;
    }>((resolve, reject) => {
      get(
        { host: "127.0.0.1", port: address.port, headers: { "Accept-Encoding": "gzip" } },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("error", reject);
          response.on("end", () =>
            resolve({
              status: response.statusCode,
              headers: response.headers,
              body: Buffer.concat(chunks),
            }),
          );
        },
      ).on("error", reject);
    });
    expect(privateReads).toBe(1);
    expect(tickets).toBe(1);
    if (scenario === "contended then released" || scenario === "still contended")
      expect(
        lease.mock.calls.some(
          ([file], index) => file === guard && lease.mock.results[index]?.type === "throw",
        ),
      ).toBe(true);
    if (
      scenario === "current" ||
      scenario === "contended then released" ||
      scenario === "header array replaced"
    ) {
      expect(received.headers["x-fixture-header"]).toBe("immutable");
      expect(received.status).toBe(200);
      expect(received.headers["content-encoding"]).toBe("gzip");
      expect(received.headers["content-length"]).toBe(String(received.body.length));
      expect(received.headers.vary).toBe("Accept-Encoding");
      expect(JSON.parse(gunzipSync(received.body).toString())).toEqual(payload);
    } else {
      expect(received.status).toBe(409);
      expect(received.headers["content-encoding"]).toBeUndefined();
      expect(JSON.parse(received.body.toString())).toEqual({
        error: REMOTE_ERROR_CODES.sessionUnavailable,
      });
    }
  },
);

describe("delivery order and ownership", () => {
  it("keeps valid candidates through a confirmed rollback and an unrelated commit", () => {
    const { dir, host } = fixture();
    let body = "old";
    const first = host.register(body, () => body === "old");
    host.write(() => ({ value: undefined, outcome: "rolled-back" }));
    host.write(() => ({ value: undefined, outcome: "committed" }));
    expect(consumeReadDelivery(dir, host.instance, first, body, () => body)).toBe("old");

    const changed = host.register(body, () => body === "old");
    host.write(() => {
      body = "new";
      return { value: undefined, outcome: "committed" };
    });
    expect(() => consumeReadDelivery(dir, host.instance, changed, "old", () => body)).toThrow();
    const fresh = host.register(body, () => true);
    expect(consumeReadDelivery(dir, host.instance, fresh, body, () => body)).toBe("new");
  });

  it("retires a lost source without retiring an unrelated candidate", () => {
    const { dir, host } = fixture();
    let changed = false;
    const first = host.register("first", () => {
      if (changed) throw new Error("source unavailable");
      return true;
    });
    const second = host.register("second", () => true);
    host.write(() => {
      changed = true;
      return { value: undefined, outcome: "committed" };
    });
    expect(() => consumeReadDelivery(dir, host.instance, first, "first", vi.fn())).toThrow();
    expect(consumeReadDelivery(dir, host.instance, second, "second", () => "second")).toBe(
      "second",
    );
  });

  it("preserves a committed outcome when publication becomes untrustworthy", () => {
    const { dir, host } = fixture();
    const first = host.register("body", host.observe());
    const captured = host.observe();
    const result = host.write(() => {
      writeFileSync(path.join(dir, "read-delivery", "slots-v1"), "interrupted");
      return { value: "committed", outcome: "committed" };
    });
    expect(result).toBe("committed");
    expect(captured()).toBe(false);
    expect(() => consumeReadDelivery(dir, host.instance, first, "body", vi.fn())).toThrow();
    host.recover();
    const fresh = host.register("body", host.observe());
    expect(consumeReadDelivery(dir, host.instance, fresh, "body", () => "fresh")).toBe("fresh");
  });

  it("keeps nested writes under the outer gate and cannot clear a nested unknown outcome", () => {
    const { dir, host } = fixture();
    const first = host.register("body", host.observe());
    const handoff = vi.fn();
    host.write(() => {
      expect(() => consumeReadDelivery(dir, host.instance, first, "body", handoff)).toThrow(
        "read-delivery-busy",
      );
      expect(host.write(() => ({ outcome: "committed", value: 13 }))).toBe(13);
      return { outcome: "committed", value: undefined };
    });
    consumeReadDelivery(dir, host.instance, first, "body", handoff);
    expect(handoff).toHaveBeenCalledOnce();

    const second = host.register("body", host.observe());
    host.write(() => {
      host.write(() => ({ outcome: "unknown", value: undefined }));
      return { outcome: "rolled-back", value: undefined };
    });
    expect(() => consumeReadDelivery(dir, host.instance, second, "body", handoff)).toThrow();
    expect(handoff).toHaveBeenCalledOnce();
  });

  it("validates the bound response and burns a ticket even if its handoff throws", () => {
    const { dir, host } = fixture();
    const release = vi.fn();
    const first = host.register("original", host.observe(), release);
    const wrong = vi.fn();
    expect(() => consumeReadDelivery(dir, host.instance, first, "changed", wrong)).toThrow(
      "read-delivery-stale",
    );
    expect(wrong).not.toHaveBeenCalled();
    expect(() =>
      consumeReadDelivery(dir, host.instance, first, "original", () => {
        throw new Error("connection closed");
      }),
    ).toThrow("connection closed");
    expect(() => consumeReadDelivery(dir, host.instance, first, "original", wrong)).toThrow(
      "read-delivery-stale",
    );
    const next = host.register("original", host.observe());
    expect(release).toHaveBeenCalledOnce();
    expect(next.slot).toBe(first.slot);
    expect(next.serial).not.toBe(first.serial);
    expect(() => consumeReadDelivery(dir, host.instance, first, "original", wrong)).toThrow();
    expect(consumeReadDelivery(dir, host.instance, next, "original", () => "original")).toBe(
      "original",
    );
  });

  it("leaves exactly 64 unspent slots, and reclaims a cancellation without claiming any earlier serial", () => {
    const { dir, host } = fixture();
    const tickets = Array.from({ length: 64 }, () => host.register("body", host.observe()));
    const release = vi.fn();
    expect(() => host.register("body", host.observe(), release)).toThrow("read-delivery-capacity");
    expect(release).toHaveBeenCalledOnce();
    expect(readFileSync(path.join(dir, "read-delivery", "slots-v1")).byteLength).toBeLessThan(
      16_384,
    );
    cancelReadDelivery(dir, host.instance, tickets[0]!, "body");
    const fresh = host.register("body", host.observe());
    expect(fresh.slot).toBe(tickets[0]!.slot);
    expect(fresh.serial).toBeGreaterThan(tickets.at(-1)!.serial);
    expect(() => cancelReadDelivery(dir, host.instance, tickets[0]!, "body")).toThrow();
    expect(consumeReadDelivery(dir, host.instance, fresh, "body", () => "fresh")).toBe("fresh");
  });

  it("expires by the shared monotonic limit independently of wall clock", () => {
    const { dir, host } = fixture();
    const observed = process.hrtime.bigint();
    const clock = vi.spyOn(process.hrtime, "bigint").mockReturnValue(observed);
    const wallClock = vi.spyOn(Date, "now").mockReturnValue(1);
    try {
      const release = vi.fn();
      const cancelled = host.register("body", host.observe(), release);
      wallClock.mockReturnValue(Number.MAX_SAFE_INTEGER);
      cancelReadDelivery(dir, host.instance, cancelled, "body");
      const expiring = host.register("body", host.observe(), release);
      clock.mockReturnValue(observed + 10_000_000_000n);
      expect(() => consumeReadDelivery(dir, host.instance, expiring, "body", vi.fn())).toThrow(
        "read-delivery-stale",
      );
      const fresh = host.register("body", host.observe());
      expect(release).toHaveBeenCalledTimes(2);
      expect(fresh.slot).toBe(expiring.slot);
      expect(consumeReadDelivery(dir, host.instance, fresh, "body", () => "body")).toBe("body");
    } finally {
      clock.mockRestore();
      wallClock.mockRestore();
    }
  });

  it("does not extend the original deadline when preparing a late delivery", () => {
    const { dir, host } = fixture();
    const began = process.hrtime.bigint();
    const expire = Number(began / 1_000_000n) + 10_000;
    const clock = vi.spyOn(process.hrtime, "bigint").mockReturnValue(began + 9_000_000_000n);
    try {
      const ticket = host.register("body", host.observe(), undefined, expire);
      clock.mockReturnValue(began + 10_000_000_000n);
      const receive = vi.fn();
      expect(() => consumeReadDelivery(dir, host.instance, ticket, "body", receive)).toThrow(
        "read-delivery-stale",
      );
      expect(receive).not.toHaveBeenCalled();
      const fresh = host.register("new", host.observe());
      expect(consumeReadDelivery(dir, host.instance, fresh, "new", () => "new")).toBe("new");
    } finally {
      clock.mockRestore();
    }
  });

  it("preserves a committed write and its invalidation if guard release reports an error", () => {
    const { dir, host } = fixture();
    let body = "body";
    const earlier = host.register(body, () => body === "body");
    const acquire = runtimeLeases.acquirePortableFileLease;
    let injected = false;
    const lease = vi
      .spyOn(runtimeLeases, "acquirePortableFileLease")
      .mockImplementation((file, shared) => {
        const release = acquire(file, shared);
        return () => {
          release();
          if (!injected && path.basename(file) === "guard.lock") {
            injected = true;
            throw new Error("synthetic unlock failure");
          }
        };
      });
    try {
      const write = vi.fn(() => {
        body = "new body";
        return { outcome: "committed" as const, value: body };
      });
      expect(host.write(write)).toBe("new body");
      expect(write).toHaveBeenCalledOnce();
      expect(injected).toBe(true);
      expect(() => consumeReadDelivery(dir, host.instance, earlier, "body", vi.fn())).toThrow();
      expect(host.observe()()).toBe(true);
    } finally {
      lease.mockRestore();
    }
  });

  it("retires an authority with a corrupt table and reopens only an empty replacement", () => {
    const { dir, host } = fixture();
    const first = host.register("body", host.observe());
    const captured = host.observe();
    const file = path.join(dir, "read-delivery", "slots-v1");
    writeFileSync(file, '{"version":3');
    expect(() => inspectReadDeliveryInstance(dir)).toThrow("read-delivery-unavailable");
    expect(() => openReadDeliveryAuthority(dir)).toThrow("read-delivery-busy");
    expect(() => host.register("body", captured)).toThrow("read-delivery-unavailable");
    host.recover();
    expect(captured()).toBe(false);
    expect(() => consumeReadDelivery(dir, first.instance, first, "body", vi.fn())).toThrow();
    expect(readdirSync(path.join(dir, "read-delivery"))).toHaveLength(3);
    const next = host.register("body", host.observe());
    expect(consumeReadDelivery(dir, host.instance, next, "body", () => "body")).toBe("body");
  });

  it("rejects an exact copy of the original slots after a physical table change", () => {
    const { dir, host } = fixture();
    const file = path.join(dir, "read-delivery", "slots-v1");
    const previous = path.join(dir, "slots-original");
    const old = host.register("body", host.observe());
    const captured = host.observe();
    renameSync(file, previous);
    writeFileSync(file, readFileSync(previous), { mode: 0o600 });
    const handoff = vi.fn();
    expect(() => consumeReadDelivery(dir, host.instance, old, "body", handoff)).toThrow();
    expect(captured()).toBe(false);
    expect(handoff).not.toHaveBeenCalled();
    const write = vi.fn(() => ({ outcome: "committed" as const, value: true }));
    expect(() => host.write(write)).toThrow("read-delivery-unavailable");
    expect(write).not.toHaveBeenCalled();
    host.recover();
    const fresh = host.register("body", host.observe());
    expect(consumeReadDelivery(dir, host.instance, fresh, "body", () => "body")).toBe("body");
  });

  it("binds a ticket to the original physical guard, even if its pathname returns", () => {
    const { dir, host } = fixture();
    const file = path.join(dir, "read-delivery", "guard.lock");
    const previous = path.join(dir, "guard-original");
    const old = host.register("body", host.observe());
    const captured = host.observe();
    renameSync(file, previous);
    writeFileSync(file, "", { mode: 0o600 });
    const handoff = vi.fn();
    expect(() => consumeReadDelivery(dir, host.instance, old, "body", handoff)).toThrow();
    expect(captured()).toBe(false);
    rmSync(file);
    renameSync(previous, file);
    expect(() => consumeReadDelivery(dir, host.instance, old, "body", handoff)).toThrow();
    expect(captured()).toBe(false);
    expect(handoff).not.toHaveBeenCalled();
  });
});

type ChildReply = {
  instance?: string;
  ticket?: ReadDeliveryTicket;
  value?: string;
  error?: string;
};

async function reply(child: ChildProcess, message?: Record<string, unknown>): Promise<ChildReply> {
  const signal = AbortSignal.timeout(5_000);
  const pending = Promise.race([
    once(child, "message", { signal }).then(([result]) => result as ChildReply),
    once(child, "exit", { signal }).then(() => {
      throw new Error("coordination peer exited");
    }),
  ]);
  if (message) child.send(message);
  return pending;
}

describe("real process coordination", () => {
  let bundleDirectory: string;
  let bundle: string;
  let koffi: string;
  beforeAll(async () => {
    bundleDirectory = mkdtempSync(path.join(os.tmpdir(), "read-delivery-peer-"));
    bundle = path.join(bundleDirectory, "peer.cjs");
    koffi = path.dirname(
      createRequire(new URL("../../../packages/backend/package.json", import.meta.url)).resolve(
        "koffi",
      ),
    );
    await build({
      configFile: false,
      logLevel: "silent",
      build: {
        target: "node22",
        outDir: bundleDirectory,
        lib: {
          entry: path.join(import.meta.dirname, "fixtures/read-delivery-peer.ts"),
          formats: ["cjs"],
          fileName: () => "peer.cjs",
        },
        rolldownOptions: { external: (id) => id.startsWith("node:") || id === "koffi" },
      },
    });
  });
  afterAll(() => {
    if (bundleDirectory) rmSync(bundleDirectory, { recursive: true, force: true });
  });

  function peer(dir: string) {
    const child = spawn(process.execPath, [bundle, dir], {
      stdio: ["pipe", "ignore", "inherit", "ipc"],
      env: { ...process.env, NODE_PATH: path.dirname(koffi) },
      windowsHide: true,
    });
    const finished = once(child, "close");
    void finished.catch(() => undefined);
    teardown.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await finished;
    });
    return child;
  }

  it("proves the exact instance lease, orders external handoff, and consumes only once", async () => {
    const { dir, host } = fixture();
    const reader = peer(dir);
    const competitor = peer(dir);
    expect(await reply(reader, { operation: "inspect" })).toEqual({ instance: host.instance });
    expect(await reply(competitor, { operation: "open" })).toEqual({ error: "busy" });

    const ticket = host.register("body", host.observe());
    expect(await reply(reader, { operation: "consume", ticket })).toEqual({ value: "body" });
    expect(await reply(competitor, { operation: "consume", ticket })).toEqual({ error: "stale" });
    expect(host.write(() => ({ outcome: "committed", value: "later" }))).toBe("later");
  });

  it("keeps an external delivery ahead of a competing business write", async () => {
    const { dir, host } = fixture();
    const reader = peer(dir);
    const competitor = peer(dir);
    const ticket = host.register("body", host.observe());
    expect(await reply(reader, { operation: "hold-delivery", ticket })).toEqual({
      value: "entered",
    });
    expect(await reply(competitor, { operation: "consume", ticket })).toEqual({ error: "busy" });
    const business = vi.fn(() => ({ outcome: "committed" as const, value: "written" }));
    expect(() => host.write(business)).toThrow("read-delivery-busy");
    expect(business).not.toHaveBeenCalled();

    const completed = reply(reader);
    reader.stdin!.end("continue");
    expect(await completed).toEqual({ value: "body" });
    expect(host.write(business)).toBe("written");
    expect(business).toHaveBeenCalledOnce();
    expect(await reply(competitor, { operation: "consume", ticket })).toEqual({ error: "stale" });
  });

  it("discards a crashed writer's frozen ticket even if its SQLite commit persisted", async () => {
    const dir = directory();
    const writer = peer(dir);
    const reader = peer(dir);
    const { instance } = await reply(writer, { operation: "open" });
    const { ticket } = await reply(writer, { operation: "register" });
    expect(ticket?.instance).toBe(instance);
    const closed = once(writer, "close");
    writer.send({ operation: "crash-after-commit" });
    expect((await closed)[0]).toBe(19);
    const database = new DatabaseSync(path.join(dir, "fixture.sqlite"));
    try {
      expect(database.prepare("SELECT body FROM item").get()!.body).toBe("changed");
    } finally {
      database.close();
    }
    expect(await reply(reader, { operation: "consume", ticket })).toEqual({ error: "unavailable" });

    const replacement = openReadDeliveryAuthority(dir);
    teardown.push(() => replacement.close());
    expect(replacement.instance).not.toBe(instance);
    expect(existsSync(path.join(dir, "read-delivery", `owner-${instance}.lease`))).toBe(false);
    expect(await reply(reader, { operation: "consume", ticket })).toEqual({ error: "stale" });
    const next = replacement.register("body", replacement.observe());
    expect(await reply(reader, { operation: "consume", ticket: next })).toEqual({ value: "body" });
  });
});
