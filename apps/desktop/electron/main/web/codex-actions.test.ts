// @vitest-environment node
import {
  READ_DELIVERY_CANCEL,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  readDeliveryDeleteAvailable,
  readDeliveryTarget,
  type DeleteProtectionDecision,
  type ReadDeliveryReply,
} from "@agentkib/backend/read-delivery-ipc";
import { CodexHostQueue } from "../../../../../packages/backend/src/agents/codex/codex-host-queue";
import { openReadDeliveryAuthority } from "@agentkib/backend/read-delivery-coordination";
import { registeredReadDeliverySource } from "./read-delivery-fixture";
import { WebClient, type SessionQueue } from "@agentkib/web-client";
import { managedActionInputHash } from "./conversation-transport";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { WebSocket } from "ws";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  SESSION_SCOPE_HTTP_REFUSALS_CAPABILITY,
  SESSION_SCOPE_PROOF_CAPABILITY,
} from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../runtime-host";
import { WebAccessService, type HostSessionRequest, type WebAdminRequest } from "./service";
import { approveLegacyBrowser } from "./legacy-pairing-fixture";
let service: WebAccessService;
let dir: string;
let workspacePath: string;
let port: number;
let cookie = "";
let csrf = "";
let bootId = "";
let executionMode = "codex-managed";
let status = "running";
let agent = "codex";
let role: "lead" | "worker" | undefined;
let disposeAuthority: (() => void) | undefined;
async function useCodexDeleteProof(
  decision: DeleteProtectionDecision,
  inspect: (method: string, input: unknown, result: unknown) => unknown = (_, __, result) => result,
) {
  const source = await registeredReadDeliverySource(dir, workspacePath, {
    sessionId: "session",
    workspaceId: "workspace",
  });
  const authority = openReadDeliveryAuthority(dir);
  const observations = new Set<string>();
  disposeAuthority = () => authority.close();
  service.options.sessionRequest = ({ host }) => runtime(host.request);
  service.options.readDelivery = {
    dataDir: dir,
    connect: () => ({
      current: () => true,
      async request<T>(method: string, input: unknown): Promise<T> {
        if (method === READ_DELIVERY_READ) {
          const target = readDeliveryTarget(input);
          if (!target) throw new Error("Expected fixture target");
          const id = randomUUID();
          observations.add(id);
          const result = await runtime({ operation: "capabilities" });
          const deleteProof =
            target.deleteProtection === "same-ticket-v1" && readDeliveryDeleteAvailable(result)
              ? { candidateId: id, decision }
              : undefined;
          const scoped = (input as HostSessionRequest).host.scope !== undefined;
          const reply: ReadDeliveryReply<unknown> = {
            target,
            result: scoped
              ? {
                  result,
                  scope: {
                    boot: "fixture-runtime",
                    registry: 1,
                    attribution: 1,
                    session: {
                      requested: source.sessionId,
                      canonical: source.sessionId,
                      registered: true,
                      workspaceId: source.workspaceId,
                      agent: "codex",
                    },
                  },
                }
              : result,
            candidate: { id, instance: authority.instance, target, source, deleteProof },
          };
          return inspect(method, input, reply) as T;
        }
        const { candidate, binding } = input as { candidate: string; binding: string };
        if (method === READ_DELIVERY_PREPARE && observations.delete(candidate))
          return inspect(method, input, authority.register(binding, authority.observe())) as T;
        if (method === READ_DELIVERY_CANCEL) {
          observations.delete(candidate);
          return undefined as T;
        }
        throw new Error("Unexpected private operation");
      },
    }),
  };
}
function finishCodexDeleteProof() {
  service.options.readDelivery = undefined;
  service.options.sessionRequest = undefined;
}
const runtimeHandler = async (input: unknown): Promise<unknown> => {
  const p = input as { operation: string; requestId?: string };
  if (p.operation === "catalog")
    return {
      sessions: [
        {
          id: "session",
          agent,
          workspace_id: "workspace",
          ...(role && { orchestration: { role } }),
        },
      ],
    };
  if (p.operation === "capabilities")
    return {
      sessionId: "session",
      executionMode,
      status,
      features: Object.fromEntries(
        [
          "send",
          "steer",
          "queue-add",
          "queue-update",
          "rename",
          "attachments",
          "inspect",
          "resume",
          "fork",
          "delete",
        ].map((name) => [name, { available: true }]),
      ),
    };
  if (p.operation === "live")
    return {
      revision: 1,
      runtimeBootId: "runtime",
      status,
      sendEnabled: true,
      executionMode,
      workspaceId: "workspace",
      executionLocation: null,
      ownershipReason: null,
    };
  if (p.operation === "queue-list")
    return {
      data: [
        {
          id: "q",
          input: [
            { type: "localImage", path: "/private/secret" },
            { type: "text", text: "User attached file x: /private/secret" },
            { type: "text", text: "keep" },
          ],
        },
      ],
    };
  return { accepted: true, requestId: p.requestId };
};
const runtime = vi.fn(runtimeHandler);
const receiptRequest = vi.fn(async ({ requestId }: { requestId: string }): Promise<unknown> => ({
  found: false,
  requestId,
}));
async function http(path: string, data?: unknown, raw = false) {
  return new Promise<{ status: number; data: any; cookie?: string }>((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/api/web/v1" + path,
        method: data === undefined ? "GET" : "POST",
        headers: {
          Cookie: cookie,
          Origin: `http://127.0.0.1:${port}`,
          "X-CSRF-Token": csrf,
          "X-AgentKib-Protocol": "2",
          "Content-Type": raw ? "application/octet-stream" : "application/json",
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode!,
            data: JSON.parse(body),
            cookie: res.headers["set-cookie"]?.[0].split(";")[0],
          }),
        );
      },
    );
    req.on("error", reject);
    if (raw && Buffer.isBuffer(data)) req.end(data);
    else req.end(data === undefined ? undefined : raw ? String(data) : JSON.stringify(data));
  });
}
async function pair(flags: Partial<Extract<WebAdminRequest, { operation: "approve" }>> = {}) {
  return approveLegacyBrowser(service, cookie, { send: true, ...flags });
}
function createService() {
  return new WebAccessService({
    dataDir: dir,
    staticDir: dir,
    runtimeRequest: runtime,
    receiptRequest,
    managedRequest: async () => ({ available: true, models: [{ id: "model", efforts: ["high"] }] }),
    claudeManagedRequest: runtime,
    verifiedCodex: true,
    verifiedClaudeManaged: true,
    verifiedDevinManaged: true,
    verifiedAntigravityManaged: true,
    verifiedExperimental: true,
    workspaceRequest: async () => [{ id: "workspace", name: "Workspace", path: workspacePath }],
  });
}
beforeEach(async () => {
  runtime.mockClear();
  runtime.mockImplementation(runtimeHandler);
  receiptRequest.mockClear();
  executionMode = "codex-managed";
  status = "running";
  agent = "codex";
  role = undefined;
  cookie = "";
  dir = await mkdtemp(join(tmpdir(), "ak-actions-"));
  workspacePath = dir;
  const listener = createServer();
  await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
  port = (listener.address() as { port: number }).port;
  await new Promise<void>((r) => listener.close(() => r()));
  service = createService();
  await service.initialize();
  await service.request({
    operation: "configure",
    enabled: true,
    port,
    externalOrigin: "",
    experimentalEnabled: true,
    allowedWorkspaceIds: ["workspace"],
  });
  const access = await http("/access");
  cookie = access.cookie!;
  csrf = access.data.csrfToken;
  bootId = access.data.bootId;
});
afterEach(async () => {
  vi.useRealTimers();
  await service.shutdown();
  disposeAuthority?.();
  disposeAuthority = undefined;
  await rm(dir, { recursive: true, force: true });
});
const action = (text = "append") => ({
  sessionId: "session",
  bootId,
  requestId: randomUUID(),
  expectedRevision: 1,
  turnId: "turn",
  text,
});
const deletion = (agent = "codex") => ({
  operation: "delete",
  agent,
  sessionId: "session",
  bootId,
  requestId: randomUUID(),
  expectedRevision: 1,
});
it("old grants do not gain new capabilities and cannot upload", async () => {
  await pair();
  const capabilities = await http("/codex/capabilities?sessionId=session");
  expect(capabilities.data.features.steer).toEqual({
    available: false,
    reason: "permission_denied",
  });
  expect(
    (await http("/attachments?sessionId=session&name=a.txt&mime=text%2Fplain", "bytes", true))
      .status,
  ).toBe(403);
  expect((await http("/codex/steer", action())).status).toBe(403);
});
it("does not enable follower controls merely because managed protocol supports them", async () => {
  await pair({ advancedControl: true });
  executionMode = "codex-follower";
  expect((await http("/codex/steer", action())).data.error).toBe("capability_unavailable");
  expect(runtime.mock.calls.some(([p]) => (p as { operation: string }).operation === "steer")).toBe(
    false,
  );
});
it("projects queue contents without host paths", async () => {
  await pair({ advancedControl: true });
  const queue = await http("/codex/queue?sessionId=session");
  expect(queue.data).toEqual({
    sessionId: "session",
    data: [{ id: "q", text: "keep", hasAttachments: true }],
  });
  const managedQueue = await http("/managed/queue?sessionId=session");
  expect(managedQueue.data).toEqual({
    ...queue.data,
    paused: false,
    requiresResume: false,
  });
});

it.each([
  ["person stop", "cancelled"],
  ["manual pause", "user-paused"],
  ["quota after person stop", "usage-limit"],
  ["access changed", "authorization-changed"],
] as const)(
  "publishes %s from the scoped host queue through both paired routes",
  async (scenario, reason) => {
    const deviceId = await pair({ advancedControl: true });
    const live = {
      sessionId: "session",
      workspaceId: "workspace",
      status: "running",
      revision: 1,
      runtimeBootId: "runtime",
      executionMode: "codex-managed",
      turnId: "turn",
      sendEnabled: false,
      approvals: [],
      questions: [],
    };
    const host = new CodexHostQueue(
      dir,
      live.runtimeBootId,
      () => ({ agent: "codex", workspaceId: "workspace", nativeId: "native", enabled: true }),
      async () => ({ ...live }),
      async () => {
        throw new Error("The turn must keep the added item pending");
      },
      () => undefined,
      { reconcile: async () => ({ outcome: "not-dispatched" }) },
      async () => ({ data: [], complete: true }),
    );
    const control = (operation: string, fields = {}) =>
      host.control(
        {
          ...fields,
          operation,
          sessionId: live.sessionId,
          requestId: randomUUID(),
          deviceId,
          expectedRevision: live.revision,
          runtimeBootId: live.runtimeBootId,
          experimentalEnabled: true,
        },
        false,
        () => undefined,
      );
    await expect(control("queue-add", { text: "Retained input" })).resolves.toMatchObject({
      accepted: true,
    });
    if (scenario.includes("person stop")) host.serial.stopUserQueue(live.sessionId);
    else {
      await control("queue-pause");
      if (scenario === "access changed") host.serial.invalidate(deviceId);
    }
    const queue = () =>
      host
        .readPlan(live.sessionId, 100, undefined, () => scenario === "quota after person stop")!
        .list(async () => ({
          kind: "owner-wait",
          page: { data: [], complete: true, nextCursor: null },
        }));
    runtime.mockImplementation(async (input) => {
      if ((input as { operation: string }).operation === "queue-list") return queue();
      return runtimeHandler(input);
    });
    expect((await queue()).reason).toBe(reason);
    for (const path of ["/codex/queue", "/managed/queue"]) {
      expect(await http(path + "?sessionId=session")).toMatchObject({
        status: 200,
        data: { sessionId: "session", paused: true, reason, data: [{ text: "Retained input" }] },
      });
    }
  },
);

