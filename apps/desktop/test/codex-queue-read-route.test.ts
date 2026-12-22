// @vitest-environment node
import { mkdir, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { REMOTE_ERROR_CODES, REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import type { HostSessionRequest } from "../electron/main/web/service";
import { fixture } from "./fixtures/codex-auto-continue";
import { startHost } from "./session-baseline/harness";

describe.each(["desktop", "paired"] as const)(
  "Codex HOME-bound queue delivery on %s",
  (transport) => {
    it.each(["native reply", "native failure"] as const)(
      "discards the whole paused queue after a HOME switch during %s",
      async (outcome) => {
        const f = fixture();
        f.setServerUserAgent("agentkib/0.167.0");
        const sessionId = f.summary.id;
        const oldText = "Original paused queue item";
        expect(await f.send()).toMatchObject({ accepted: true });
        const queued = (await f.send({ operation: "queue-add", text: oldText })) as {
          queuedSubmission: { id: string };
        };
        expect(queued).toMatchObject({ accepted: true });
        expect(await f.send({ operation: "queue-pause" })).toMatchObject({ accepted: true });

        const picked = join(f.root, "selected-home");
        const alternate = join(f.root, "another-home");
        await mkdir(alternate);
        await symlink(f.home, picked, "junction");
        vi.spyOn(f.readers, "codexHome").mockReturnValue(picked);
        const host = await startHost({
          root: f.root,
          workspace: f.workspace,
          rpc: async (method, input) => {
            const { request } = (input as HostSessionRequest).host;
            if (method === "session.request" && request.operation === "catalog")
              return { sessions: [f.summary] };
            if (method !== "session.request" || request.operation !== "queue-list")
              throw new Error("unexpected session read");
            try {
              return await f.web.managedQueueList(request);
            } catch (error) {
              if (!(error instanceof Error)) throw error;
              throw new RuntimeRequestError({
                code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
                message: "Backend request failed",
                data: { detail: error.message },
              });
            }
          },
        });
        try {
          const path = "/managed/queue?sessionId=" + sessionId;
          const read = () => (transport === "desktop" ? host.desktop(path) : host.http(path));
          expect(await read()).toMatchObject({
            status: 200,
            body: { paused: true, data: [{ id: queued.queuedSubmission.id, text: oldText }] },
          });
          const inNative = Promise.withResolvers<void>();
          const finish = Promise.withResolvers<void>();
          f.intercept((method) => {
            if (method !== "thread/queue/list") return;
            inNative.resolve();
            return finish.promise.then(() => {
              if (outcome === "native failure") throw new Error("synthetic list failure");
              return {
                data: [{ id: "old-native", input: [{ type: "text", text: "Old native item" }] }],
                nextCursor: null,
              };
            });
          });
          const pending = read();
          try {
            await inNative.promise;
            await unlink(picked);
            await symlink(alternate, picked, "junction");
          } finally {
            finish.resolve();
          }
          expect(await pending).toEqual({
            status: 409,
            body: {
              error: REMOTE_ERROR_CODES.staleState,
              reason: REMOTE_ERROR_CODES.codexHomeChanged,
            },
          });
          f.intercept(() => undefined);
          await unlink(picked);
          await symlink(f.home, picked, "junction");
          expect(await read()).toMatchObject({
            status: 200,
            body: { paused: true, data: [{ id: queued.queuedSubmission.id, text: oldText }] },
          });
          expect(f.methods.filter((method) => method === "turn/start")).toHaveLength(1);
        } finally {
          await host.dispose();
        }
      },
    );
  },
);
