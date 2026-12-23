// @vitest-environment node
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { READ_DELIVERY_PREPARE, READ_DELIVERY_READ } from "@agentkib/backend/read-delivery-ipc";
import {
  isReadDeliveryMethod,
  openReadDeliveryService,
} from "@agentkib/backend/read-delivery-service";
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { describe, expect, it, vi } from "vitest";
import { CodexAppServerError } from "../../../packages/backend/src/agents/codex/codex-app-server";
import { saveManagedRecord } from "../../../packages/backend/src/managed-ledger";
import { rpcFailure } from "../../../packages/backend/src/rpc";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import type { HostSessionRequest } from "../electron/main/web/service";
import { cleanups, fixture, nativeId } from "./fixtures/codex-auto-continue";
import { startHost } from "./session-baseline/harness";

type Transport = "desktop" | "http" | "ws";

async function publicRead(
  sample: ReturnType<typeof fixture>,
  transport: Transport,
  beforeReadReply: () => Promise<unknown> | undefined = () => undefined,
) {
  const authority = openReadDeliveryService(sample.root);
  cleanups.push(() => authority.close());
  const connection = {};
  const preparations: unknown[] = [];
  const host = await startHost({
    root: sample.root,
    workspace: sample.workspace,
    rpc: async (_method, envelope) => {
      const { request } = (envelope as HostSessionRequest).host;
      expect(request.operation).toBe("catalog");
      return { sessions: [sample.summary] };
    },
    readDelivery: {
      dataDir: sample.root,
      connect: () => ({
        current: () => true,
        async request<T>(method: string, params: unknown): Promise<T> {
          if (!isReadDeliveryMethod(method)) throw new Error("Unexpected fixture method");
          if (method === READ_DELIVERY_PREPARE) preparations.push(params);
          const reply = await authority.request(
            connection,
            method,
            params,
            () => true,
            async () => {
              const { request } = (params as HostSessionRequest).host;
              try {
                return {
                  result:
                    request.operation === "capabilities"
                      ? await sample.web.managedQuery(request)
                      : await sample.web.managedQueueList(request),
                };
              } catch (error) {
                return rpcFailure(null, error);
              }
            },
          );
          if (method === READ_DELIVERY_READ) await beforeReadReply();
          if (reply.error)
            throw new RuntimeRequestError(
              reply.error as ConstructorParameters<typeof RuntimeRequestError>[0],
            );
          return reply.result as T;
        },
      }),
    },
  });
  cleanups.push(() => host.dispose());
  const socket = transport === "ws" ? await host.socket() : undefined;
  if (socket) cleanups.push(() => socket.close());
  return {
    read: socket?.request ?? (transport === "desktop" ? host.desktop : host.http),
    preparations,
    revoke: host.revoke,
    lowerAccess: host.setReadAccess,
  };
}

function recordIn(sample: ReturnType<typeof fixture>, cwd: string | null = sample.workspace) {
  saveManagedRecord(sample.root, {
    id: sample.summary.id,
    workspace_id: sample.summary.workspace_id,
    workspace: sample.workspace,
    ...(cwd && { cwd }),
    home: sample.home,
    native_id: nativeId,
    title: sample.summary.title,
    created_at: new Date().toISOString(),
    adopted: true,
    released: false,
    archived: false,
  });
}