it("preserves the Antigravity archive marker in desktop and paired queue results", async () => {
  agent = "antigravity";
  executionMode = "acp-managed";
  const pairedDevice = await pair({ advancedControl: true, send: false });
  const archive = {
    id: "draft",
    status: "unknown",
    archived: true,
    actions: { delete: { available: true } },
  };
  runtime.mockImplementation(async (input) => {
    const { operation, requestId } = input as { operation: string; requestId?: string };
    if (operation === "capabilities")
      return {
        sessionId: "session",
        executionMode,
        status,
        features: { "queue-delete": { available: true } },
      };
    if (operation === "queue-delete")
      return { accepted: true, completed: true, sessionId: "session", requestId };
    if (operation !== "queue-list") return runtimeHandler(input);
    return {
      data: [
        {
          ...archive,
          input: [
            { type: "text", text: "Original draft" },
            { type: "localImage", path: "/private/secret" },
          ],
        },
        { id: "next", status: "pending", input: [{ type: "text", text: "New work" }] },
      ],
    };
  });
  const path = "/managed/queue?sessionId=session&agent=antigravity";
  const expected = {
    sessionId: "session",
    paused: false,
    requiresResume: false,
    data: [
      { ...archive, hasAttachments: true, text: "Original draft" },
      { id: "next", status: "pending", hasAttachments: false, text: "New work" },
    ],
  };
  expect(await service.localRequest(path)).toMatchObject({ status: 200, body: expected });
  expect(await http(path)).toEqual({ status: 200, data: expected, cookie: undefined });

  const body = {
    sessionId: "session",
    expectedRevision: 1,
    queuedSubmissionId: archive.id,
    operation: "queue-delete",
    agent,
    bootId,
    requestId: randomUUID(),
  };
  const discarded = await http("/managed/action", body);
  expect(discarded).toMatchObject({ status: 200, data: { accepted: true, completed: true } });
  const writes = runtime.mock.calls.filter(
    ([input]) => (input as { operation: string }).operation === "queue-delete",
  );
  expect(writes).toHaveLength(1);
  expect(writes[0]![0]).toMatchObject({
    deviceId: pairedDevice,
    queuedSubmissionId: body.queuedSubmissionId,
    publicInputHash: managedActionInputHash("queue-delete", body),
  });
});

function queueRuntimeFailure(detail: string): RuntimeRequestError {
  return new RuntimeRequestError({
    code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
    message: "Backend request failed",
    data: { detail },
  });
}

it.each([true, false])(
  "projects the released queue reason with the paired control grant %s",
  async (advancedControl) => {
    await pair({ advancedControl });
    const feature = { available: false, reason: REMOTE_ERROR_CODES.sessionReleased };
    runtime.mockImplementation(async (input) => {
      if ((input as { operation: string }).operation === "capabilities")
        return { sessionId: "session", executionMode, features: { "queue-list": feature } };
      return runtimeHandler(input);
    });
    const path = "/codex/capabilities?sessionId=session";
    expect(await service.localRequest(path)).toMatchObject({
      status: 200,
      body: { features: { "queue-list": feature } },
    });
    expect(await http(path)).toMatchObject({
      status: 200,
      data: {
        features: {
          "queue-list": advancedControl
            ? feature
            : { available: false, reason: REMOTE_ERROR_CODES.permissionDenied },
        },
      },
    });
  },
);

it.each(["/codex/queue", "/managed/queue"])(
  "preserves the released queue refusal on desktop and paired %s",
  async (route) => {
    await pair({ advancedControl: true });
    runtime.mockImplementation(async (input) => {
      if ((input as { operation: string }).operation === "queue-list")
        throw queueRuntimeFailure(REMOTE_ERROR_CODES.sessionReleased);
      return runtimeHandler(input);
    });
    const path = route + "?sessionId=session";
    expect(await service.localRequest(path)).toEqual({
      status: 409,
      body: { error: REMOTE_ERROR_CODES.sessionReleased },
    });
    expect(await http(path)).toEqual({
      status: 409,
      data: { error: REMOTE_ERROR_CODES.sessionReleased },
    });
  },
);

it.each([
  { change: "revoked device", status: 401, error: REMOTE_ERROR_CODES.accessEnded },
  { change: "moved session", status: 403, error: REMOTE_ERROR_CODES.workspaceNotAuthorized },
  { change: "changed reader scope", status: 409, error: REMOTE_ERROR_CODES.accessChanged },
])("discards a released queue refusal after $change", async ({ change, status, error }) => {
  const device = await pair({ advancedControl: true });
  let changed = false;
  vi.spyOn(service, "readerScope").mockImplementation(() =>
    changed && change === "changed reader scope" ? "account:next-reader" : "local",
  );
  runtime.mockImplementation(async (input) => {
    const { operation } = input as { operation: string };
    if (operation === "catalog" && changed && change === "moved session")
      return { sessions: [{ id: "session", agent: "codex", workspace_id: "other" }] };
    if (operation === "queue-list") {
      if (change === "revoked device") await service.request({ operation: "revoke", id: device });
      changed = true;
      throw queueRuntimeFailure(REMOTE_ERROR_CODES.sessionReleased);
    }
    return runtimeHandler(input);
  });
  expect(await http("/codex/queue?sessionId=session")).toMatchObject({ status, data: { error } });
});

describe.each(["desktop", "paired"] as const)("%s queue read delivery", (transport) => {
  describe.each(["codex", "managed"] as const)("%s routes", (route) => {
    const changes = ["same authority", "changed reader scope", "restarted runtime"] as const;
    const reads = ["paused queue", "owner wait", "capabilities"] as const;

    it.each(changes.flatMap((change) => reads.map((read) => ({ change, read }))))(
      "checks $change before publishing $read",
      async ({ change, read }) => {
        const pairedDevice = await pair({ advancedControl: true });
        const ownerWait = read === "owner wait";
        const capabilities = read === "capabilities";
        const operation = capabilities ? "capabilities" : "queue-list";
        const feature = { available: false, reason: REMOTE_ERROR_CODES.sessionReleased };
        const oldText = "synthetic queue text";
        const enteredRuntime = deferred();
        const releaseReply = deferred();
        let nextReader = false;
        vi.spyOn(service, "readerScope").mockImplementation(() =>
          nextReader ? "account:next-reader" : "local",
        );
        runtime.mockImplementation(async (input) => {
          if ((input as { operation: string }).operation !== operation)
            return runtimeHandler(input);
          enteredRuntime.resolve();
          await releaseReply.promise;
          if (capabilities)
            return { sessionId: "session", executionMode, features: { "queue-list": feature } };
          return {
            paused: !ownerWait,
            data: [
              {
                id: "queued-item",
                status: "pending",
                input: [{ type: "text", text: oldText }],
                ...(ownerWait && {
                  reason: "codex-waiting-for-owner",
                  ownerWait: true,
                  ownerWaitWorkspaceId: "workspace",
                  ownerWaitDeviceId: transport === "desktop" ? "desktop-local" : pairedDevice,
                  actions: { delete: { available: true } },
                }),
              },
            ],
          };
        });
        const path = `/${route}/${capabilities ? "capabilities" : "queue"}?sessionId=session`;
        const response =
          transport === "desktop"
            ? service.localRequest(path)
            : http(path).then(({ status, data }) => ({ status, body: data }));
        try {
          await enteredRuntime.promise;
          if (change === "changed reader scope") nextReader = true;
          if (change === "restarted runtime") service.runtimeUnavailable();
        } finally {
          releaseReply.resolve();
        }
        const result = await response;
        if (change !== "same authority") {
          expect(result).toEqual({
            status: 409,
            body: {
              error:
                change === "restarted runtime" && capabilities
                  ? REMOTE_ERROR_CODES.staleBoot
                  : REMOTE_ERROR_CODES.accessChanged,
            },
          });
        } else if (capabilities) {
          expect(result).toMatchObject({
            status: 200,
            body: { features: { "queue-list": feature } },
          });
        } else {
          expect(result).toMatchObject({
            status: 200,
            body: {
              ...(route === "managed" && { paused: !ownerWait }),
              data: [
                {
                  id: "queued-item",
                  text: oldText,
                  ...(ownerWait && { actions: { delete: { available: true } } }),
                },
              ],
            },
          });
        }
      },
    );
  });
});

it("refreshes capabilities under the read-only grant after a paired control downgrade", async () => {
  const code = (await service.request({ operation: "generate-code" })).code!.value;
  const paired = await http("/pair", { code, name: "Capability reader" });
  expect(paired.status).toBe(200);
  const entered = deferred();
  const finish = deferred();
  let reads = 0;
  runtime.mockImplementation(async (input) => {
    if ((input as { operation: string }).operation !== "capabilities") return runtimeHandler(input);
    if (++reads === 1) {
      entered.resolve();
      await finish.promise;
      return {
        sessionId: "session",
        executionMode,
        status: "old-capabilities",
        features: {
          "queue-list": { available: false, reason: REMOTE_ERROR_CODES.sessionReleased },
        },
      };
    }
    return {
      sessionId: "session",
      executionMode,
      status: "idle",
      features: { "queue-list": { available: true } },
    };
  });
  const pending = http("/managed/capabilities?sessionId=session");
  try {
    await entered.promise;
    await service.request({ operation: "set-access", id: paired.data.device.id, access: "read" });
  } finally {
    finish.resolve();
  }
  expect(await pending).toMatchObject({
    status: 200,
    data: {
      status: "idle",
      features: {
        "queue-list": { available: false, reason: REMOTE_ERROR_CODES.permissionDenied },
      },
    },
  });
  expect(reads).toBe(2);
});

it("keeps an unrelated queue runtime failure generic", async () => {
  await pair({ advancedControl: true });
  runtime.mockImplementation(async (input) => {
    if ((input as { operation: string }).operation === "queue-list")
      throw queueRuntimeFailure(REMOTE_ERROR_CODES.sessionRetiring);
    return runtimeHandler(input);
  });
  expect(await http("/codex/queue?sessionId=session")).toMatchObject({
    status: 500,
    data: { error: REMOTE_ERROR_CODES.requestFailed },
  });
});

