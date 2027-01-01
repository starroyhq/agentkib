// @vitest-environment node
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CodexDesktopApp } from "../../../packages/backend/src/agents/codex/codex-desktop-app";
import {
  CodexDesktopConnectionError,
  CodexFollowerConnection,
} from "../../../packages/backend/src/agents/codex/codex-follower-connection";
import { CodexFollowerStream } from "../../../packages/backend/src/agents/codex/codex-follower-stream";
import { readManagedRecord, saveManagedRecord } from "../../../packages/backend/src/managed-ledger";
import type { CodexSessionProvider } from "../../../packages/backend/src/agents/codex/session-provider";
import { acquirePortableFileLease } from "../../../packages/backend/src/managed-session-lock";
import {
  ReadDeliveryError,
  ReadDeliveryStorage,
} from "../../../packages/backend/src/sessions/read-delivery-storage";
import { cleanups, fixture, nativeId } from "./fixtures/codex-auto-continue";
import { withDestination } from "./fixtures/codex-read-delivery-destination";

type Frame = Record<string, unknown>;

function snapshot(revision: number, turn: string | null, conversationId = nativeId): Frame {
  return {
    type: "broadcast",
    sourceClientId: "fixture-owner",
    method: "thread-stream-state-changed",
    version: 11,
    params: {
      conversationId,
      hostId: "local",
      change: {
        type: "snapshot",
        revision,
        conversationState: {
          id: conversationId,
          hostId: "local",
          requests: [],
          threadRuntimeStatus: { type: turn ? "active" : "idle" },
          turns: turn ? [{ turnId: turn, status: "inProgress", items: [] }] : [],
        },
      },
    },
  };
}

/** Supplies native frames to the real request dispatcher, reducer and publisher. */
class FollowerSocket extends EventEmitter {
  destroyed = false;
  current: Frame;

  constructor(turn: string | null) {
    super();
    this.current = snapshot(1, turn);
  }

  get writable(): boolean {
    return !this.destroyed;
  }

  write(bytes: Buffer, done: () => void) {
    const value = JSON.parse(bytes.subarray(4).toString("utf8")) as Frame;
    done();
    if (value.type === "request") {
      this.push({
        type: "response",
        requestId: value.requestId,
        resultType: "success",
        handledByClientId: "fixture-owner",
        method: value.method,
        result: {},
      });
    } else if ((value.params as Frame).following === true) {
      this.push(this.current);
    }
  }

  push(value: Frame): void {
    const body = Buffer.from(JSON.stringify(value));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    this.emit("data", Buffer.concat([header, body]));
  }

  destroy(): void {
    if (!this.destroyed) {
      this.destroyed = true;
      this.emit("close");
    }
  }
}

