// @vitest-environment node
import type { ReadDeliveryTicket } from "@agentkib/backend/read-delivery-coordination";
import {
  handoffReadDelivery,
  readDeliveryBinding,
  READ_DELIVERY_CANCEL,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  type ReadDeliveryReply,
} from "@agentkib/backend/read-delivery-ipc";
import { openReadDeliveryService } from "@agentkib/backend/read-delivery-service";
import { cp, mkdir, readFile, rename, rmdir, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { acquirePortableFileLease } from "@agentkib/backend/managed-session-lock";
import {
  openManagedLedger,
  readManagedRecord,
  saveManagedRecord,
} from "../../../packages/backend/src/managed-ledger";
import { describe, expect, it, vi } from "vitest";
import { REMOTE_ERROR_CODES, REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import type { HostSessionRequest } from "../electron/main/web/service";
import { fixture, nativeId } from "./fixtures/codex-auto-continue";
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

describe.each(["before preparation", "before final handoff"] as const)(
  "private Codex queue proof %s",
  (stage) => {
    it.each([
      { outcome: "reply", change: false },
      { outcome: "reply", change: true },
      { outcome: "fallback", change: false },
      { outcome: "fallback", change: true },
    ])(
      "carries the original HOME after native $outcome, changed=$change",
      async ({ outcome, change }) => {
        const f = fixture();
        f.setServerUserAgent("agentkib/0.167.0");
        const sessionId = f.summary.id;
        const text = "Paused fixture item";
        expect(await f.send()).toMatchObject({ accepted: true });
        expect(await f.send({ operation: "queue-add", text })).toMatchObject({ accepted: true });
        expect(await f.send({ operation: "queue-pause" })).toMatchObject({ accepted: true });
        const entry = join(f.root, "read-home");
        const alternate = join(f.root, "alternate-home");
        await mkdir(alternate);
        await symlink(f.home, entry, "junction");
        vi.spyOn(f.readers, "codexHome").mockReturnValue(entry);
        f.intercept((method) => {
          if (method !== "thread/queue/list") return;
          if (outcome === "fallback") throw new Error("synthetic list failure");
          return { data: [], nextCursor: null };
        });
        const authority = openReadDeliveryService(f.root);
        const client = {};
        const request = { operation: "queue-list", sessionId };
        const beforeRead = f.methods.length;
        const expectedRead =
          outcome === "fallback" ? ["thread/queue/list", "thread/read"] : ["thread/queue/list"];
        try {
          const response = await authority.request(
            client,
            READ_DELIVERY_READ,
            { deliveryRequestId: randomUUID(), host: { request } },
            () => true,
            async () => ({
              result: await f.web.managedQueueList(request),
            }),
          );
          const candidateReply = response.result as ReadDeliveryReply<unknown>;
          expect(candidateReply).toMatchObject({
            result: { paused: true, data: [expect.objectContaining({ text })] },
            candidate: {
              source: {
                kind: outcome === "fallback" ? "partial" : "native",
                sessionId,
                workspaceId: f.summary.workspace_id,
              },
            },
          });
          const { candidate, result } = candidateReply;
          const directories = candidate?.source?.directories;
          expect(directories?.map(({ role }) => role).sort()).toEqual([
            "execution-directory",
            "home",
            ...(outcome === "fallback" ? ["native-confirmation"] : []),
            "native-directory",
            "registered-home",
            "registered-workspace",
            "workspace",
          ]);
          expect(directories?.find(({ role }) => role === "home")).toMatchObject({ entry });
          expect(directories?.find(({ role }) => role === "registered-home")).toMatchObject({
            entry: f.home,
          });
          expect(f.methods.slice(beforeRead)).toEqual(expectedRead);
          const prepared = Buffer.from(JSON.stringify(result));
          const binding = readDeliveryBinding(["queue-fixture", "original-request"], prepared);
          const claim = () =>
            authority.request(
              client,
              READ_DELIVERY_PREPARE,
              { candidate: candidate!.id, binding, target: candidate!.target },
              () => true,
              async () => ({}),
            );
          let ticket = stage === "before final handoff" ? await claim() : undefined;
          if (ticket) expect(ticket).toHaveProperty("result.slot");
          if (change) {
            await unlink(entry);
            await symlink(alternate, entry, "junction");
          }
          ticket ??= await claim();
          const receive = vi.fn();
          const deliver = () =>
            handoffReadDelivery(
              f.root,
              candidate!,
              ticket.result as ReadDeliveryTicket,
              binding,
              () => {},
              receive,
            );
          if (change) {
            if (stage === "before preparation")
              expect(ticket).toMatchObject({
                error: { data: { detail: REMOTE_ERROR_CODES.codexHomeChanged } },
              });
            else expect(deliver).toThrow(REMOTE_ERROR_CODES.codexHomeChanged);
            expect(receive).not.toHaveBeenCalled();
            await unlink(entry);
            await symlink(f.home, entry, "junction");
          } else {
            deliver();
            expect(receive).toHaveBeenCalledOnce();
          }
          expect(await f.web.managedQueueList(request)).toMatchObject({
            paused: true,
            data: [expect.objectContaining({ text })],
          });
          expect(f.methods.slice(beforeRead)).toEqual([...expectedRead, ...expectedRead]);
        } finally {
          authority.close();
        }
      },
    );
  },
);

describe.each(["paired HTTP", "paired WebSocket", "desktop direct"] as const)(
  "%s final queue handoff",
  (transport) => {
    const sources = [
      ...(["replaced", "unavailable", "stable"] as const).map(
        (source) =>
          ({
            subject: "HOME",
            family: "managed",
            source,
          }) as const,
      ),
      ...(["codex", "managed"] as const).flatMap((family) =>
        (["replaced", "unavailable"] as const).map(
          (source) =>
            ({
              subject: "execution directory",
              family,
              source,
            }) as const,
        ),
      ),
    ];
    it.each(
      (["after host read", "after ticket prepare"] as const).flatMap((stage) =>
        (["native reply", "native failure"] as const).flatMap((outcome) =>
          sources.map((source) => ({
            stage,
            outcome,
            ...source,
          })),
        ),
      ),
    )(
      "keeps the original $subject proof on /$family/queue: $stage, $outcome, source=$source",
      async ({ stage, outcome, subject, family, source }) => {
        const f = fixture();
        const executionDirectory = subject === "execution directory";
        const entry = executionDirectory
          ? join(f.workspace, "execution")
          : join(f.root, "selected");
        const alternate = join(f.root, "alternate");
        if (executionDirectory) {
          await mkdir(entry);
          f.setCwd(entry);
        }
        f.setServerUserAgent("agentkib/0.167.0");
        const item = "Paused source item";
        expect(await f.send()).toMatchObject({ accepted: true });
        const queued = await f.send({ operation: "queue-add", text: item });
        expect(queued).toMatchObject({
          accepted: true,
          queuedSubmission: { id: expect.any(String) },
        });
        const hostItem = (queued.queuedSubmission as { id: string }).id;
        expect(await f.send({ operation: "queue-pause" })).toMatchObject({ accepted: true });
        if (executionDirectory) {
          const runner = f.servers.at(-1)!;
          runner.complete();
          await runner.close();
          await f.live();
          saveManagedRecord(f.root, {
            ...readManagedRecord(f.root, f.summary.id)!,
            released: false,
          });
          // Independently verify the registered execution directory and the live native source.
          f.setReadCwd(f.workspace);
        } else {
          await cp(f.home, alternate, { recursive: true });
          await symlink(f.home, entry, "junction");
          vi.spyOn(f.readers, "codexHome").mockReturnValue(entry);
        }
        let nativeReads = 0;
        f.intercept((method) => {
          if (method !== "thread/queue/list") return;
          nativeReads++;
          if (outcome === "native failure") throw new Error("Fixture native list unavailable");
          return {
            data: executionDirectory
              ? [{ id: "native-" + nativeReads, input: [{ type: "text", text: "Fixture page" }] }]
              : [],
            nextCursor: null,
          };
        });
        const authority = openReadDeliveryService(f.root);
        const client = {};
        const candidates: string[] = [];
        const tickets: ReadDeliveryTicket[] = [];
        let changeSource = source !== "stable";
        const beforeRead = f.methods.length;
        const expectedRead = [
          ...(executionDirectory ? ["thread/read"] : []),
          "thread/queue/list",
          ...(outcome === "native failure" ? ["thread/read"] : []),
        ];
        const ledger = executionDirectory ? openManagedLedger(f.root) : undefined;
        const businessState = () =>
          ledger && {
            queue: ledger.prepare("SELECT * FROM claude_host_states ORDER BY session_id").all(),
            commands: ledger.prepare("SELECT * FROM managed_commands ORDER BY request_id").all(),
            sessions: ledger.prepare("SELECT * FROM managed_sessions ORDER BY id").all(),
            version: ledger.prepare("PRAGMA data_version").get(),
          };
        const before = businessState();
        if (executionDirectory) expect(before?.queue).toHaveLength(1);
        const readQueue = (input: HostSessionRequest) => f.web.managedQueueList(input.host.request);
        const host = await startHost({
          root: f.root,
          workspace: f.workspace,
          rpc: async (_method, input) => {
            const { request } = (input as HostSessionRequest).host;
            if (request.operation === "catalog") return { sessions: [f.summary] };
            if (request.operation === "queue-list") return readQueue(input as HostSessionRequest);
            throw new Error("Unexpected fixture call");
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
                  throw new Error("Unexpected private fixture call");
                const reply = await authority.request(
                  client,
                  method,
                  input,
                  () => true,
                  async () => ({
                    result: await readQueue(input as HostSessionRequest),
                  }),
                );
                if (reply.error)
                  throw new RuntimeRequestError(
                    reply.error as ConstructorParameters<typeof RuntimeRequestError>[0],
                  );
                if (method === READ_DELIVERY_READ) {
                  const observation = reply.result as ReadDeliveryReply<unknown>;
                  expect(observation.candidate).toBeDefined();
                  candidates.push(observation.candidate!.id);
                  expect(observation.result).toMatchObject({
                    complete: outcome === "native reply",
                    paused: true,
                    data: expect.arrayContaining([expect.objectContaining({ id: hostItem })]),
                  });
                  if (executionDirectory)
                    expect(observation.candidate?.source?.directories).toEqual(
                      expect.arrayContaining([
                        expect.objectContaining({ role: "execution-directory", entry }),
                        expect.objectContaining({ role: "native-directory", entry: f.workspace }),
                        ...(outcome === "native failure"
                          ? [
                              expect.objectContaining({
                                role: "native-confirmation",
                                entry: f.workspace,
                              }),
                            ]
                          : []),
                      ]),
                    );
                }
                if (method === READ_DELIVERY_PREPARE) {
                  expect(reply.result).toHaveProperty("slot");
                  tickets.push(reply.result as ReadDeliveryTicket);
                }
                if (
                  changeSource &&
                  method ===
                    (stage === "after host read" ? READ_DELIVERY_READ : READ_DELIVERY_PREPARE)
                ) {
                  changeSource = false;
                  if (executionDirectory) {
                    await rename(entry, alternate);
                    if (source === "replaced") await mkdir(entry);
                  } else {
                    await unlink(entry);
                    if (source === "replaced") await symlink(alternate, entry, "junction");
                  }
                }
                return reply.result as T;
              },
            }),
          },
        });
        const socket = transport === "paired WebSocket" ? await host.socket() : undefined;
        try {
          const read =
            socket?.request ?? (transport === "desktop direct" ? host.desktop : host.http);
          const path = "/" + family + "/queue?sessionId=" + f.summary.id;
          const result = await read(path);
          expect(f.methods.slice(beforeRead)).toEqual(expectedRead);
          expect(
            candidates,
            `HTTP ${result.status} ${result.body.error ?? ""} ${result.body.reason ?? ""}`,
          ).toHaveLength(1);
          expect(tickets).toHaveLength(
            source === "stable" || stage === "after ticket prepare" ? 1 : 0,
          );
          if (executionDirectory) {
            const table = JSON.parse(
              await readFile(join(f.root, "read-delivery", "slots-v1"), "utf8"),
            ) as { slots: unknown[] };
            expect(table.slots.filter((slot) => slot !== null)).toEqual([]);
            expect(businessState()).toEqual(before);
          }
          if (source !== "stable") {
            expect(result).toEqual({
              status: 409,
              body: {
                ...(executionDirectory
                  ? {
                      error: REMOTE_ERROR_CODES.sessionUnavailable,
                      reason:
                        source === "replaced"
                          ? REMOTE_ERROR_CODES.codexSessionDirectoryUnverified
                          : REMOTE_ERROR_CODES.codexSessionDirectoryMissing,
                    }
                  : {
                      error: REMOTE_ERROR_CODES.staleState,
                      reason:
                        source === "replaced"
                          ? REMOTE_ERROR_CODES.codexHomeChanged
                          : REMOTE_ERROR_CODES.codexHomeUnavailable,
                    }),
              },
            });
            expect(changeSource).toBe(false);
            if (executionDirectory) {
              if (source === "replaced") await rmdir(entry);
              await rename(alternate, entry);
            } else {
              if (source === "replaced") await unlink(entry);
              await symlink(f.home, entry, "junction");
            }
          } else {
            expect(result).toMatchObject({
              status: 200,
              body: { paused: true, data: [expect.objectContaining({ text: item })] },
            });
          }
          expect(await read(path)).toMatchObject({
            status: 200,
            body: {
              paused: true,
              data: [
                ...(executionDirectory && outcome === "native reply"
                  ? [expect.objectContaining({ id: "native-2" })]
                  : []),
                expect.objectContaining({ id: hostItem, text: item }),
              ],
            },
          });
          expect(f.methods.slice(beforeRead)).toEqual([...expectedRead, ...expectedRead]);
          expect(candidates).toHaveLength(2);
          expect(new Set(candidates).size).toBe(2);
          expect(tickets).toHaveLength(
            source === "stable" || stage === "after ticket prepare" ? 2 : 1,
          );
          expect(businessState()).toEqual(before);
        } finally {
          ledger?.close();
          socket?.close();
          await host.dispose();
          authority.close();
        }
      },
    );
  },
);