it("keeps the operation in the legacy path authoritative", async () => {
  await pair({ advancedControl: true });
  const queued = await http("/codex/queue-add", { ...action(), operation: "delete" });
  expect(queued.status).toBe(200);
  expect(runtime).toHaveBeenCalledWith(
    expect.objectContaining({ operation: "queue-add", text: "append" }),
  );
  expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "delete" }));
});
it.each(["/codex/queue-add", "/managed/action"])(
  "accepts the queue opt-in on %s without forwarding it or changing the acknowledgement",
  async (route) => {
    await pair({ advancedControl: true });
    const request = { ...action(), operation: "queue-add", allowQueue: true };
    const result = await http(route, request);
    expect(result.status).toBe(200);
    expect(result.data).not.toHaveProperty("status", "queued");
    const calls = runtime.mock.calls
      .map(([input]) => input as Record<string, unknown>)
      .filter((input) => input.operation === "queue-add");
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("allowQueue");
    for (const allowQueue of [false, "true"]) {
      const invalid = await http(route, { ...request, requestId: randomUUID(), allowQueue });
      expect(invalid).toMatchObject({ status: 400, data: { error: "invalid_input" } });
    }
    expect(
      runtime.mock.calls.filter(
        ([input]) => (input as Record<string, unknown>).operation === "queue-add",
      ),
    ).toHaveLength(1);
  },
);

it.each(["delete", "compact", "terminals-clean", "usage-limit-cancel", "usage-limit-continue"])(
  "rejects the retired Codex %s alias without dispatching",
  async (operation) => {
    await pair({ advancedControl: true, manage: true, organize: true });
    runtime.mockClear();
    const path = `/codex/${operation}`;
    const body = { ...action(), agent: "codex", operation };
    expect(await http(path, body)).toMatchObject({ status: 404, data: { error: "not_found" } });
    expect(await service.localRequest(path, body)).toMatchObject({
      status: 404,
      body: { error: "not_found", controlOutcome: "not-dispatched" },
    });
    expect(runtime).not.toHaveBeenCalled();
  },
);
it("keeps Codex read aliases scoped to Codex sessions", async () => {
  runtime.mockImplementation(async (input) => {
    if ((input as { operation: string }).operation === "catalog")
      return { sessions: [{ id: "session", agent: "devin", workspace_id: "workspace" }] };
    return runtimeHandler(input);
  });

  for (const route of ["capabilities", "queue", "session-settings", "goals", "context-options"]) {
    expect(await service.localRequest(`/codex/${route}?sessionId=session`)).toMatchObject({
      status: 403,
      body: { error: "workspace_not_authorized" },
    });
  }
  expect(
    new Set(runtime.mock.calls.map(([input]) => (input as { operation: string }).operation)),
  ).toEqual(new Set(["catalog"]));
});
it("keeps Codex context options scoped to a session even with a workspace query", async () => {
  await pair({ advancedControl: true });
  expect(await http("/codex/context-options?workspaceId=workspace")).toMatchObject({
    status: 400,
    data: { error: "invalid_input" },
  });
});
it("uploads bounded input, converts only trusted IDs and keeps native dispatch idempotent", async () => {
  await pair({ advancedControl: true, attachments: true });
  const upload = await http(
    "/attachments?sessionId=session&name=a.txt&mime=text%2Fplain",
    "bytes",
    true,
  );
  expect(upload.status).toBe(201);
  expect(upload.data).not.toHaveProperty("path");
  const body = {
    ...action(""),
    attachmentIds: [upload.data.id],
    input: [{ type: "localImage", path: "/etc/passwd" }],
  };
  expect((await http("/codex/steer", body)).status).toBe(200);
  const native = runtime.mock.calls.find(
    ([p]) => (p as { operation: string }).operation === "steer",
  )![0];
  expect(JSON.stringify(native)).not.toContain("/etc/passwd");
  expect(JSON.stringify(native)).toContain(upload.data.id);
  expect((await http("/codex/steer", body)).status).toBe(409);
});

describe("followed Claude terminal attachments", () => {
  let terminalCwd: string;
  let terminalAttachments: boolean;
  let terminalContextAvailable: boolean;
  const upload = (name: string, bytes: string | Buffer, mime = "text/plain") =>
    http(
      `/attachments?sessionId=session&name=${encodeURIComponent(name)}&mime=${encodeURIComponent(mime)}`,
      bytes,
      true,
    );
  const dispatches = (operation: string) =>
    runtime.mock.calls.filter(
      ([entry]) => (entry as { operation: string }).operation === operation,
    );

  beforeEach(async () => {
    executionMode = "claude-follower";
    status = "idle";
    terminalAttachments = true;
    terminalContextAvailable = true;
    await mkdir(join(dir, "worktree with spaces", "terminal cwd"), { recursive: true });
    workspacePath = await realpath(join(dir, "worktree with spaces"));
    terminalCwd = await realpath(join(workspacePath, "terminal cwd"));
    runtime.mockImplementation(async (input) => {
      const operation = (input as { operation: string }).operation;
      if (operation === "catalog")
        return { sessions: [{ id: "session", agent: "claude-code", workspace_id: "workspace" }] };
      if (operation === "context")
        return { available: terminalContextAvailable, executionMode, cwd: terminalCwd };
      const result = await runtimeHandler(input);
      if (operation === "capabilities") {
        const capabilities = result as { features: Record<string, { available: boolean }> };
        return {
          ...capabilities,
          features: {
            ...capabilities.features,
            attachments: { available: terminalAttachments },
          },
        };
      }
      return operation === "live" ? { ...(result as object), turnId: "turn" } : result;
    });
  });

  async function expectLinkedFile(line: string, name: string, bytes: Buffer | string) {
    const marker = `User attached file [${name}](`;
    expect(line.startsWith(marker)).toBe(true);
    expect(line.endsWith(")")).toBe(true);
    const file = fileURLToPath(line.slice(marker.length, -1));
    const fromTerminal = relative(terminalCwd, await realpath(file));
    expect(
      fromTerminal === ".." || fromTerminal.startsWith(`..${sep}`) || isAbsolute(fromTerminal),
    ).toBe(false);
    expect(await readFile(file)).toEqual(Buffer.from(bytes));
    expect(await readFile(join(dirname(file), ".gitignore"), "utf8")).toBe("*\n");
  }

  it("submits both files and screenshots as readable Markdown links under the terminal cwd", async () => {
    await pair({ attachments: true });
    expect(await http("/managed/capabilities?sessionId=session")).toMatchObject({
      status: 200,
      data: { features: { attachments: { available: true } } },
    });
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/0uoAAAAASUVORK5CYII=",
      "base64",
    );
    const note = await upload("note.txt", "appended notes");
    const screenshot = await upload("screenshot.png", png, "image/png");
    expect(note.status).toBe(201);
    expect(screenshot.status).toBe(201);
    for (const item of [note.data, screenshot.data]) expect(item).not.toHaveProperty("path");
    const body = {
      ...action("Review these"),
      attachmentIds: [note.data.id, screenshot.data.id],
      cwd: dir,
      input: [{ type: "claude-terminal-attachments", cwd: dir, text: "spoofed path" }],
    };
    expect((await http("/send", body)).status).toBe(200);
    expect(dispatches("send")).toHaveLength(1);
    const native = dispatches("send")[0][0] as {
      input: { type: string; cwd: string; text: string }[];
    };
    expect(native).not.toHaveProperty("text");
    expect(native.input).toEqual([
      { type: "claude-terminal-attachments", cwd: terminalCwd, text: expect.any(String) },
    ]);
    expect(native.input[0].text.startsWith("Review these\n\n")).toBe(true);
    const [, first, second, ...extra] = native.input[0].text.split("\n").filter(Boolean);
    expect(extra).toEqual([]);
    await expectLinkedFile(first, "note.txt", "appended notes");
    await expectLinkedFile(second, "screenshot.png", png);
    expect((await http("/send", body)).status).toBe(409);
    expect(dispatches("send")).toHaveLength(1);
  });

  it.each(["steer", "queue-add"])(
    "uses a workspace link for %s through the generic managed route",
    async (operation) => {
      status = "running";
      await pair({ advancedControl: true, attachments: true });
      const note = await upload("note.txt", "queued contents");
      expect(note.status).toBe(201);
      const response = await http("/managed/action", {
        ...action("Read this"),
        operation,
        attachmentIds: [note.data.id],
      });
      expect(response.status).toBe(200);
      expect(dispatches(operation)).toHaveLength(1);
      const dispatched = dispatches(operation)[0][0] as {
        input: { type: string; cwd: string; text: string }[];
      };
      expect(dispatched).not.toHaveProperty("text");
      expect(dispatched.input).toEqual([
        {
          type: "claude-terminal-attachments",
          cwd: terminalCwd,
          text: expect.stringMatching(/^Read this\n\nUser attached file /),
        },
      ]);
      await expectLinkedFile(
        dispatched.input[0].text.split("\n")[2],
        "note.txt",
        "queued contents",
      );
    },
  );

  it("refuses attachment upload and submission after the terminal reconnects without support", async () => {
    await pair({ attachments: true });
    const note = await upload("note.txt", "not staged");
    expect(note.status).toBe(201);
    const before = await readdir(terminalCwd);
    terminalAttachments = false;
    expect(await http("/managed/capabilities?sessionId=session")).toMatchObject({
      status: 200,
      data: { features: { attachments: { available: false } } },
    });
    expect(await upload("other.txt", "blocked")).toMatchObject({
      status: 409,
      data: { error: "attachments_unavailable" },
    });
    expect(await http("/send", { ...action(), attachmentIds: [note.data.id] })).toMatchObject({
      status: 409,
      data: { error: "attachments_unavailable", controlOutcome: "not-dispatched" },
    });
    expect(dispatches("send")).toHaveLength(0);
    expect(await readdir(terminalCwd)).toEqual(before);
  });

  it("keeps a paired device from staging another device's upload", async () => {
    await pair({ attachments: true });
    const note = await upload("private.txt", "bound to first device");
    expect(note.status).toBe(201);
    const before = await readdir(terminalCwd);
    cookie = "";
    const access = await http("/access");
    cookie = access.cookie!;
    csrf = access.data.csrfToken;
    await pair({ attachments: true });
    expect(await http("/send", { ...action(), attachmentIds: [note.data.id] })).toMatchObject({
      status: 404,
      data: { error: "attachment_not_found", controlOutcome: "not-dispatched" },
    });
    expect(dispatches("send")).toHaveLength(0);
    expect(await readdir(terminalCwd)).toEqual(before);
  });

  it.each([
    { scenario: "outside", status: 403, error: "workspace_not_authorized" },
    { scenario: "unavailable", status: 409, error: "attachments_unavailable" },
  ])(
    "refuses a changed $scenario terminal context before writing or dispatching",
    async ({ scenario, status, error }) => {
      await pair({ attachments: true });
      const note = await upload("note.txt", "must stay in upload storage");
      expect(note.status).toBe(201);
      const before = await readdir(terminalCwd);
      const originalCwd = terminalCwd;
      await mkdir(join(dir, "outside"));
      const outside = await realpath(join(dir, "outside"));
      if (scenario === "outside") terminalCwd = outside;
      else terminalContextAvailable = false;
      const response = await http("/send", { ...action(), attachmentIds: [note.data.id] });
      expect(response).toMatchObject({ status, data: { error, controlOutcome: "not-dispatched" } });
      expect(dispatches("send")).toHaveLength(0);
      expect(await readdir(originalCwd)).toEqual(before);
      expect(await readdir(outside)).toEqual([]);
    },
  );
});

