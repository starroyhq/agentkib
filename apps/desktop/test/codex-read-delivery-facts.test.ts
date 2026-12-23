// @vitest-environment node
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  READ_DELIVERY_CANCEL,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
} from "@agentkib/backend/read-delivery-ipc";
import { openReadDeliveryService } from "@agentkib/backend/read-delivery-service";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import type { HostSessionRequest } from "../electron/main/web/service";
import {
  openManagedLedger,
  readManagedRecord,
  saveManagedRecord,
} from "../../../packages/backend/src/managed-ledger";
import { ReadDeliveryStorage } from "../../../packages/backend/src/sessions/read-delivery-storage";
import { fixture } from "./fixtures/codex-auto-continue";
import { startHost } from "./session-baseline/harness";

type Fixture = ReturnType<typeof fixture>;
type Stage = "read" | "prepare" | "handoff";

async function withDestination(
  f: Fixture,
  transport: "paired HTTP" | "paired WebSocket" | "desktop direct",
  change: (stage: Stage) => Promise<void> | void,
  exercise: (read: (path: string) => Promise<{ status: number; body: unknown }>) => Promise<void>,
) {
  const authority = openReadDeliveryService(f.root);
  const client = {};
  let prepared = false;
  const writeTable = ReadDeliveryStorage.prototype.writeTable;
  const observeHandoff = vi.spyOn(ReadDeliveryStorage.prototype, "writeTable");
  observeHandoff.mockImplementation(function (this: ReadDeliveryStorage, table) {
    const result = writeTable.call(this, table);
    if (prepared && table.slots.every((slot) => slot === null)) {
      prepared = false;
      const completion = change("handoff");
      expect(completion).toBeUndefined();
    }
    return result;
  });
  try {
    const host = await startHost({
      root: f.root,
      workspace: f.workspace,
      rpc: async (_method, input) => {
        const { request } = (input as HostSessionRequest).host;
        if (request.operation === "catalog") return { sessions: [f.summary] };
        throw new Error("Protected reads must use their private observation");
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
              throw new Error("Unexpected private operation");
            const reply = await authority.request(
              client,
              method,
              input,
              () => true,
              async () => {
                const { request } = (input as HostSessionRequest).host;
                return {
                  result:
                    request.operation === "capabilities"
                      ? await f.web.managedQuery(request)
                      : await f.web.managedQueueList(request),
                };
              },
            );
            if (reply.error)
              throw new RuntimeRequestError(
                reply.error as ConstructorParameters<typeof RuntimeRequestError>[0],
              );
            if (method === READ_DELIVERY_READ) await change("read");
            if (method === READ_DELIVERY_PREPARE) {
              await change("prepare");
              prepared = true;
            }
            return reply.result as T;
          },
        }),
      },
    });
    const socket = transport === "paired WebSocket" ? await host.socket() : undefined;
    try {
      await exercise(
        socket?.request ?? (transport === "desktop direct" ? host.desktop : host.http),
      );
    } finally {
      socket?.close();
      await host.dispose();
    }
  } finally {
    observeHandoff.mockRestore();
    authority.close();
  }
}

function changeUnrelatedRecord(f: Fixture) {
  const original = readManagedRecord(f.root, f.summary.id)!;
  saveManagedRecord(f.root, { ...original, id: "unrelated-session", native_id: null });
}

function queuePath(f: Fixture, family = "managed") {
  return "/" + family + "/queue?sessionId=" + f.summary.id;
}