describe.each(["desktop", "http", "ws"] as const)("public Codex evidence via %s", (transport) => {
  it.each(["codex", "managed"] as const)(
    "keeps cold capabilities with a null execution location on %s",
    async (route) => {
      const sample = fixture(true);
      sample.setServerUserAgent("agentkib/0.167.0");
      const cwd = join(sample.workspace, "execution");
      const movedCwd = join(sample.root, "moved");
      await mkdir(cwd);
      recordIn(sample, cwd);
      const { read, lowerAccess } = await publicRead(sample, transport);
      const path = `/${route}/capabilities?sessionId=${sample.summary.id}`;
      const healthy = {
        status: 200,
        body: {
          executionLocation: null,
          features: { send: { available: true } },
        },
      };
      expect(await read(path)).toMatchObject(healthy);
      await rename(cwd, movedCwd);
      const missing = REMOTE_ERROR_CODES.codexSessionDirectoryMissing;
      expect(await read(path)).toMatchObject({
        status: 200,
        body: {
          executionLocation: null,
          reason: missing,
          features: { send: { available: false, reason: missing } },
        },
      });
      await rename(movedCwd, cwd);
      expect(await read(path)).toMatchObject(healthy);

      recordIn(sample, null);
      const reader = vi.spyOn(sample.readers, "verifiedCodexControlDirectory");
      const unlisted = "fixture-unlisted-source-refusal";
      for (const [failure, reason] of [
        [new HostReadRefusal(unlisted, "ineligible"), unlisted],
        [new Error("Unexpected fixture directory lookup"), REMOTE_ERROR_CODES.sessionUnavailable],
      ] as const) {
        reader.mockImplementation(() => {
          throw failure;
        });
        const reply = await read(path);
        expect(reply).toMatchObject({
          status: 200,
          body: {
            executionLocation: null,
            reason,
            features: { send: { available: false, reason } },
          },
        });
        if (!(failure instanceof HostReadRefusal))
          expect(JSON.stringify(reply)).not.toContain(failure.message);
      }
      reader.mockRestore();
      expect(await read(path)).toMatchObject(healthy);
      if (transport !== "desktop") {
        await lowerAccess();
        expect(await read(path)).toMatchObject({
          status: 200,
          body: { executionLocation: null, features: { send: { available: false } } },
        });
      }
    },
  );

  it.each(["codex", "managed"] as const)(
    "distinguishes private read failures by origin on %s",
    async (route) => {
      const sample = fixture(true);
      sample.setServerUserAgent("agentkib/0.167.0");
      recordIn(sample);
      let revokeAfterRead: (() => Promise<unknown>) | undefined;
      const { read, preparations, revoke } = await publicRead(sample, transport, () =>
        revokeAfterRead?.(),
      );
      const path = `/${route}/queue?sessionId=${sample.summary.id}`;
      const messages = [REMOTE_ERROR_CODES.accessEnded, REMOTE_ERROR_CODES.codexHomeChanged];
      for (const message of messages) {
        sample.intercept((method) =>
          method === "thread/read" ? new CodexAppServerError({ message }) : undefined,
        );
        expect(await read(path)).toEqual({
          status: 500,
          body: { error: REMOTE_ERROR_CODES.requestFailed },
        });
      }
      sample.intercept((method) =>
        method === "thread/read"
          ? new HostReadRefusal(REMOTE_ERROR_CODES.codexHomeChanged, "conflict")
          : undefined,
      );
      expect(await read(path)).toEqual({
        status: 409,
        body: { error: REMOTE_ERROR_CODES.staleState, reason: REMOTE_ERROR_CODES.codexHomeChanged },
      });
      expect(preparations).toHaveLength(0);

      sample.intercept((method) =>
        method === "thread/queue/list"
          ? {
              data: [{ id: "fresh", input: [{ type: "text", text: "Fresh queued fixture" }] }],
              nextCursor: null,
            }
          : undefined,
      );
      expect(await read(path)).toMatchObject({
        status: 200,
        body: { data: [{ id: "fresh", text: "Fresh queued fixture" }] },
      });
      expect(preparations).toHaveLength(1);
      if (transport !== "desktop") {
        sample.intercept((method) =>
          method === "thread/read"
            ? new CodexAppServerError({ message: REMOTE_ERROR_CODES.codexHomeChanged })
            : undefined,
        );
        revokeAfterRead = revoke;
        expect(await read(path)).toEqual({
          status: 401,
          body: { error: REMOTE_ERROR_CODES.accessEnded },
        });
        expect(preparations).toHaveLength(1);
      }
    },
  );
});