it("requires active native turn before queueing an automatically consumed item", async () => {
  await pair({ advancedControl: true });
  status = "idle";
  expect((await http("/codex/queue-add", action())).data.error).toBe("queue_requires_running_turn");
});
it.each(["steer", "queue-add"])(
  "dispatches text-only %s with an empty attachment list without requiring upload permission",
  async (operation) => {
    await pair({ advancedControl: true });
    const result = await http(`/codex/${operation}`, { ...action(), attachmentIds: [] });
    expect(result.status).toBe(200);
    const calls = runtime.mock.calls.filter(
      ([p]) => (p as { operation: string }).operation === operation,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ operation, text: "append" });
    expect(calls[0][0]).not.toHaveProperty("input");
  },
);
it.each([
  { text: "", attachmentIds: [], error: "invalid_text" },
  { text: "append", attachmentIds: "not-an-array", error: "invalid_attachments" },
])("rejects malformed or empty queued input before dispatch: $error", async (input) => {
  await pair({ advancedControl: true });
  const result = await http("/codex/queue-add", {
    ...action(input.text),
    attachmentIds: input.attachmentIds,
  });
  expect(result.status).toBe(400);
  expect(result.data.error).toBe(input.error);
  expect(result.data.controlOutcome).toBe("not-dispatched");
  expect(
    runtime.mock.calls.some(([p]) => (p as { operation: string }).operation === "queue-add"),
  ).toBe(false);
});
it("rechecks browser revocation during native preflight", async () => {
  const device = await pair({ advancedControl: true });
  runtime.mockImplementationOnce(async () => {
    await service.request({ operation: "revoke", id: device });
    return { sessions: [{ id: "session", agent: "codex", workspace_id: "workspace" }] };
  });
  expect((await http("/codex/steer", action())).status).toBe(401);
  expect(runtime.mock.calls.some(([p]) => (p as { operation: string }).operation === "steer")).toBe(
    false,
  );
});
it("denies extended requests even through legacy approval decisions", async () => {
  await pair({ approve: true });
  runtime.mockImplementationOnce(async () => ({
    revision: 1,
    runtimeBootId: "runtime",
    executionMode: "codex-managed",
    workspaceId: "workspace",
    approvals: [
      {
        requestId: 7,
        turnId: "turn",
        supported: true,
        requiresExtendedApproval: true,
        availableDecisions: ["accept"],
      },
    ],
  }));
  const result = await http("/approve", { ...action(), approvalId: 7, decision: "accept" });
  expect(result.status).toBe(403);
  expect(result.data.error).toBe("permission_denied");
  expect(
    runtime.mock.calls.some(([p]) => (p as { operation: string }).operation === "approve"),
  ).toBe(false);
});
it("rejects arbitrary native approval payloads rather than forwarding JSON", async () => {
  await pair({ approve: true, extendedApproval: true });
  runtime.mockImplementationOnce(async () => ({
    revision: 1,
    runtimeBootId: "runtime",
    executionMode: "codex-managed",
    workspaceId: "workspace",
    approvals: [
      {
        requestId: 7,
        turnId: "turn",
        supported: true,
        requiresExtendedApproval: true,
        availableDecisions: [],
        decisionOptions: [
          { decision: { acceptWithExecpolicyAmendment: { execpolicyAmendment: ["ls"] } } },
        ],
      },
    ],
  }));
  const result = await http("/approve", {
    ...action(),
    approvalId: 7,
    nativeDecision: { acceptWithExecpolicyAmendment: { execpolicyAmendment: ["sh"] } },
  });
  expect(result.status).toBe(409);
  expect(result.data.error).toBe("approval_unavailable");
});
it("forwards an exact advertised native decision separately from the legacy string", async () => {
  await pair({ approve: true, extendedApproval: true });
  const decision = { acceptWithExecpolicyAmendment: { execpolicyAmendment: ["ls"] } };
  runtime.mockImplementationOnce(async () => ({
    revision: 1,
    runtimeBootId: "runtime",
    executionMode: "codex-managed",
    workspaceId: "workspace",
    approvals: [
      {
        requestId: 7,
        turnId: "turn",
        supported: true,
        requiresExtendedApproval: true,
        availableDecisions: [],
        decisionOptions: [{ decision }],
      },
    ],
  }));
  const result = await http("/approve", { ...action(), approvalId: 7, nativeDecision: decision });
  expect(result.status).toBe(200);
  expect(
    runtime.mock.calls.find(([p]) => (p as { operation: string }).operation === "approve")![0],
  ).toMatchObject({ decision: "native", nativeDecision: decision });
});

it("deletes with organize permission and takes the conversation's uploads with it", async () => {
  await pair({ organize: true, attachments: true });
  const upload = await http(
    "/attachments?sessionId=session&name=a.txt&mime=text%2Fplain",
    "bytes",
    true,
  );
  expect(upload.status).toBe(201);
  runtime.mockImplementation(async (input) =>
    (input as { operation: string }).operation === "delete"
      ? {
          accepted: true,
          completed: true,
          deleted: true,
          sessionId: "session",
          requestId: (input as { requestId: string }).requestId,
        }
      : runtimeHandler(input),
  );
  const result = await http("/managed/action", deletion());
  expect(result.status).toBe(200);
  expect(result.data).toMatchObject({ accepted: true, deleted: true });
  const dispatched = runtime.mock.calls.filter(
    ([p]) => (p as { operation: string }).operation === "delete",
  );
  expect(dispatched).toHaveLength(1);
  // Only the public fields reach the backend.
  expect(Object.keys(dispatched[0]![0] as object).sort()).toEqual([
    "deviceId",
    "expectedRevision",
    "experimentalEnabled",
    "operation",
    "requestId",
    "runtimeBootId",
    "sessionId",
  ]);
  expect((await http("/attachments?sessionId=session")).data.attachments).toEqual([]);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each(["rename", "timeout", "revoke"])("prepares delete outside admission: %s", async (event) => {
  await pair({ organize: true, attachments: true });
  status = "idle";
  const otherSession = "other-session";
  runtime.mockImplementation(async (input) => {
    const result = await runtimeHandler(input);
    if ((input as { operation: string }).operation !== "catalog") return result;
    const catalog = result as { sessions: Array<{ id: string }> };
    return { sessions: [...catalog.sessions, { ...catalog.sessions[0], id: otherSession }] };
  });

  const streaming = deferred();
  const finishUpload = deferred();
  async function* bytes() {
    streaming.resolve();
    await finishUpload.promise;
    yield Buffer.from("test");
  }
  const store = service.attachmentStore;
  const deviceId = (await http("/access")).data.device.id as string;
  const upload = store.upload(
    bytes(),
    { deviceId, sessionId: otherSession },
    "fixture.txt",
    "text/plain",
    () => {},
  );
  const capture = store.captureSessionRemoval.bind(store);
  const capturing = deferred();
  const captureSpy = vi
    .spyOn(store, "captureSessionRemoval")
    .mockImplementation((sessionId, signal) => {
      capturing.resolve();
      return capture(sessionId, signal);
    });
  await streaming.promise;
  const removing = http("/managed/action", deletion());
  try {
    await Promise.race([capturing.promise, removing]);
    expect(captureSpy.mock.calls[0]?.[0]).toBe("session");
    if (event === "rename") {
      const renamed = await http("/managed/action", {
        ...action(),
        operation: "rename",
        sessionId: otherSession,
        name: "Renamed",
      });
      expect(renamed).toMatchObject({ status: 200, data: { accepted: true } });
      expect(runtime).toHaveBeenCalledWith(
        expect.objectContaining({ operation: "rename", sessionId: otherSession }),
      );
    } else if (event === "timeout") {
      expect(await removing).toMatchObject({
        status: 409,
        data: { error: REMOTE_ERROR_CODES.operationBusy, controlOutcome: "not-dispatched" },
      });
    } else {
      await service.request({ operation: "revoke", id: deviceId });
    }
    expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "delete" }));
  } finally {
    finishUpload.resolve();
    await Promise.all([upload, removing]);
    captureSpy.mockRestore();
  }
  expect((await removing).status).toBe(event === "rename" ? 200 : event === "timeout" ? 409 : 401);
  expect(
    runtime.mock.calls.filter(([input]) => (input as { operation: string }).operation === "delete"),
  ).toHaveLength(event === "rename" ? 1 : 0);
  expect(await store.list(deviceId, otherSession)).toMatchObject([{ id: (await upload).id }]);
});

it("reports a timed-out duplicate as unknown once the original delete reaches the runtime", async () => {
  await pair({ organize: true, attachments: true });
  status = "idle";
  const captured = deferred();
  const dispatchOriginal = deferred();
  const dispatched = deferred();
  const finishDelete = deferred();
  const streaming = deferred();
  const finishUpload = deferred();
  const store = service.attachmentStore;
  const capture = store.captureSessionRemoval.bind(store);
  const captureSpy = vi
    .spyOn(store, "captureSessionRemoval")
    .mockImplementationOnce(async (...args) => {
      const snapshot = await capture(...args);
      captured.resolve();
      await dispatchOriginal.promise;
      return snapshot;
    });
  runtime.mockImplementation(async (input) => {
    if ((input as { operation: string }).operation === "delete") {
      dispatched.resolve();
      await finishDelete.promise;
    }
    return runtimeHandler(input);
  });
  async function* bytes() {
    streaming.resolve();
    await finishUpload.promise;
    yield Buffer.from("test");
  }
  const deviceId = (await http("/access")).data.device.id as string;
  const body = deletion();
  const original = http("/managed/action", body);
  let upload: Promise<unknown> | undefined;
  let duplicate: ReturnType<typeof http> | undefined;
  try {
    await Promise.race([captured.promise, original]);
    upload = store.upload(
      bytes(),
      { deviceId, sessionId: "other" },
      "other.txt",
      "text/plain",
      () => {},
    );
    await streaming.promise;
    const duplicateWaiting = deferred();
    captureSpy.mockImplementationOnce((...args) => {
      duplicateWaiting.resolve();
      return capture(...args);
    });
    duplicate = http("/managed/action", body);
    await Promise.race([duplicateWaiting.promise, duplicate]);
    expect(captureSpy).toHaveBeenCalledTimes(2);
    dispatchOriginal.resolve();
    await Promise.race([dispatched.promise, original]);
    expect(await duplicate).toMatchObject({
      status: 409,
      data: { error: REMOTE_ERROR_CODES.outcomeUnknown, controlOutcome: "unknown" },
    });
  } finally {
    dispatchOriginal.resolve();
    finishDelete.resolve();
    finishUpload.resolve();
    await Promise.all([original, upload, duplicate]);
    captureSpy.mockRestore();
  }
  expect((await original).status).toBe(200);
  expect(
    runtime.mock.calls.filter(([input]) => (input as { operation: string }).operation === "delete"),
  ).toHaveLength(1);
});

