// @vitest-environment node
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CodexFollowerConnection } from "../../../packages/backend/src/agents/codex/codex-follower-connection";
import { CodexFollowerStream } from "../../../packages/backend/src/agents/codex/codex-follower-stream";
import { saveManagedRecord } from "../../../packages/backend/src/managed-ledger";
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

function followedFixture(turn: string | null) {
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
  });
  const locks = join(f.home, "thread-writer-locks");
  mkdirSync(locks);
  cleanups.push(acquirePortableFileLease(join(locks, nativeId + ".lock")));

  const sockets: FollowerSocket[] = [];
  vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(true);
  vi.spyOn(CodexFollowerConnection, "connectInstalled").mockImplementation(async (endpoint) => {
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

describe.each(["paired HTTP", "paired WebSocket", "desktop direct"] as const)(
  "protected follower capabilities via %s",
  (transport) => {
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