const originalEntry = "Original paused item";
describe.each(["paired HTTP", "paired WebSocket", "desktop direct"] as const)(
  "protected Codex delivery facts via %s",
  (transport) => {
    it.each(["read", "prepare"] as const)(
      "rejects an old running capability after the resident round completes at %s",
      async (stage) => {
        const idle = Promise.withResolvers<void>();
        let changed = false;
        const f = fixture(false, undefined, {}, (_id, _type, _data, live) => {
          if (changed && live.status === "idle") idle.resolve();
        });
        f.setServerUserAgent("agentkib/0.167.0");
        expect(await f.send()).toMatchObject({ accepted: true });
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || changed) return;
            changed = true;
            f.servers.at(-1)!.complete();
            return idle.promise.then(() => {
              expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
                snapshot: { status: "idle" },
              });
            });
          },
          async (read) => {
            const path = "/managed/capabilities?sessionId=" + f.summary.id;
            expect(await read(path)).toEqual({
              status: 409,
              body: { error: "session-unavailable" },
            });
            expect(changed).toBe(true);
            expect(await read(path)).toMatchObject({
              status: 200,
              body: {
                status: "idle",
                features: {
                  stop: { available: false },
                  steer: { available: false },
                  send: { available: true },
                },
              },
            });
          },
        );
      },
    );

    it("retains capability after an unrelated ledger commit at prepare", async () => {
      const f = fixture();
      expect(await f.send()).toMatchObject({ accepted: true });
      let changed = false;
      await withDestination(
        f,
        transport,
        (when) => {
          if (when === "prepare" && !changed) {
            changed = true;
            changeUnrelatedRecord(f);
          }
        },
        async (read) => {
          expect(await read("/managed/capabilities?sessionId=" + f.summary.id)).toMatchObject({
            status: 200,
            body: { status: "running", features: { stop: { available: true } } },
          });
          expect(changed).toBe(true);
        },
      );
    });

    it("invalidates a goal grant when the persisted goal changes after prepare", async () => {
      const f = fixture();
      expect(await f.send()).toMatchObject({ accepted: true });
      const previous = readManagedRecord(f.root, f.summary.id)!;
      saveManagedRecord(f.root, { ...previous, goal: { status: "active" } });
      let changed = false;
      await withDestination(
        f,
        transport,
        (stage) => {
          if (stage !== "prepare" || changed) return;
          changed = true;
          saveManagedRecord(f.root, { ...previous, goal: { status: "paused" } });
        },
        async (read) => {
          const path = "/managed/capabilities?sessionId=" + f.summary.id;
          expect(await read(path)).toEqual({ status: 409, body: { error: "session-unavailable" } });
          expect(changed).toBe(true);
          expect(await read(path)).toMatchObject({
            status: 200,
            body: { features: { "goal-pause": { available: false } } },
          });
        },
      );
    });

    it.each(["prepare", "handoff"] as const)(
      "invalidates an opened index when its published file changes at %s",
      async (stage) => {
        const f = fixture();
        f.setServerUserAgent("agentkib/0.167.0");
        expect(await f.send()).toMatchObject({ accepted: true });
        const index = join(f.root, "agentkib.db");
        const displaced = join(f.root, "displaced-index");
        const replacement = join(f.root, "standalone-index");
        new DatabaseSync(replacement).close();
        let injected = false;
        let restored = false;
        const restore = () => {
          if (!injected || restored) return;
          rmSync(index);
          renameSync(displaced, index);
          restored = true;
        };
        try {
          await withDestination(
            f,
            transport,
            (when) => {
              if (when !== stage || injected) return;
              renameSync(index, displaced);
              renameSync(replacement, index);
              injected = true;
            },
            async (read) => {
              expect(await read(queuePath(f))).toEqual({
                status: 409,
                body: { error: "session-unavailable" },
              });
              expect(injected).toBe(true);
              restore();
              expect(await read(queuePath(f))).toMatchObject({ status: 200, body: { data: [] } });
            },
          );
        } finally {
          restore();
        }
      },
    );

    it.each([
      "read",
      "prepare",
      "handoff",
      "same ledger",
      "removed file at handoff",
      "removed directory at handoff",
    ] as const)("uses the actual queue ledger at %s", async (stage) => {
      const f = fixture();
      f.setServerUserAgent("agentkib/0.167.0");
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(await f.send({ operation: "queue-add", text: originalEntry })).toMatchObject({
        accepted: true,
      });
      expect(await f.send({ operation: "queue-pause" })).toMatchObject({ accepted: true });
      f.intercept((method) => {
        if (method === "thread/queue/list") return new Error("Fixture native list unavailable");
      });
      const directory = join(f.root, "codex-managed");
      const db = join(directory, "executions.sqlite");
      const displaced = join(f.root, "displaced-ledger");
      const alternate = join(f.root, "alternate");
      mkdirSync(alternate);
      openManagedLedger(alternate, true)?.close();
      const replacement = join(alternate, "codex-managed", "executions.sqlite");
      const source = stage === "removed directory at handoff" ? directory : db;
      const remove =
        stage === "removed directory at handoff" || stage === "removed file at handoff";
      const point = remove ? "handoff" : stage;
      let swapped = false;
      let injected = false;
      let committed = false;
      const restore = () => {
        if (!swapped) return;
        if (!remove) rmSync(db);
        renameSync(displaced, source);
        swapped = false;
      };
      try {
        await withDestination(
          f,
          transport,
          (when) => {
            if (stage === "same ledger") {
              if (when === "prepare" && !committed) {
                committed = true;
                changeUnrelatedRecord(f);
              }
              return;
            }
            if (when !== point || injected) return;
            injected = true;
            renameSync(source, displaced);
            swapped = true;
            if (!remove) renameSync(replacement, db);
            expect(readManagedRecord(f.root, f.summary.id, "no-wait")).toBeNull();
          },
          async (read) => {
            const result = await read(queuePath(f));
            if (stage === "same ledger") {
              expect(committed).toBe(true);
              expect(result).toMatchObject({
                status: 200,
                body: { paused: true, data: [{ text: originalEntry }] },
              });
              return;
            }
            expect(swapped).toBe(true);
            expect(result).toEqual({ status: 409, body: { error: "session-unavailable" } });
            restore();
            expect(await read(queuePath(f))).toMatchObject({
              status: 200,
              body: { paused: true, data: [{ text: originalEntry }] },
            });
          },
        );
      } finally {
        restore();
      }
    });

    it("keeps the execution directory refusal when a cold connection closes", async () => {
      const f = fixture();
      const cwd = join(f.workspace, "execution");
      const displaced = join(f.root, "displaced-directory");
      mkdirSync(cwd);
      f.setCwd(cwd);
      f.setServerUserAgent("agentkib/0.167.0");
      expect(await f.send()).toMatchObject({ accepted: true });
      const runner = f.servers.at(-1)!;
      runner.complete();
      await runner.close();
      await f.live();
      saveManagedRecord(f.root, { ...readManagedRecord(f.root, f.summary.id)!, released: false });
      let change = true;
      f.intercept((method, _params, reader) => {
        if (method !== "thread/queue/list") return;
        if (change) {
          change = false;
          reader.once("close", () => {
            renameSync(cwd, displaced);
            mkdirSync(cwd);
          });
        }
        return { data: [], nextCursor: null };
      });
      await withDestination(
        f,
        transport,
        () => {},
        async (read) => {
          expect(await read(queuePath(f))).toEqual({
            status: 409,
            body: { error: "session-unavailable", reason: "codex-session-directory-unverified" },
          });
          expect(change).toBe(false);
          rmSync(cwd, { recursive: true });
          renameSync(displaced, cwd);
          expect(await read(queuePath(f))).toMatchObject({ status: 200, body: { data: [] } });
        },
      );
    });
  },
);