it("deletes with a damaged attachment index and leaves the uploads in place", async () => {
  await pair({ organize: true, attachments: true });
  status = "idle";
  const upload = await http(
    "/attachments?sessionId=session&name=kept.txt&mime=text%2Fplain",
    "bytes",
    true,
  );
  expect(upload.status).toBe(201);
  const index = join(dir, "attachments", "index.json");
  await writeFile(index, "{");

  expect(await http("/managed/action", deletion())).toMatchObject({
    status: 200,
    data: { accepted: true },
  });
  expect(
    runtime.mock.calls.filter(([input]) => (input as { operation: string }).operation === "delete"),
  ).toHaveLength(1);
  expect(await readFile(index, "utf8")).toBe("{");
  expect(await readFile(join(dir, "attachments", upload.data.id), "utf8")).toBe("bytes");
});

it.each(["receipt request", "background observation"])(
  "clears uploads on a delayed deletion confirmed through a %s",
  async (confirmation) => {
    await pair({ organize: true, attachments: true });
    const deviceId = (await http("/access")).data.device.id as string;
    const store = service.attachmentStore;
    async function* bytes() {
      yield Buffer.from("test");
    }
    const upload = (owner: string, sessionId: string) =>
      store.upload(bytes(), { deviceId: owner, sessionId }, "fixture.txt", "text/plain", () => {});
    const same = await upload(deviceId, "session");
    const fromAnotherDevice = await upload("other-phone", "session");
    const other = await upload(deviceId, "other-session");
    const pinned = randomUUID();
    const otherPinned = randomUUID();
    await store.inputForAgent(deviceId, "session", [same.id], "", "codex", pinned);
    await store.settle(deviceId, "session", pinned);
    // A deletion receipt does not resolve a pending dispatch from another device.
    const pending = await upload("shared-phone", "session");
    const pendingId = randomUUID();
    await store.inputForAgent("shared-phone", "session", [pending.id], "", "acp", pendingId);
    await store.inputForAgent(deviceId, "other-session", [other.id], "", "codex", otherPinned);
    const request = deletion("devin");
    const { requestId, sessionId } = request;
    const receipt = {
      found: true,
      requestId,
      sessionId,
      workspaceId: "workspace",
      operation: "delete",
      executionMode: "devin-print",
      runtimeBootId: "runtime",
      status: "accepted",
      completionObserved: true,
      ack: {
        accepted: true,
        completed: true,
        deleted: true,
        sessionId,
        requestId,
        runtimeBootId: "runtime",
        controlOutcome: "accepted",
      },
    };
    agent = "devin";
    executionMode = "devin-print";
    runtime.mockImplementation(async (input) =>
      (input as { operation: string }).operation === "delete"
        ? {
            ...receipt.ack,
            accepted: false,
            completed: false,
            deleted: false,
            controlOutcome: "unknown",
          }
        : runtimeHandler(input),
    );
    if (confirmation === "background observation")
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    expect((await http("/managed/action", request)).data).toMatchObject({
      controlOutcome: "unknown",
    });
    expect(service.receiptObservation.get(requestId)).toBeDefined();
    // The same native session ID can be restored before the deletion receipt arrives.
    const newUpload = await upload(deviceId, sessionId);
    const newRequestId = randomUUID();
    await store.inputForAgent(deviceId, sessionId, [newUpload.id], "", "codex", newRequestId);
    if (confirmation === "receipt request") {
      const url = `/requests/${requestId}`;
      for (const unconfirmed of [
        { ...receipt, status: "unknown" },
        { ...receipt, completionObserved: false },
        { ...receipt, operation: "rename" },
        { ...receipt, requestId: randomUUID() },
        { ...receipt, workspaceId: undefined },
        { ...receipt, ack: { ...receipt.ack, sessionId: "other-session" } },
        { ...receipt, ack: { ...receipt.ack, runtimeBootId: "previous-runtime" } },
        {
          ...receipt,
          runtimeBootId: "previous-runtime",
          ack: { ...receipt.ack, runtimeBootId: "previous-runtime" },
        },
        { ...receipt, ack: { ...receipt.ack, deleted: false } },
      ]) {
        receiptRequest.mockResolvedValueOnce(unconfirmed);
        expect((await http(url)).status).toBe(200);
        expect(await store.list(deviceId, sessionId)).toMatchObject([
          { id: same.id },
          { id: newUpload.id },
        ]);
      }
      receiptRequest.mockResolvedValueOnce({ ...receipt, workspaceId: "not-authorized" });
      expect((await http(url)).status).toBe(403);
      expect(await store.list(deviceId, sessionId)).toMatchObject([
        { id: same.id },
        { id: newUpload.id },
      ]);
      receiptRequest.mockResolvedValueOnce(receipt);
      expect(await http(url)).toMatchObject({ status: 200, data: receipt });
    } else {
      let stop = () => {};
      const finished = new Promise<void>((resolve) => {
        stop = service.onControlChanged((id) => {
          if (id === sessionId && !service.receiptObservation.get(requestId)) resolve();
        });
      });
      try {
        receiptRequest.mockResolvedValueOnce(receipt);
        await vi.advanceTimersByTimeAsync(5_000);
        await finished;
      } finally {
        stop();
        vi.useRealTimers();
      }
    }
    receiptRequest.mockResolvedValueOnce(receipt);
    expect(await http(`/requests/${requestId}`)).toMatchObject({ status: 200, data: receipt });
    expect(await store.list(deviceId, sessionId)).toMatchObject([{ id: newUpload.id }]);
    expect(await store.list("other-phone", sessionId)).toEqual([]);
    expect(await store.pendingRequests(sessionId)).toEqual([
      { deviceId: "shared-phone", requestId: pendingId },
      { deviceId, requestId: newRequestId },
    ]);
    expect(await readFile(join(dir, "attachments", pending.id), "utf8")).toBe("test");
    await expect(readFile(join(dir, "attachments", newUpload.id), "utf8")).resolves.toBe("test");
    for (const id of [same.id, fromAnotherDevice.id])
      await expect(readFile(join(dir, "attachments", id))).rejects.toMatchObject({
        code: "ENOENT",
      });
    expect(await store.list(deviceId, "other-session")).toMatchObject([{ id: other.id }]);
    expect(await store.pendingRequests("other-session")).toEqual([
      { deviceId, requestId: otherPinned },
    ]);
    await expect(readFile(join(dir, "attachments", other.id), "utf8")).resolves.toBe("test");

    await service.shutdown();
    service = createService();
    await service.initialize();
    const restoredAccess = (await http("/access")).data;
    expect(restoredAccess.bootId).not.toBe(bootId);
    expect(restoredAccess.device.id).toBe(deviceId);
    const restoredStore = service.attachmentStore;
    const restored = await restoredStore.upload(
      bytes(),
      { deviceId, sessionId },
      "restored.txt",
      "text/plain",
      () => {},
    );
    const restoredRequest = randomUUID();
    await restoredStore.inputForAgent(
      deviceId,
      sessionId,
      [restored.id],
      "",
      "codex",
      restoredRequest,
    );
    receiptRequest.mockResolvedValueOnce(receipt);
    expect(await http(`/requests/${requestId}`)).toMatchObject({ status: 200, data: receipt });
    expect(await restoredStore.list(deviceId, sessionId)).toMatchObject([
      { id: newUpload.id },
      { id: restored.id },
    ]);
    expect(await restoredStore.pendingRequests(sessionId)).toEqual([
      { deviceId: "shared-phone", requestId: pendingId },
      { deviceId, requestId: newRequestId },
      { deviceId, requestId: restoredRequest },
    ]);
    await expect(readFile(join(dir, "attachments", restored.id), "utf8")).resolves.toBe("test");
    expect(
      runtime.mock.calls.filter(
        ([input]) => (input as { operation: string }).operation === "delete",
      ),
    ).toHaveLength(1);
  },
);

it("keeps uploads when the backend did not delete", async () => {
  await pair({ organize: true, attachments: true });
  await http("/attachments?sessionId=session&name=a.txt&mime=text%2Fplain", "bytes", true);
  runtime.mockImplementation(async (input) =>
    (input as { operation: string }).operation === "delete"
      ? {
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "codex-owner-busy",
          requestId: (input as { requestId: string }).requestId,
        }
      : runtimeHandler(input),
  );
  const result = await http("/managed/action", deletion());
  expect(result.status).toBe(409);
  expect(result.data).toMatchObject({
    error: "codex-owner-busy",
    controlOutcome: "not-dispatched",
  });
  expect((await http("/attachments?sessionId=session")).data.attachments).toHaveLength(1);
});
it.each(["session-retiring", "host-queue-pending"])(
  "preserves a definite Codex release refusal with reason %s",
  async (reason) => {
    await pair({ manage: true });
    vi.spyOn(service.options, "managedRequest").mockImplementation(async (input) => {
      expect(input).toMatchObject({ operation: "release", sessionId: "session" });
      return {
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        reason,
        requestId: (input as { requestId: string }).requestId,
      };
    });
    const result = await http("/managed/release", {
      sessionId: "session",
      bootId,
      requestId: randomUUID(),
    });
    expect(result).toMatchObject({
      status: 409,
      data: { error: reason, controlOutcome: "not-dispatched" },
    });
  },
);
it("deletes a Claude session through the generic action with its public input hash", async () => {
  await pair({ organize: true });
  executionMode = "claude-managed";
  runtime.mockImplementation(async (input) =>
    (input as { operation: string }).operation === "delete"
      ? {
          accepted: true,
          completed: true,
          deleted: true,
          sessionId: "session",
          requestId: (input as { requestId: string }).requestId,
        }
      : runtimeHandler(input),
  );
  const result = await http("/managed/action", deletion("claude-code"));
  expect(result.status).toBe(200);
  const dispatched = runtime.mock.calls.find(
    ([p]) => (p as { operation: string }).operation === "delete",
  )![0] as Record<string, unknown>;
  expect(dispatched).toMatchObject({ operation: "delete", sessionId: "session" });
  expect(dispatched.publicInputHash).toMatch(/^[a-f0-9]{64}$/);
});
it("keeps delete behind organize permission", async () => {
  await pair({ manage: true });
  expect((await http("/managed/action", deletion())).status).toBe(403);
  expect(
    runtime.mock.calls.some(([p]) => (p as { operation: string }).operation === "delete"),
  ).toBe(false);
});
it.each([
  { agent: "codex", mode: "codex-managed", role: "lead", manage: false, sealed: true },
  { agent: "claude-code", mode: "claude-managed", role: "worker", manage: false, sealed: false },
  { agent: "codex", mode: "codex-managed", role: "worker", manage: true, sealed: true },
  { agent: "claude-code", mode: "claude-managed", role: "lead", manage: true, sealed: false },
] as const)("requires manage=$manage to delete a $agent $role with organize", async (testCase) => {
  agent = testCase.agent;
  executionMode = testCase.mode;
  role = testCase.role;
  status = "idle";
  if (testCase.sealed) await useCodexDeleteProof("protected");
  await pair({ organize: true, manage: testCase.manage });

  const capabilities = await http("/managed/capabilities?sessionId=session");
  if (testCase.sealed) finishCodexDeleteProof();
  expect(capabilities.status).toBe(200);
  expect(capabilities.data.features.delete).toEqual(
    testCase.manage ? { available: true } : { available: false, reason: "permission_denied" },
  );
  const result = await http("/managed/action", deletion(agent));
  expect(result.status).toBe(testCase.manage ? 200 : 403);
  expect(result.data).toMatchObject(
    testCase.manage
      ? { accepted: true }
      : { error: "permission_denied", controlOutcome: "not-dispatched" },
  );
  expect(
    runtime.mock.calls.filter(([p]) => (p as { operation: string }).operation === "delete"),
  ).toHaveLength(testCase.manage ? 1 : 0);
});