function followedFixture(
  turn: string | null,
  options: { leased?: boolean; answering?: boolean; settingsStaged?: boolean } = {},
) {
  const f = fixture(true);
  f.follower.mockRestore();
  saveManagedRecord(f.root, {
    cwd: f.workspace,
    id: f.summary.id,
    workspace_id: f.summary.workspace_id,
    workspace: f.workspace,
    home: f.home,
    native_id: nativeId,
    title: f.summary.title,
    created_at: "2026-12-23T00:00:00.000Z",
    adopted: true,
    released: false,
    archived: false,
    ...(options.settingsStaged && { snapshot: { status: "idle", settingsStaged: true } }),
  });
  const locks = join(f.home, "thread-writer-locks");
  mkdirSync(locks);
  function lease(thread = nativeId) {
    const release = acquirePortableFileLease(join(locks, thread + ".lock"));
    cleanups.push(release);
    return release;
  }
  const releaseInitialLease = options.leased === false ? undefined : lease();
  let answering = options.answering ?? true;

  const sockets: FollowerSocket[] = [];
  vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(true);
  vi.spyOn(CodexFollowerConnection, "connectInstalled").mockImplementation(async (endpoint) => {
    if (!answering) throw new CodexDesktopConnectionError("codex-desktop-owner-missing");
    const socket = new FollowerSocket(turn);
    sockets.push(socket);
    return Reflect.construct(CodexFollowerConnection, [
      socket,
      "26.1121.1",
      endpoint,
    ]) as CodexFollowerConnection;
  });
  const published = new Map<number, (live: Frame) => void>();
  let lastRevision: unknown;
  const publish = CodexFollowerStream.prototype.publish;
  vi.spyOn(CodexFollowerStream.prototype, "publish").mockImplementation(function (
    this: CodexFollowerStream,
    ...args
  ) {
    publish.apply(this, args);
    const live = args[1];
    const revision = live.revision;
    lastRevision = revision;
    if (typeof revision === "number") published.get(revision)?.(live);
  });

  function socket(): FollowerSocket {
    expect(sockets).not.toHaveLength(0);
    return sockets.at(-1)!;
  }

  return {
    ...f,
    sockets,
    lease,
    releaseInitialLease,
    startAnswering: () => (answering = true),
    lastPublishedRevision: () => lastRevision,
    disconnect: () => socket().destroy(),
    async publish(revision: number, newTurn: string | null, withOtherThread = false) {
      const completion = Promise.withResolvers<Frame>();
      published.set(revision, completion.resolve);
      const connected = socket();
      if (withOtherThread) connected.push(snapshot(revision, null, "unrelated-thread"));
      connected.current = snapshot(revision, newTurn);
      connected.push(connected.current);
      try {
        const live = await completion.promise;
        expect(live).toMatchObject({ turnId: newTurn, status: newTurn ? "running" : "idle" });
      } finally {
        published.delete(revision);
      }
    },
  };
}

function capabilities(turn: string | null) {
  return {
    status: 200,
    body: {
      executionMode: "codex-follower",
      status: turn ? "running" : "idle",
      features: { send: { available: !turn }, stop: { available: !!turn } },
    },
  };
}

const retired = { status: 409, body: { error: "session-unavailable" } };
const stages = ["read", "prepare"] as const;
const routes = ["codex", "managed"] as const;

function coldCapabilities(busy: boolean) {
  return {
    status: 200,
    body: {
      executionMode: "codex-managed",
      ownershipReason: busy ? "codex-owner-busy" : null,
      features: { delete: { available: !busy }, settings: { available: !busy } },
    },
  };
}

function capabilityQuery(f: ReturnType<typeof followedFixture>) {
  return f.web.managedQuery({
    operation: "capabilities",
    sessionId: f.summary.id,
    experimentalEnabled: true,
  });
}