describe.each(["paired HTTP", "paired WebSocket"] as const)(
  "indexed owner-wait at final %s handoff",
  (transport) => {
    it.each([
      ...(
        [
          "archive",
          "remove",
          "archive and restore",
          "identical scan",
          "archive and revoke",
        ] as const
      ).flatMap((change) =>
        (["queue-list", "capabilities"] as const).map((operation) => ({ change, operation })),
      ),
      { change: "read downgrade", operation: "capabilities" } as const,
    ])(
      "delivers $operation only while the original index survived $change",
      async ({ change, operation }) => {
        const f = fixture(true);
        const sessionId = f.summary.id;
        const old = { ...f.store.sessions.get(sessionId)!, native_ref: nativeId };
        const locks = join(f.home, "thread-writer-locks");
        await mkdir(locks, { recursive: true });
        const release = acquirePortableFileLease(join(locks, nativeId + ".lock"));
        const authority = openReadDeliveryService(f.root);
        const client = {};
        const requestId = randomUUID();
        const text = "Indexed pending fixture";
        let changePending = true;
        let host: Awaited<ReturnType<typeof startHost>> | undefined;
        let socket:
          | Awaited<ReturnType<Awaited<ReturnType<typeof startHost>>["socket"]>>
          | undefined;
        try {
          host = await startHost({
            root: f.root,
            workspace: f.workspace,
            rpc: async (_method, input) => {
              const { request } = (input as HostSessionRequest).host;
              if (request.operation === "catalog") return { sessions: [f.summary] };
              throw new Error("Protected reads must use the private fixture connection");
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
                    throw new Error("Unexpected private fixture call");
                  const reply = await authority.request(
                    client,
                    method,
                    input,
                    () => true,
                    async () => ({
                      result:
                        operation === "queue-list"
                          ? await f.web.managedQueueList((input as HostSessionRequest).host.request)
                          : await f.web.managedQuery((input as HostSessionRequest).host.request),
                    }),
                  );
                  if (reply.error)
                    throw new RuntimeRequestError(
                      reply.error as ConstructorParameters<typeof RuntimeRequestError>[0],
                    );
                  if (method === READ_DELIVERY_PREPARE && changePending) {
                    changePending = false;
                    switch (change) {
                      case "read downgrade":
                        await host?.setReadAccess();
                        break;
                      case "remove":
                        f.store.sessions.sync("workspace", "codex", []);
                        break;
                      case "archive and revoke":
                        f.store.sessions.sync("workspace", "codex", [{ ...old, archived: true }]);
                        await host?.revoke();
                        break;
                      case "archive and restore":
                        f.store.sessions.sync("workspace", "codex", [{ ...old, archived: true }]);
                        f.store.sessions.sync("workspace", "codex", [old]);
                        break;
                      case "archive":
                        f.store.sessions.sync("workspace", "codex", [{ ...old, archived: true }]);
                        break;
                      case "identical scan":
                        f.store.sessions.sync("workspace", "codex", [old]);
                        break;
                    }
                  }
                  return reply.result as T;
                },
              }),
            },
          });
          expect(await f.send({ deviceId: "desktop-local", requestId, text })).toMatchObject({
            accepted: true,
            status: "waiting-for-owner",
          });
          // The ready fixture represents a waiting item submitted by the paired test device.
          const initialLedger = openManagedLedger(f.root)!;
          try {
            initialLedger
              .prepare(
                "UPDATE codex_owner_wait SET device_id=?, entry=json_set(entry, '$.request.deviceId', ?) WHERE request_id=?",
              )
              .run(host.deviceId, host.deviceId, requestId);
          } finally {
            initialLedger.close();
          }
          const unchanged = [...f.methods];
          socket = transport === "paired WebSocket" ? await host.socket() : undefined;
          const read = socket?.request ?? host.http;
          const path = operation === "queue-list" ? "/codex/queue" : "/managed/capabilities";
          const result = await read(path + "?sessionId=" + sessionId);
          if (change === "archive and revoke")
            expect(result).toEqual({
              status: REMOTE_ERROR_CONTRACT.accessEnded.http.status,
              body: { error: REMOTE_ERROR_CODES.accessEnded },
            });
          else if (change === "read downgrade")
            expect(result).toMatchObject({
              status: 200,
              body: {
                features: {
                  "queue-list": { available: false },
                  "queue-delete": { available: false },
                },
              },
            });
          else if (change !== "identical scan")
            expect(result).toEqual({
              status: 409,
              body: { error: REMOTE_ERROR_CODES.sessionUnavailable },
            });
          else if (operation === "queue-list")
            expect(result).toMatchObject({
              status: 200,
              body: { data: [{ id: requestId, text, actions: { delete: { available: true } } }] },
            });
          else
            expect(result).toMatchObject({
              status: 200,
              body: {
                features: {
                  "queue-list": { available: true },
                  "queue-delete": { available: true },
                },
              },
            });
          const ledger = openManagedLedger(f.root)!;
          try {
            expect(
              ledger
                .prepare("SELECT request_id FROM codex_owner_wait WHERE session_id=?")
                .all(sessionId),
            ).toEqual([{ request_id: requestId }]);
          } finally {
            ledger.close();
          }
          expect(f.methods).toEqual(unchanged);
        } finally {
          socket?.close();
          await host?.dispose();
          authority.close();
          release();
        }
      },
    );
  },
);