it("rechecks a session assigned after the delete capability was read", async () => {
  await pair({ organize: true });
  status = "idle";
  await useCodexDeleteProof("independent");
  const capabilities = await http("/codex/capabilities?sessionId=session");
  expect(capabilities.data.features.delete).toEqual({ available: true });
  finishCodexDeleteProof();

  runtime.mockImplementation(async (input) => {
    if ((input as { operation: string }).operation === "live") role = "worker";
    return runtimeHandler(input);
  });
  const result = await http("/managed/action", deletion());
  expect(result.status).toBe(403);
  expect(result.data).toMatchObject({
    error: "permission_denied",
    controlOutcome: "not-dispatched",
  });
  expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "delete" }));
});

it("rechecks the device grant after reading the delete target's role", async () => {
  const device = await pair({ organize: true });
  status = "idle";
  runtime.mockImplementation(async (input) => {
    if ((input as { assignmentScopeCheck?: boolean }).assignmentScopeCheck)
      await service.request({ operation: "revoke", id: device });
    return runtimeHandler(input);
  });
  expect((await http("/managed/action", deletion())).status).toBe(401);
  expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "delete" }));
});

it("requires manage when the host could not confirm a session's role", async () => {
  await useCodexDeleteProof("unverified");
  await pair({ organize: true });
  status = "idle";
  runtime.mockImplementation(async (input) => {
    const result = await runtimeHandler(input);
    return (input as { operation: string }).operation === "catalog"
      ? { ...(result as object), orchestrationUnavailable: true }
      : result;
  });
  const capabilities = await http("/managed/capabilities?sessionId=session");
  expect(capabilities.data.features.delete).toEqual({
    available: false,
    reason: "permission_denied",
  });
  finishCodexDeleteProof();
  const result = await http("/managed/action", deletion());
  expect(result.status).toBe(403);
  expect(result.data).toMatchObject({
    error: "permission_denied",
    controlOutcome: "not-dispatched",
  });
  expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "delete" }));
});

it("projects the same-ticket standalone decision on both paired capability routes", async () => {
  await pair({ organize: true });
  const inspect = vi.fn((_method: string, _input: unknown, result: unknown) => result);
  await useCodexDeleteProof("independent", inspect);
  for (const route of ["managed", "codex"]) {
    const result = await http(`/${route}/capabilities?sessionId=session`);
    expect(result).toMatchObject({
      status: 200,
      data: { features: { delete: { available: true } } },
    });
    expect(result.data).not.toHaveProperty("deleteProof");
  }
  expect(
    runtime.mock.calls.filter(
      ([input]) => (input as { operation: string }).operation === "catalog",
    ),
  ).toHaveLength(2);
  expect(inspect.mock.calls.filter(([method]) => method === READ_DELIVERY_READ)).toHaveLength(2);
  expect(inspect.mock.calls.filter(([method]) => method === READ_DELIVERY_PREPARE)).toHaveLength(2);
});

it("requires the original delete verdict on the scoped capability route without a catalog read", async () => {
  const id = await pair({ organize: true });
  // Scope and action flags are separate. Keep organize-only while granting registered scope.
  service.credentials.find(({ device }) => device.id === id)!.device.accessMode = "full";
  service.options.scopedSessionReads = async () => true;
  service.options.scopeRuntime = () => ({
    boot: "fixture-runtime",
    capabilities: [SESSION_SCOPE_PROOF_CAPABILITY, SESSION_SCOPE_HTTP_REFUSALS_CAPABILITY],
  });
  const check = vi.fn((_method: string, _input: unknown, result: unknown) => result);
  await useCodexDeleteProof("protected", check);
  for (const route of ["managed", "codex"]) {
    expect(await http(`/${route}/capabilities?sessionId=session`)).toMatchObject({
      status: 200,
      data: { features: { delete: { available: false, reason: "permission_denied" } } },
    });
  }
  expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "catalog" }));
  expect(check.mock.calls.filter(([method]) => method === READ_DELIVERY_PREPARE)).toHaveLength(2);
});