describe.each(["paired HTTP", "paired WebSocket", "desktop direct"] as const)(
  "protected follower capabilities via %s",
  (transport) => {
    it.each(stages.flatMap((stage) => routes.map((route) => ({ stage, route }))))(
      "retires missing follower evidence at $stage on $route when the owner starts answering",
      async ({ stage, route }) => {
        const f = followedFixture("joined-turn", { answering: false, settingsStaged: true });
        const path = "/" + route + "/capabilities?sessionId=" + f.summary.id;
        let pending = false;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || !pending) return;
            pending = false;
            f.startAnswering();
            return (async () => {
              const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_001);
              try {
                expect(await capabilityQuery(f)).toMatchObject(capabilities("joined-turn").body);
              } finally {
                now.mockRestore();
              }
            })();
          },
          async (read) => {
            expect(await read(path)).toMatchObject(coldCapabilities(true));
            expect(f.sockets).toHaveLength(0);
            pending = true;
            expect(await read(path)).toEqual(retired);
            expect(pending).toBe(false);
            expect(await read(path)).toMatchObject(capabilities("joined-turn"));
            expect(f.sockets).toHaveLength(1);
          },
        );
      },
    );

    it.each(
      (["read", "prepare", "handoff"] as const).flatMap((stage) =>
        (["acquire", "release"] as const).map((change) => ({ stage, change })),
      ),
    )(
      "retires writer evidence at $stage after an external lease $change",
      async ({ stage, change }) => {
        const busy = change === "release";
        const f = followedFixture(null, { leased: busy, answering: false });
        const path = "/managed/capabilities?sessionId=" + f.summary.id;
        let pending = false;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || !pending) return;
            pending = false;
            if (busy) f.releaseInitialLease!();
            else f.lease();
          },
          async (read) => {
            expect(await read(path)).toMatchObject(coldCapabilities(busy));
            pending = true;
            expect(await read(path)).toEqual(retired);
            expect(pending).toBe(false);
            expect(await read(path)).toMatchObject(coldCapabilities(!busy));
            expect(f.sockets).toHaveLength(0);
          },
        );
      },
    );

    it.each(stages)("keeps writer evidence at %s for an unrelated native lease", async (stage) => {
      const f = followedFixture(null, { leased: false, answering: false });
      const path = "/managed/capabilities?sessionId=" + f.summary.id;
      let pending = false;
      await withDestination(
        f,
        transport,
        (when) => {
          if (when !== stage || !pending) return;
          pending = false;
          f.lease("bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee");
        },
        async (read) => {
          expect(await read(path)).toMatchObject(coldCapabilities(false));
          pending = true;
          expect(await read(path)).toMatchObject(coldCapabilities(false));
          expect(pending).toBe(false);
        },
      );
    });

    it.each(stages)(
      "retires writer evidence across an observed lease round trip at %s",
      async (stage) => {
        const f = followedFixture(null, { leased: false, answering: false });
        vi.mocked(CodexFollowerConnection.supported).mockReturnValue(false);
        const path = "/managed/capabilities?sessionId=" + f.summary.id;
        let pending = false;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || !pending) return;
            pending = false;
            return (async () => {
              const release = f.lease();
              try {
                expect(await capabilityQuery(f)).toMatchObject(coldCapabilities(true).body);
              } finally {
                release();
              }
              expect(await capabilityQuery(f)).toMatchObject(coldCapabilities(false).body);
            })();
          },
          async (read) => {
            expect(await read(path)).toMatchObject(coldCapabilities(false));
            pending = true;
            expect(await read(path)).toEqual(retired);
            expect(pending).toBe(false);
            expect(await read(path)).toMatchObject(coldCapabilities(false));
          },
        );
      },
    );

    it.each(
      stages.flatMap((stage) =>
        (["control", "delete"] as const).map((entry) => ({ stage, entry })),
      ),
    )(
      "retires persisted startup capabilities at $stage during $entry admission",
      async ({ stage, entry }) => {
        const f = followedFixture(null, { leased: false, answering: false });
        const id = f.summary.id;
        const persisted = readManagedRecord(f.root, id);
        expect(persisted).toBeTruthy();
        saveManagedRecord(f.root, { ...persisted, id, snapshot: { status: "starting" } });
        const path = "/managed/capabilities?sessionId=" + id;
        let pending = false;
        let rejectedBeforeDispatch = false;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || !pending) return;
            pending = false;
            const request = {
              sessionId: id,
              runtimeBootId: "stale-fixture-boot",
              requestId: randomUUID(),
              deviceId: "desktop-local",
              expectedRevision: 0,
              experimentalEnabled: true,
            };
            return (async () => {
              if (entry === "delete") {
                const provider = f.web.codexSessionProvider() as CodexSessionProvider;
                await expect(
                  provider.managedDelete({ ...request, operation: "delete" }),
                ).rejects.toThrow("stale-or-disabled-control");
              } else {
                await expect(
                  f.web.managedControl({ ...request, operation: "send", text: "Keep unsent" }),
                ).rejects.toThrow("stale-or-disabled-control");
              }
              expect(readManagedRecord(f.root, id)).toMatchObject({
                snapshot: { status: "starting" },
              });
              expect(f.methods).not.toContain("turn/start");
              rejectedBeforeDispatch = true;
            })();
          },
          async (read) => {
            expect(await read(path)).toMatchObject(coldCapabilities(false));
            pending = true;
            expect(await read(path)).toEqual(retired);
            expect(pending).toBe(false);
            expect(rejectedBeforeDispatch).toBe(true);
            expect(await read(path)).toMatchObject(coldCapabilities(false));
          },
        );
      },
    );

    it.each(stages)("retires owner handoff attachments when the app stops at %s", async (stage) => {
      const f = followedFixture(null, { answering: false });
      const path = "/managed/capabilities?sessionId=" + f.summary.id;
      expect(await f.send({ deviceId: "desktop-local" })).toMatchObject({
        accepted: true,
        status: "waiting-for-owner",
      });
      // The failed attempt to discover a window starts the ordinary handoff cooldown.
      // Open both reads after the cooldown, so they differ only in the app observation.
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
      const running = vi.mocked(CodexDesktopApp.prototype.running).mockResolvedValue(true);
      const attachments = (available: boolean) => ({
        body: { features: { attachments: { available } } },
        status: 200,
      });
      let pending = false;
      await withDestination(
        f,
        transport,
        (when) => {
          if (when !== stage || !pending) return;
          pending = false;
          running.mockResolvedValue(false);
          return capabilityQuery(f).then((latest) => {
            expect(latest).toMatchObject(attachments(false).body);
          });
        },
        async (read) => {
          expect(await read(path)).toMatchObject(attachments(true));
          pending = true;
          expect(await read(path)).toEqual(retired);
          expect(pending).toBe(false);
          expect(await read(path)).toMatchObject(attachments(false));
          expect(f.sockets).toHaveLength(0);
        },
      );
    });

    it("retires owner handoff attachments when the cooldown ends at handoff", async () => {
      const f = followedFixture(null, { answering: false });
      const path = "/managed/capabilities?sessionId=" + f.summary.id;
      const now = Date.now();
      const time = vi.spyOn(Date, "now").mockReturnValue(now);
      expect(await f.send({ deviceId: "desktop-local" })).toMatchObject({
        accepted: true,
        status: "waiting-for-owner",
      });
      vi.mocked(CodexDesktopApp.prototype.running).mockResolvedValue(true);
      time.mockReturnValue(now + 59_000);
      const attachments = (available: boolean) => ({
        body: { features: { attachments: { available } } },
        status: 200,
      });
      let pending = false;
      await withDestination(
        f,
        transport,
        (when) => {
          if (when !== "handoff" || !pending) return;
          pending = false;
          time.mockReturnValue(now + 61_000);
        },
        async (read) => {
          expect(await read(path)).toMatchObject(attachments(false));
          pending = true;
          expect(await read(path)).toEqual(retired);
          expect(pending).toBe(false);
          expect(await read(path)).toMatchObject(attachments(true));
        },
      );
    });

    it.each(
      stages.flatMap((stage) =>
        routes.map((route) => ({ stage, route, initial: stage === "read" ? "turn-a" : null })),
      ),
    )(
      "retires capabilities when the followed state changes at $stage on $route",
      async ({ stage, route, initial }) => {
        const f = followedFixture(initial);
        const next = initial ? null : "turn-b";
        const path = "/" + route + "/capabilities?sessionId=" + f.summary.id;
        let pending = false;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || !pending) return;
            pending = false;
            return f.publish(2, next);
          },
          async (read) => {
            expect(await read(path)).toMatchObject(capabilities(initial));
            pending = true;
            expect(await read(path)).toEqual(retired);
            expect(pending).toBe(false);
            expect(await read(path)).toMatchObject(capabilities(next));
          },
        );
      },
    );

    it.each(stages)(
      "keeps capabilities for an unchanged or unrelated follower update at %s",
      async (stage) => {
        const f = followedFixture("turn-a");
        const path = "/managed/capabilities?sessionId=" + f.summary.id;
        let pending = false;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || !pending) return;
            pending = false;
            // Waiting for the same-value snapshot also proves the preceding foreign
            // frame was drained. Its idle state belongs to a different thread.
            return f.publish(2, "turn-a", true);
          },
          async (read) => {
            expect(await read(path)).toMatchObject(capabilities("turn-a"));
            pending = true;
            expect(await read(path)).toMatchObject(capabilities("turn-a"));
            expect(pending).toBe(false);
          },
        );
      },
    );

    it.each(["snapshot", "disconnect"] as const)(
      "waits for the guard before publishing follower %s",
      async (change) => {
        const f = followedFixture("turn-a");
        const path = "/managed/capabilities?sessionId=" + f.summary.id;
        const busy = Promise.withResolvers<void>();
        const locked = ReadDeliveryStorage.prototype.locked;
        const observeGuard = vi.spyOn(ReadDeliveryStorage.prototype, "locked");
        observeGuard.mockImplementation(function (this: ReadDeliveryStorage, run: () => unknown) {
          try {
            return locked.call(this, run);
          } catch (error) {
            if (error instanceof ReadDeliveryError && error.reason === "busy") busy.resolve();
            throw error;
          }
        });
        let pending = false;
        try {
          await withDestination(
            f,
            transport,
            (when) => {
              if (when !== "prepare" || !pending) return;
              pending = false;
              return (async () => {
                const release = acquirePortableFileLease(
                  join(f.root, "read-delivery", "guard.lock"),
                );
                let publication: Promise<void> | undefined;
                try {
                  if (change === "disconnect") f.disconnect();
                  else publication = f.publish(2, null);
                  await busy.promise;
                  expect(f.lastPublishedRevision()).toBe(1);
                  expect(f.sockets).toHaveLength(1);
                } finally {
                  release();
                }
                if (publication) await publication;
                else await f.live();
              })();
            },
            async (read) => {
              expect(await read(path)).toMatchObject(capabilities("turn-a"));
              pending = true;
              expect(await read(path)).toEqual(retired);
              expect(pending).toBe(false);
              expect(await read(path)).toMatchObject(
                capabilities(change === "disconnect" ? "turn-a" : null),
              );
            },
          );
        } finally {
          observeGuard.mockRestore();
        }
      },
    );

    it("lets the handoff holding the guard finish before publishing a disconnect", async () => {
      const f = followedFixture("turn-a");
      const path = "/managed/capabilities?sessionId=" + f.summary.id;
      let disconnecting = false;
      await withDestination(
        f,
        transport,
        (when) => {
          if (when !== "handoff" || !disconnecting) return;
          disconnecting = false;
          f.disconnect();
          expect(f.sockets).toHaveLength(1);
        },
        async (read) => {
          expect(await read(path)).toMatchObject(capabilities("turn-a"));
          disconnecting = true;
          expect(await read(path)).toMatchObject(capabilities("turn-a"));
          expect(disconnecting).toBe(false);
          expect(await read(path)).toMatchObject(capabilities("turn-a"));
          expect(f.sockets).toHaveLength(2);
        },
      );
    });

    it.each([
      { stage: "read", change: "round trip" },
      { stage: "prepare", change: "round trip" },
      { stage: "prepare", change: "turn" },
      { stage: "prepare", change: "disconnect" },
      { stage: "prepare", change: "reconnect" },
    ] as const)("retires $stage capabilities after follower $change", async ({ stage, change }) => {
      const f = followedFixture("turn-a");
      const path = "/managed/capabilities?sessionId=" + f.summary.id;
      let pending = false;
      await withDestination(
        f,
        transport,
        (when) => {
          if (when !== stage || !pending) return;
          pending = false;
          if (change === "disconnect" || change === "reconnect") f.disconnect();
          if (change === "disconnect") return;
          if (change === "reconnect") {
            return f.live().then((live) => {
              expect(live).toMatchObject({ executionMode: "codex-follower", status: "running" });
              expect(f.sockets).toHaveLength(2);
            });
          }
          if (change === "round trip") return f.publish(2, null).then(() => f.publish(3, "turn-a"));
          return f.publish(2, "turn-b");
        },
        async (read) => {
          expect(await read(path)).toMatchObject(capabilities("turn-a"));
          pending = true;
          expect(await read(path)).toEqual(retired);
          expect(pending).toBe(false);
          if (change === "disconnect") expect(f.sockets).toHaveLength(1);
          expect(await read(path)).toMatchObject(capabilities("turn-a"));
          if (change === "disconnect") expect(f.sockets).toHaveLength(2);
        },
      );
    });
  },
);