it("sends a restricted delete verdict without private proof over the paired socket", async () => {
  await pair({ organize: true });
  await useCodexDeleteProof("protected");
  const origin = `http://127.0.0.1:${port}`;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/web/v1/socket`, {
    headers: { Cookie: cookie, Origin: origin },
  });
  try {
    await once(socket, "open");
    const response = once(socket, "message");
    socket.send(
      JSON.stringify({
        id: "fixture-capabilities",
        path: "/managed/capabilities?sessionId=session",
        csrfToken: csrf,
        protocolVersion: 2,
      }),
    );
    const [bytes] = await response;
    const frame = JSON.parse(String(bytes));
    expect(frame).toMatchObject({
      status: 200,
      id: "fixture-capabilities",
      body: { features: { delete: { available: false, reason: "permission_denied" } } },
    });
    expect(frame.body).not.toHaveProperty("deleteProof");
  } finally {
    socket.terminate();
  }
});

it.each(["missing", "another candidate"] as const)(
  "refuses a standalone capability with %s delete evidence",
  async (fault) => {
    await pair({ organize: true });
    let prepared = false;
    await useCodexDeleteProof("independent", (method, _input, result) => {
      if (method === READ_DELIVERY_PREPARE) prepared = true;
      if (method !== READ_DELIVERY_READ) return result;
      const reply = result as ReadDeliveryReply<unknown>;
      const candidate = reply.candidate!;
      return {
        ...reply,
        candidate: {
          ...candidate,
          deleteProof:
            fault === "missing"
              ? undefined
              : {
                  candidateId: "another-read",
                  decision: "independent",
                },
        },
      };
    });
    expect(await http("/managed/capabilities?sessionId=session")).toMatchObject({
      status: 409,
      data: { error: "session-unavailable" },
    });
    expect(prepared).toBe(false);
  },
);

it("refuses capability delivery from a host without the private delete-proof version", async () => {
  await pair({ organize: true });
  await useCodexDeleteProof("independent", (method, _input, result) => {
    if (method !== READ_DELIVERY_READ) return result;
    const reply = result as ReadDeliveryReply<unknown>;
    const target = { ...reply.target, deleteProtection: undefined };
    return { ...reply, target, candidate: { ...reply.candidate, target } };
  });
  expect(await http("/codex/capabilities?sessionId=session")).toMatchObject({
    status: 409,
    data: { error: "session-unavailable" },
  });
});

it("keeps local desktop deletion of a Project Agent session available", async () => {
  role = "lead";
  status = "idle";
  const capabilities = await service.localRequest("/managed/capabilities?sessionId=session");
  expect(capabilities).toMatchObject({
    status: 200,
    body: { features: { delete: { available: true } } },
  });
  const result = await service.localRequest("/managed/action", deletion());
  expect(result.status).toBe(200);
  expect(runtime).toHaveBeenCalledWith(expect.objectContaining({ operation: "delete" }));
  expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ assignmentScopeCheck: true }));
});
it("allows a scoped managed resume without a handoff confirmation", async () => {
  await pair({ manage: true });
  const result = await http("/codex/resume", action());
  expect(result.status).toBe(200);
  const dispatched = runtime.mock.calls.find(
    ([p]) => (p as { operation: string }).operation === "resume",
  )![0];
  expect(dispatched).not.toHaveProperty("handoffConfirmed");
});
it("keeps explicit resume behind manage permission", async () => {
  await pair();
  expect((await http("/codex/resume", action())).status).toBe(403);
});
it("rejects follower resume even with manage permission", async () => {
  await pair({ manage: true });
  executionMode = "codex-follower";
  expect((await http("/codex/resume", action())).data.error).toBe("capability_unavailable");
  expect(
    runtime.mock.calls.some(([p]) => (p as { operation: string }).operation === "resume"),
  ).toBe(false);
});
it("dispatches an idle Codex send with only the existing send grant", async () => {
  await pair();
  status = "idle";
  expect((await http("/send", action())).status).toBe(200);
  const dispatched = runtime.mock.calls.find(
    ([p]) => (p as { operation: string }).operation === "send",
  )![0];
  expect(dispatched).toMatchObject({ expectedRevision: 1, runtimeBootId: "runtime" });
  expect(dispatched).not.toHaveProperty("handoffConfirmed");
});
it("hands a followed Codex session an uploaded image as a local file", async () => {
  await pair({ attachments: true });
  executionMode = "codex-follower";
  status = "idle";
  const upload = await http(
    "/attachments?sessionId=session&name=a.png&mime=image%2Fpng",
    "bytes",
    true,
  );
  expect(upload.status).toBe(201);
  const body = { ...action("look"), attachmentIds: [upload.data.id] };
  expect((await http("/send", body)).status).toBe(200);
  const dispatched = runtime.mock.calls.find(
    ([p]) => (p as { operation: string }).operation === "send",
  )![0] as Record<string, unknown>;
  expect(dispatched.input).toEqual([
    { type: "text", text: "look", text_elements: [] },
    { type: "localImage", path: expect.stringContaining(upload.data.id) },
  ]);
  expect(dispatched).not.toHaveProperty("text");
});
it.each([
  "codex-owner-busy",
  "codex-cli-version-too-old",
  "codex-cli-unavailable",
  "codex-cli-version-unavailable",
  "codex-owner-check-unavailable",
  "platform-unsupported",
])("preserves the scoped Codex send preflight reason %s", async (reason) => {
  await pair();
  runtime.mockImplementation(async (input) => {
    const result = await runtimeHandler(input);
    return (input as { operation: string }).operation === "live"
      ? { ...(result as object), sendEnabled: false, ownershipReason: reason }
      : result;
  });
  const result = await http("/send", action());
  expect(result.status).toBe(409);
  expect(result.data).toEqual({ error: reason, controlOutcome: "not-dispatched" });
  expect(runtime.mock.calls.some(([p]) => (p as { operation: string }).operation === "send")).toBe(
    false,
  );
});
describe.each(["desktop", "paired Web"] as const)(
  "%s Codex desktop follower refusal",
  (transport) => {
    const reason = REMOTE_ERROR_CODES.codexDesktopIpcUnavailable;

    async function send() {
      if (transport === "desktop") return service.localRequest("/send", action());
      const result = await http("/send", action());
      return { status: result.status, body: result.data };
    }

    beforeEach(async () => {
      status = "idle";
      if (transport === "paired Web") await pair();
    });

    it("adds an IPC diagnostic to the existing send admission error", async () => {
      runtime.mockImplementation(async (input) => {
        const result = await runtimeHandler(input);
        return (input as { operation: string }).operation === "live"
          ? {
              ...(result as object),
              sendEnabled: false,
              ownershipReason: REMOTE_ERROR_CODES.codexOwnerBusy,
              reason,
            }
          : result;
      });

      expect(await send()).toEqual({
        status: 409,
        body: {
          error: REMOTE_ERROR_CODES.codexOwnerBusy,
          reason,
          controlOutcome: "not-dispatched",
        },
      });
      expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "send" }));
    });

    it.each([
      {
        name: "a matching",
        definite: true,
        status: 409,
        body: {
          error: REMOTE_ERROR_CODES.controlPreflightRejected,
          reason,
          controlOutcome: "not-dispatched",
        },
      },
      {
        name: "a mismatched",
        definite: false,
        status: 502,
        body: { error: REMOTE_ERROR_CODES.outcomeUnknown, controlOutcome: "unknown" },
      },
    ])("projects the reason only for $name runtime receipt", async ({ definite, status, body }) => {
      runtime.mockImplementation(async (input) => {
        const params = input as { operation: string; requestId?: string };
        if (params.operation !== "send") return runtimeHandler(input);
        return {
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          requestId: definite ? params.requestId : "other-request",
          runtimeBootId: "runtime",
          reason,
        };
      });

      expect(await send()).toEqual({ status, body });
    });
  },
);
it("preserves a correlated writer-lock rejection and clears only its unknown fence", async () => {
  await pair();
  runtime.mockImplementation(async (input) => {
    const p = input as { operation: string; requestId?: string };
    return p.operation === "send"
      ? {
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          requestId: p.requestId,
          runtimeBootId: "runtime",
          reason: "codex-owner-busy",
        }
      : runtimeHandler(input);
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await http("/send", action());
    expect(result.status).toBe(409);
    expect(result.data).toEqual({ error: "codex-owner-busy", controlOutcome: "not-dispatched" });
  }
});
it("keeps an uncorrelated writer-lock result uncertain", async () => {
  await pair();
  runtime.mockImplementation(async (input) =>
    (input as { operation: string }).operation === "send"
      ? {
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          requestId: "different-request",
          runtimeBootId: "runtime",
          reason: "codex-owner-busy",
        }
      : runtimeHandler(input),
  );
  const result = await http("/send", action());
  expect(result.status).toBe(502);
  expect(result.data).toEqual({ error: "outcome_unknown", controlOutcome: "unknown" });
});
it.each([
  "unsupported-model",
  "unsupported-effort",
  "native-policy-unconfirmed",
  "native-policy-sandbox-network-mismatch",
])("preserves the concrete Codex send rejection over HTTP: %s", async (reason) => {
  await pair();
  status = "idle";
  runtime.mockImplementation(async (input) => {
    const p = input as { operation: string; requestId?: string };
    return p.operation === "send"
      ? {
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          requestId: p.requestId,
          runtimeBootId: "runtime",
          error: reason,
        }
      : runtimeHandler(input);
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await http("/send", action());
    expect(result.status).toBe(409);
    expect(result.data).toEqual({ error: reason, controlOutcome: "not-dispatched" });
  }
});
it.each(["native-model-unconfirmed", "native-effort-unconfirmed"])(
  "preserves a pre-fork settings rejection over HTTP: %s",
  async (reason) => {
    await pair({ manage: true, advancedControl: true, organize: true });
    status = "idle";
    runtime.mockImplementation(async (input) => {
      const p = input as { operation: string; requestId?: string };
      return p.operation === "fork"
        ? {
            accepted: false,
            completed: false,
            controlOutcome: "not-dispatched",
            requestId: p.requestId,
            runtimeBootId: "runtime",
            reason,
          }
        : runtimeHandler(input);
    });
    const result = await http("/codex/fork", action());
    expect(result.status).toBe(409);
    expect(result.data).toEqual({ error: reason, controlOutcome: "not-dispatched" });
  },
);
it.each(["request", "runtime", "unknown"])(
  "keeps a model rejection uncertain without matching %s proof",
  async (variant) => {
    await pair();
    status = "idle";
    runtime.mockImplementation(async (input) => {
      const p = input as { operation: string; requestId?: string };
      return p.operation === "send"
        ? {
            accepted: false,
            completed: false,
            controlOutcome: variant === "unknown" ? "unknown" : "not-dispatched",
            requestId: variant === "request" ? "different-request" : p.requestId,
            runtimeBootId: variant === "runtime" ? "different-runtime" : "runtime",
            reason: "unsupported-model",
          }
        : runtimeHandler(input);
    });
    const result = await http("/send", action());
    expect(result.status).toBe(502);
    expect(result.data).toEqual({ error: "outcome_unknown", controlOutcome: "unknown" });
  },
);
it("does not expose arbitrary Codex runtime errors as public HTTP reasons", async () => {
  await pair();
  status = "idle";
  runtime.mockImplementation(async (input) => {
    const p = input as { operation: string; requestId?: string };
    return p.operation === "send"
      ? {
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          requestId: p.requestId,
          runtimeBootId: "runtime",
          reason: "native-policy-sandbox-network-mismatch: private diagnostic",
        }
      : runtimeHandler(input);
  });
  const result = await http("/send", action());
  expect(result.data).toEqual({
    error: "control_preflight_rejected",
    controlOutcome: "not-dispatched",
  });
});
it("does not silently discard original queue attachments on text edits", async () => {
  await pair({ advancedControl: true });
  const result = await http("/codex/queue-update", {
    ...action(),
    queuedSubmissionId: "q",
    text: "Edited",
  });
  expect(result.data.error).toBe("queue_attachments_edit_unsupported");
  expect(result.data.controlOutcome).toBe("not-dispatched");
  expect(
    runtime.mock.calls.some(([p]) => (p as { operation: string }).operation === "queue-update"),
  ).toBe(false);
});

it("allows settings-only devices to read models without revealing managed workspace choices", async () => {
  await pair({ settings: true });
  const result = await http("/managed/options");
  expect(result.status).toBe(200);
  expect(result.data.models).toEqual([{ id: "model", efforts: ["high"] }]);
  expect(result.data.workspaces).toEqual([]);
});
it("reports oversized native queues instead of silently hiding later entries", async () => {
  await pair({ advancedControl: true });
  runtime.mockImplementationOnce(async () => ({
    sessions: [{ id: "session", agent: "codex", workspace_id: "workspace" }],
  }));
  runtime.mockImplementationOnce(async () => ({
    data: [],
    complete: false,
    reason: "queue-too-large",
  }));
  expect((await http("/codex/queue?sessionId=session")).data.error).toBe("queue_too_large");
});
it("dispatches send for a followed Codex session in an allowed workspace", async () => {
  await pair();
  executionMode = "codex-follower";
  expect((await http("/send", action())).status).toBe(200);
  expect(runtime.mock.calls.some(([p]) => (p as { operation: string }).operation === "send")).toBe(
    true,
  );
});
it("rejects send for a followed Codex session in an unauthorized workspace", async () => {
  await pair();
  executionMode = "codex-follower";
  runtime.mockImplementation(async (input) => {
    const result = await runtimeHandler(input);
    return (input as { operation: string }).operation === "live"
      ? { ...(result as object), workspaceId: "outside" }
      : result;
  });
  const result = await http("/send", action());
  expect(result.status).toBe(403);
  expect(result.data.error).toBe("provider_control_not_allowed");
  expect(runtime.mock.calls.some(([p]) => (p as { operation: string }).operation === "send")).toBe(
    false,
  );
});
// AgentKib runs these sessions itself; a device controls them only in its workspaces, also when
// it knows the ID of a session elsewhere.
describe.each([
  ["Devin", "devin-print"],
  ["Antigravity", "acp-managed"],
])("%s sessions", (_agent, mode) => {
  const outside = (workspaceId: unknown) =>
    runtime.mockImplementation(async (input) => {
      const result = await runtimeHandler(input);
      return (input as { operation: string }).operation === "live"
        ? { ...(result as object), workspaceId }
        : result;
    });
  const dispatched = (operation: string) =>
    runtime.mock.calls.some(([p]) => (p as { operation: string }).operation === operation);

  it("dispatches send in an allowed workspace", async () => {
    await pair();
    executionMode = mode;
    expect((await http("/send", action())).status).toBe(200);
    expect(dispatched("send")).toBe(true);
  });

  it("stages a device-owned upload as an input for the ACP provider", async () => {
    await pair({ attachments: true });
    executionMode = mode;
    const file = await http(
      "/attachments?sessionId=session&name=note.txt&mime=text%2Fplain",
      "notes",
      true,
    );
    expect(file.status).toBe(201);
    expect(file.data).not.toHaveProperty("path");

    expect((await http("/send", { ...action(""), attachmentIds: [file.data.id] })).status).toBe(
      200,
    );
    const dispatched = runtime.mock.calls.find(
      ([p]) => (p as { operation: string }).operation === "send",
    )?.[0];
    expect(dispatched).toMatchObject({
      input: [
        {
          type: "acpAttachment",
          id: file.data.id,
          name: "note.txt",
          mime: "text/plain",
          version: file.data.version,
        },
      ],
    });
  });

  it.each(["/send", "/stop"])("refuses %s outside the device's workspaces", async (path) => {
    await pair();
    executionMode = mode;
    outside("outside");
    const result = await http(path, action());
    expect(result.status).toBe(403);
    expect(result.data.error).toBe("provider_control_not_allowed");
    expect(dispatched(path.slice(1))).toBe(false);
  });

  it("refuses send when the live state names no workspace", async () => {
    await pair();
    executionMode = mode;
    outside(undefined);
    const result = await http("/send", action());
    expect(result.status).toBe(403);
    expect(dispatched("send")).toBe(false);
  });

  it("shows its controls disabled outside the device's workspaces", async () => {
    await pair();
    executionMode = mode;
    outside("outside");
    const live = await http("/live?sessionId=session");
    expect(live.status).toBe(200);
    expect(live.data).toMatchObject({ sendEnabled: false, stopEnabled: false });
  });
});
// The phone and the browsers turn the continue after a Devin usage limit off and on through the
// generic action, as for Codex; it takes no more than sending.
describe("Devin's usage-limit choices", () => {
  const withChoices = () =>
    runtime.mockImplementation(async (input) => {
      const result = await runtimeHandler(input);
      return (input as { operation: string }).operation === "capabilities"
        ? {
            ...(result as { features: object }),
            features: {
              ...(result as { features: object }).features,
              "usage-limit-cancel": { available: true },
              "usage-limit-continue": { available: true },
            },
          }
        : result;
    });
  const request = (operation: string) => ({ ...deletion(), operation, agent: "devin" });

  it.each(["usage-limit-cancel", "usage-limit-continue"])(
    "dispatches %s with the send permission",
    async (operation) => {
      await pair();
      executionMode = "devin-print";
      withChoices();
      const result = await http("/managed/action", request(operation));
      expect(result.status).toBe(200);
      const dispatched = runtime.mock.calls.find(
        ([p]) => (p as { operation: string }).operation === operation,
      )![0];
      expect(dispatched).toMatchObject({ operation, sessionId: "session", expectedRevision: 1 });
    },
  );

  it("refuses them to a device that cannot send", async () => {
    await pair({ send: false });
    executionMode = "devin-print";
    withChoices();
    expect((await http("/managed/action", request("usage-limit-continue"))).status).toBe(403);
    expect(
      runtime.mock.calls.some(
        ([p]) => (p as { operation: string }).operation === "usage-limit-continue",
      ),
    ).toBe(false);
  });

  it("allows registered Devin rename and refuses unregistered archive", async () => {
    await pair({ organize: true });
    executionMode = "devin-print";
    runtime.mockImplementation(async (input) => {
      const result = await runtimeHandler(input);
      return (input as { operation: string }).operation === "capabilities"
        ? {
            ...(result as { features: object }),
            features: { rename: { available: true }, archive: { available: true } },
          }
        : result;
    });
    const renamed = await http("/managed/action", {
      ...request("rename"),
      name: "New name",
    });
    expect(renamed.status).toBe(200);
    expect(
      runtime.mock.calls.filter(([p]) => (p as { operation: string }).operation === "rename"),
    ).toHaveLength(1);
    expect((await http("/managed/action", request("archive"))).status).toBe(409);
    expect(
      runtime.mock.calls.some(([p]) => (p as { operation: string }).operation === "archive"),
    ).toBe(false);
  });
});

it.each([
  ["devin", "devin-print"],
  ["antigravity", "acp-managed"],
])("preserves a bound %s queue refusal without reapplying it", async (agent, mode) => {
  await pair({ advancedControl: true });
  executionMode = mode;
  let receipt: Record<string, unknown> | undefined;
  runtime.mockImplementation(async (input) => {
    const params = input as Record<string, unknown>;
    if (params.operation !== "queue-add") return runtimeHandler(input);
    const ack = {
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: REMOTE_ERROR_CODES.queueLimit,
      requestId: params.requestId,
      sessionId: params.sessionId,
      runtimeBootId: params.runtimeBootId,
    };
    receipt = {
      found: true,
      requestId: params.requestId,
      sessionId: params.sessionId,
      runtimeBootId: params.runtimeBootId,
      executionMode: mode,
      operation: params.operation,
      publicInputHash: params.publicInputHash,
      status: "not-dispatched",
      ack,
    };
    return ack;
  });
  const { turnId: _turn, ...body } = { ...action(), agent, operation: "queue-add" };
  const first = await http("/managed/action", body);
  expect(first.status).toBe(500);
  expect(first.data).toEqual({
    error: REMOTE_ERROR_CODES.requestFailed,
    reason: REMOTE_ERROR_CODES.queueLimit,
    controlOutcome: "not-dispatched",
  });
  expect(receipt?.publicInputHash).toMatch(/^[a-f0-9]{64}$/);
  receiptRequest.mockResolvedValueOnce(receipt);
  const replay = await http("/managed/action", body);
  expect(replay.status).toBe(409);
  expect(replay.data).toEqual({
    error: REMOTE_ERROR_CODES.controlPreflightRejected,
    reason: REMOTE_ERROR_CODES.queueLimit,
    controlOutcome: "not-dispatched",
  });
  receiptRequest.mockResolvedValueOnce(receipt);
  const changed = await http("/managed/action", { ...body, text: "Different" });
  expect(changed.data.error).toBe(REMOTE_ERROR_CODES.requestIdConflict);
  expect(changed.data).not.toHaveProperty("reason");
  receiptRequest.mockResolvedValueOnce({ ...receipt, status: "unknown" });
  const unknown = await http("/managed/action", body);
  expect(unknown.data).toEqual({
    error: REMOTE_ERROR_CODES.outcomeUnknown,
    controlOutcome: "unknown",
  });
  receiptRequest.mockResolvedValueOnce({ ...receipt, runtimeBootId: "other-runtime" });
  const unbound = await http("/managed/action", body);
  expect(unbound.data).toEqual({
    error: REMOTE_ERROR_CODES.controlPreflightRejected,
    controlOutcome: "not-dispatched",
  });
  expect(
    runtime.mock.calls.filter(
      ([input]) => (input as { operation: string }).operation === "queue-add",
    ),
  ).toHaveLength(1);
});

it("keeps an uncorrelated serial queue response uncertain", async () => {
  await pair({ advancedControl: true });
  executionMode = "devin-print";
  runtime.mockImplementation(async (input) => {
    const params = input as Record<string, unknown>;
    return params.operation === "queue-add"
      ? {
          accepted: false,
          completed: false,
          controlOutcome: "not-dispatched",
          reason: REMOTE_ERROR_CODES.queueLimit,
          requestId: params.requestId,
          sessionId: params.sessionId,
          runtimeBootId: "different-runtime",
        }
      : runtimeHandler(input);
  });
  const { turnId: _turn, ...body } = { ...action(), agent: "devin", operation: "queue-add" };
  const result = await http("/managed/action", body);
  expect(result.status).toBe(502);
  expect(result.data).toEqual({
    error: REMOTE_ERROR_CODES.outcomeUnknown,
    controlOutcome: "unknown",
  });
});
it("projects follower capabilities like managed ones", async () => {
  await pair();
  executionMode = "codex-follower";
  const capabilities = await http("/codex/capabilities?sessionId=session");
  expect(capabilities.data.executionMode).toBe("codex-follower");
  expect(capabilities.data.features.send).toEqual({ available: true });
});
it("allows fork and verified rename for a followed Codex session while denying archive and delete", async () => {
  await pair({ manage: true, advancedControl: true, organize: true });
  executionMode = "codex-follower";
  status = "idle";
  expect((await http("/codex/fork", action())).status).toBe(200);
  expect(await http("/managed/capabilities?sessionId=session")).toMatchObject({
    status: 200,
    data: { features: { rename: { available: true } } },
  });
  for (const route of ["/managed/action", "/codex/rename"]) {
    const command = { ...action(), operation: "rename", name: "Follower title" };
    expect(await http(route, command)).toMatchObject({
      status: 200,
      data: { accepted: true, requestId: command.requestId },
    });
    expect(runtime).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "rename",
        sessionId: "session",
        name: command.name,
        requestId: command.requestId,
        expectedRevision: 1,
        runtimeBootId: "runtime",
      }),
    );
  }
  const command = { ...action(), operation: "rename", name: "Desktop follower title" };
  expect(await service.localRequest("/managed/action", command)).toMatchObject({
    status: 200,
    body: { accepted: true, requestId: command.requestId },
  });
  // The validator denies native writes even if a provider advertises these features.
  runtime.mockImplementation(async (input) =>
    (input as { operation: string }).operation === "capabilities"
      ? {
          executionMode,
          features: {
            archive: { available: true },
            unarchive: { available: true },
            delete: { available: true },
          },
        }
      : runtimeHandler(input),
  );
  for (const operation of ["archive", "unarchive", "delete"]) {
    expect(await http("/managed/action", { ...deletion(), operation })).toMatchObject({
      status: 409,
      data: { error: "capability_unavailable" },
    });
    expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation }));
  }
});

it.each([
  { organize: false, available: true, refusal: 403 },
  { organize: true, available: false, refusal: 409 },
])(
  "refuses a followed rename with organize=$organize and available=$available",
  async (testCase) => {
    await pair({ organize: testCase.organize });
    executionMode = "codex-follower";
    if (testCase.organize) await useCodexDeleteProof("unverified");
    runtime.mockImplementation(async (input) =>
      (input as { operation: string }).operation === "capabilities"
        ? {
            sessionId: "session",
            executionMode,
            features: { rename: { available: testCase.available } },
          }
        : runtimeHandler(input),
    );
    expect(await http("/managed/capabilities?sessionId=session")).toMatchObject({
      status: 200,
      data: { features: { rename: { available: false } } },
    });
    if (testCase.organize) finishCodexDeleteProof();
    for (const route of ["/managed/action", "/codex/rename"])
      expect(
        await http(route, { ...action(), operation: "rename", name: "Follower title" }),
      ).toMatchObject({ status: testCase.refusal });
    expect(
      runtime.mock.calls.some(([p]) => (p as { operation: string }).operation === "rename"),
    ).toBe(false);
  },
);

it.each([
  [true, true],
  [true, false],
  [false, true],
  [false, false],
])(
  "keeps paused=%s and requiresResume=%s independent on the legacy route",
  async (paused, requiresResume) => {
    await pair({ advancedControl: true });
    runtime.mockImplementation(async (input) => {
      if ((input as { operation?: string }).operation === "queue-list")
        return {
          paused,
          requiresResume,
          data: [{ id: "q", input: [{ type: "text", text: "Still waiting" }] }],
        };
      return runtimeHandler(input);
    });
    const client = new WebClient();
    vi.spyOn(client, "request").mockImplementation(async (path) => {
      const result = await http(`/${path}`);
      expect(result.status).toBe(200);
      return result.data;
    });
    const expected: SessionQueue = {
      sessionId: "session",
      ...(paused && { paused: true }),
      ...(requiresResume && { requiresResume: true }),
      data: [{ id: "q", text: "Still waiting", hasAttachments: false }],
    };
    expect(await client.sessionQueue("session", "codex")).toEqual(expected);
    expect(await service.localRequest("/codex/queue?sessionId=session")).toEqual({
      status: 200,
      body: expected,
    });
  },
);
