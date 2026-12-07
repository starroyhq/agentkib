// @vitest-environment node
import {
  validateEmbeddedControl,
  type HostControlValidationCall,
} from "@agentkib/backend/session-control-validation";
import { controlDeliveryTrace } from "@agentkib/backend/control-delivery-trace";
import type { LocalRuntimeTraceEvent } from "@agentkib/backend/local-runtime-trace";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, request, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approveLegacyBrowser } from "./legacy-pairing-fixture";
import { CLAUDE_SEND_ADMISSION_PHASES } from "./claude-dispatch";
import type { AdmissionArbiter } from "./admission-arbiter";
import { REMOTE_CAPABILITIES, REMOTE_FEATURE_VERSIONS } from "@agentkib/runtime-protocol";
import {
  createWebControlState,
  HOSTED_ORIGIN,
  WebAccessService,
  type HostSessionRequest,
} from "./service";

const providers = [
  { agent: "codex", executionMode: "codex-managed", needsSend: false },
  { agent: "claude-code", executionMode: "claude-managed", needsSend: false },
  { agent: "deepseek-harness", executionMode: "dsh-follower", needsSend: false },
  { agent: "devin", executionMode: "devin-print", needsSend: true },
  { agent: "antigravity", executionMode: "acp-managed", needsSend: true },
] as const;
const lanAddress = "192.168.20.10";
const claudeQueueAppendScope = "a".repeat(64);
type ProviderCase = (typeof providers)[number];
type ResponseBody = {
  bootId?: string;
  csrfToken?: string;
  bearerToken?: string;
  pending?: { id: string };
  [key: string]: unknown;
};

const fixtures: (() => Promise<void>)[] = [];
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function observeAdmission(
  arbiter: AdmissionArbiter,
  matches: (input: Parameters<AdmissionArbiter["acquireUser"]>[0]) => boolean,
) {
  const entered = deferred();
  const settled = deferred();
  const acquire = arbiter.acquireUser.bind(arbiter);
  const spy = vi.spyOn(arbiter, "acquireUser").mockImplementation((input) => {
    const result = acquire(input);
    if (matches(input)) {
      entered.resolve();
      void result.then(settled.resolve);
    }
    return result;
  });
  return { entered: entered.promise, settled: settled.promise, restore: () => spy.mockRestore() };
}
afterEach(async () => {
  try {
    for (const cleanup of fixtures.splice(0).reverse()) await cleanup();
  } finally {
    vi.restoreAllMocks();
  }
});

async function fixture({
  lan = false,
  elevatedCodexPolicy = false,
  codexFollowerMode = false,
  verifiedClaudeManaged = true,
  claudeFollowerMode = false,
  claudeLive,
  antigravitySettings,
  onSettingsRead,
  onAcpCapabilityRead,
  onSendWait,
  onDispatch,
  claudeQueueRefusal,
  traceRequest,
}: {
  lan?: boolean;
  elevatedCodexPolicy?: boolean;
  codexFollowerMode?: boolean;
  verifiedClaudeManaged?: boolean;
  claudeFollowerMode?: boolean;
  claudeLive?: {
    workspaceId?: string;
    status?: string;
    executionLocation?: "agentkib" | "external" | null;
    ownershipReason?: string | null;
    queueAppendScope?: string;
    revision?: number;
    sendAdmissionVersion?: number;
    sendClaimSequence?: number;
    stopEnabled?: boolean;
    turnId?: string;
  };
  antigravitySettings?: Record<string, unknown>;
  onSettingsRead?: () => Promise<void>;
  onAcpCapabilityRead?: () => Promise<void>;
  onSendWait?: (input: HostSessionRequest["host"]["request"]) => Promise<void>;
  onDispatch?: (input: HostSessionRequest["host"]["request"]) => Promise<void> | undefined;
  claudeQueueRefusal?: "correlated" | "wrong-runtime";
  traceRequest?: (event: LocalRuntimeTraceEvent) => void;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "agentkib-admission-"));
  fixtures.push(() => rm(root, { recursive: true, force: true }));
  const workspaces = await Promise.all(
    ["allowed", "other"].map(async (id) => {
      const path = join(root, id);
      await mkdir(path);
      return { id, name: id, path };
    }),
  );
  const sessions = providers.flatMap(({ agent, executionMode }) =>
    workspaces.map(({ id }) => ({
      id: `${agent}:${id}`,
      workspace_id: id,
      agent,
      executionMode:
        codexFollowerMode && agent === "codex"
          ? "codex-follower"
          : claudeFollowerMode && executionMode === "claude-managed"
            ? "claude-follower"
            : executionMode,
    })),
  );
  const hostDispatches: HostSessionRequest["host"][] = [];
  let settingsReads = 0;
  let acpCapabilityReads = 0;
  const queues = new Map<string, Record<string, unknown>[]>();
  const queueReads: Record<string, unknown>[] = [];
  const queueReceipts = new Map<
    string,
    { deviceId: string; sessionId: string; workspaceId: string; ownerWaitOnly?: true }
  >();
  const sharedControl = createWebControlState();
  const service = new WebAccessService({
    ...(lan ? { mode: "lan", addresses: () => [{ name: "fixture", address: lanAddress }] } : {}),
    dataDir: root,
    staticDir: root,
    sharedControl,
    traceRequest,
    ...(onSendWait && {
      scopeRuntime: () => ({
        boot: "fixture-runtime",
        capabilities: [CLAUDE_SEND_ADMISSION_PHASES],
      }),
    }),
    supportsCatalogScope: true,
    workspaceRequest: async () => workspaces,
    verifiedCodex: true,
    verifiedClaudeManaged,
    verifiedDshFollower: true,
    verifiedDevinManaged: true,
    verifiedAntigravityManaged: true,
    receiptRequest: async ({ requestId, deviceId }) => {
      const receipt = queueReceipts.get(requestId);
      if (!receipt || receipt.deviceId !== deviceId) return { found: false, requestId };
      return {
        found: true,
        requestId,
        sessionId: receipt.sessionId,
        workspaceId: receipt.workspaceId,
        operation: "queue-delete",
        executionMode: "codex-managed",
        status: "accepted",
        completionObserved: false,
        ack: { accepted: true, requestId, ownerWaitOnly: receipt.ownerWaitOnly },
      };
    },
    sessionRequest: async ({ host }) => {
      const input = host.request;
      if (host.claudeSendPhase === "wait") {
        await onSendWait?.(input);
        return { ready: true, grant: "0:0" };
      }
      if (input.operation === "catalog") return { sessions, workspaces };
      if (input.operation === "catalog-scope")
        return { handled: true, session: sessions.find(({ id }) => id === input.sessionId) };
      if (input.operation === "background-tasks") return { enabled: false };
      if (input.operation === "provider-validate-control")
        return validateEmbeddedControl(input.call as HostControlValidationCall);
      const session = sessions.find(({ id }) => id === input.sessionId);
      if (!session) throw new Error("unknown-fixture-session");
      if (input.operation === "events")
        return { events: [{ id: "fixture-event", kind: "user-message", content: "Fixture" }] };
      if (input.operation === "settings-state") {
        if (session.executionMode === "acp-managed" && antigravitySettings) {
          settingsReads++;
          await onSettingsRead?.();
          return antigravitySettings;
        }
        return { current: { model: "fixture-model" } };
      }
      if (input.operation === "usage") return {};
      if (input.operation === "read-state") return { version: "fixture-version" };
      if (input.operation === "read-state-update") return { version: "fixture-updated" };
      if (input.operation === "capabilities") {
        if (session.executionMode === "acp-managed") {
          acpCapabilityReads++;
          await onAcpCapabilityRead?.();
        }
        return {
          executionMode: session.executionMode,
          features: {
            "queue-add": { available: true },
            compact: { available: true },
            ...(antigravitySettings &&
              session.executionMode === "acp-managed" && {
                settings: { available: true },
              }),
            ...(queues.has(session.id) && {
              "queue-list": { available: true },
              "queue-delete": { available: true },
            }),
          },
          ...(queues.has(session.id) && { ownerWaitQueue: true }),
        };
      }
      if (input.operation === "queue-list") {
        queueReads.push(input);
        return { data: queues.get(session.id) ?? [] };
      }
      if (input.operation === "live")
        return {
          sessionId: session.id,
          workspaceId: session.workspace_id,
          executionMode: session.executionMode,
          runtimeBootId: "fixture-runtime",
          revision: 4,
          status: "idle",
          sendEnabled: true,
          ...(session.executionMode === "claude-managed" && {
            executionLocation: "agentkib",
            ownershipReason: null,
            queueAppendScope: claudeQueueAppendScope,
            ...claudeLive,
          }),
        };
      if (
        !["queue-add", "queue-delete", "send", "stop", "compact", "settings"].includes(
          String(input.operation),
        )
      )
        throw new Error("unexpected-fixture-operation");
      hostDispatches.push(host);
      await onDispatch?.(input);
      if (
        session.executionMode === "claude-managed" &&
        input.operation === "queue-add" &&
        claudeQueueRefusal
      )
        return {
          accepted: false,
          completed: false,
          requestId: input.requestId,
          sessionId: session.id,
          runtimeBootId:
            claudeQueueRefusal === "correlated" ? input.runtimeBootId : "other-runtime",
          controlOutcome: "not-dispatched",
          reason: "stale-Claude-revision",
        };
      if (
        elevatedCodexPolicy &&
        session.agent === "codex" &&
        "restrictCodexNativePolicy" in host &&
        host.restrictCodexNativePolicy === true
      )
        return {
          accepted: false,
          completed: false,
          requestId: input.requestId,
          sessionId: session.id,
          runtimeBootId: input.runtimeBootId,
          controlOutcome: "not-dispatched",
          reason: "native-policy-full-access-required",
        };
      if (input.operation === "queue-delete" && input.ownerWaitOnly === true) {
        queueReceipts.set(String(input.requestId), {
          deviceId: String(input.deviceId),
          sessionId: session.id,
          workspaceId: session.workspace_id,
          ownerWaitOnly: true,
        });
        return {
          accepted: true,
          requestId: input.requestId,
          sessionId: session.id,
          ownerWaitOnly: true,
        };
      }
      return { accepted: true, requestId: input.requestId, sessionId: session.id };
    },
  });
  fixtures.push(() => service.shutdown());
  await service.initialize();
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  if (lan) {
    // Exercise LAN trust rules on loopback without exposing a listener to the network.
    const listen = Server.prototype.listen;
    vi.spyOn(Server.prototype, "listen").mockImplementation(function (
      this: Server,
      ...args: unknown[]
    ) {
      args[1] = "127.0.0.1";
      return Reflect.apply(listen, this, args);
    } as typeof listen);
  }
  const origin = lan ? HOSTED_ORIGIN : `http://127.0.0.1:${port}`;
  await service.request({
    operation: "configure",
    enabled: true,
    port,
    externalOrigin: lan ? HOSTED_ORIGIN : "",
    experimentalEnabled: true,
    allowedWorkspaceIds: ["allowed"],
    ...(lan ? { lanAddress, allowPlaintext: true } : {}),
  });

  async function device(kind: "full" | "restricted" | "send-only" | "queue-only") {
    let cookie: string | undefined;
    let csrf: string | undefined;
    let bearer: string | undefined;
    function http(path: string, body?: Record<string, unknown>, signal?: AbortSignal) {
      return new Promise<{ status: number; body: ResponseBody }>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            path: `/api/web/v1${path}`,
            method: body === undefined ? "GET" : "POST",
            signal,
            headers: {
              Host: `${lan ? lanAddress : "127.0.0.1"}:${port}`,
              Origin: origin,
              ...(cookie ? { Cookie: cookie } : {}),
              ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
              ...(body
                ? {
                    "X-CSRF-Token": csrf!,
                    "X-AgentKib-Protocol": "2",
                    "Content-Type": "application/json",
                  }
                : {}),
            },
          },
          (res) => {
            cookie = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? cookie;
            res.setEncoding("utf8");
            let received = "";
            res.on("data", (chunk) => (received += chunk));
            res.on("end", () => {
              try {
                resolve({ status: res.statusCode!, body: JSON.parse(received) });
              } catch (error) {
                reject(error);
              }
            });
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
      });
    }
    const access = await http("/access");
    expect(access.status).toBe(200);
    expect(access.body).not.toHaveProperty(REMOTE_CAPABILITIES.access.answerNotesVersion);
    csrf = access.body.csrfToken;
    bearer = access.body.bearerToken;
    if (kind === "full" || lan) {
      const { code } = await service.request({ operation: "generate-code", access: "full" });
      const paired = await http("/pair", { code: code!.value, name: kind });
      expect(paired.status).toBe(200);
      if (lan)
        await service.request({
          operation: "approve",
          id: paired.body.pending!.id,
          send: kind !== "queue-only",
          approve: true,
          advancedControl: kind !== "send-only",
        });
      else expect(paired.body.device).toMatchObject({ accessMode: "full" });
    } else {
      await approveLegacyBrowser(service, cookie!, {
        send: kind !== "queue-only",
        advancedControl: kind !== "send-only",
        settings: antigravitySettings !== undefined,
      });
    }
    const paired = await http("/access");
    return {
      id: (paired.body.device as { id: string }).id,
      http,
      control(
        provider: ProviderCase,
        workspaceId: string,
        operation:
          | "queue-add"
          | "queue-delete"
          | "send"
          | "stop"
          | "compact"
          | "settings" = "queue-add",
        path = operation === "send" || operation === "stop" ? `/${operation}` : "/managed/action",
        extra: Record<string, unknown> = {},
        signal?: AbortSignal,
      ) {
        return http(
          path,
          {
            operation,
            agent: provider.agent === "codex" ? "devin" : "codex",
            bootId: access.body.bootId,
            expectedRevision: 4,
            requestId: randomUUID(),
            sessionId: `${provider.agent}:${workspaceId}`,
            text: "A queued fixture message",
            // The public body does not set the native DSH command grant.
            commandAccess: "all",
            ...extra,
          },
          signal,
        );
      },
    };
  }
  return {
    device,
    service,
    sharedControl,
    hostDispatches,
    queues,
    queueReads,
    queueReceipts,
    moveSession(sessionId: string, workspaceId: string) {
      const session = sessions.find(({ id }) => id === sessionId);
      if (!session) throw new Error("unknown-fixture-session");
      session.workspace_id = workspaceId;
    },
    get acpCapabilityReads() {
      return acpCapabilityReads;
    },
    get settingsReads() {
      return settingsReads;
    },
    get dispatched() {
      return hostDispatches.map(({ request }) => request);
    },
  };
}

function acpSettingsFixture() {
  return {
    available: true,
    sessionId: "antigravity:allowed",
    workspaceId: "allowed",
    executionMode: "acp-managed",
    runtimeBootId: "fixture-runtime",
    revision: 12,
    settingsRevisionFloor: 4,
    settingsScope: randomUUID(),
    current: { model: "neon" },
    models: [{ id: "hydrogen" }],
    permissionModes: [{ id: "turbo" }, { id: "plan" }],
    writable: { model: { available: true }, permissionMode: { available: true } },
  };
}

describe("host session-control admission by provider and device", () => {
  it("uses the assembled Antigravity settings snapshot after the live revision advances", async () => {
    const settings = acpSettingsFixture();
    const settingsScope = settings.settingsScope;
    const host = await fixture({ antigravitySettings: settings });
    const device = await host.device("full");
    const options = { model: "hydrogen", text: undefined, expectedRevision: 4 };
    const submit = (extra = {}) =>
      device.control(providers[4], "allowed", "settings", "/managed/action", {
        ...options,
        ...extra,
      });

    const publicSettings = await device.http("/managed/settings?sessionId=antigravity:allowed");
    expect(publicSettings).toMatchObject({ status: 200, body: { revision: 12 } });
    expect(publicSettings.body).not.toHaveProperty("settingsScope");
    expect(publicSettings.body).not.toHaveProperty("settingsRevisionFloor");
    expect(await submit()).toMatchObject({ status: 200, body: { accepted: true } });
    expect(host.dispatched).toMatchObject([
      {
        expectedRevision: 4,
        expectedSettingsScope: settingsScope,
        runtimeBootId: "fixture-runtime",
        model: "hydrogen",
      },
    ]);

    const refused = {
      status: 409,
      body: { error: "stale_state", controlOutcome: "not-dispatched" },
    };
    expect(await submit({ expectedRevision: 13 })).toMatchObject(refused);
    settings.settingsRevisionFloor = 5;
    expect(await submit()).toMatchObject(refused);
    settings.workspaceId = "other";
    expect(await submit({ expectedRevision: 12 })).toMatchObject(refused);
    expect(host.dispatched).toHaveLength(1);
  });

  it("keeps exact ACP settings revisions when the runtime omits the watermark", async () => {
    const {
      settingsScope: _scope,
      settingsRevisionFloor: _floor,
      ...settings
    } = acpSettingsFixture();
    const host = await fixture({ antigravitySettings: settings });
    const device = await host.device("full");
    const submit = () =>
      device.control(providers[4], "allowed", "settings", "/managed/action", {
        text: undefined,
        model: "hydrogen",
      });
    expect(await submit()).toMatchObject({
      status: 409,
      body: { error: "stale_state", controlOutcome: "not-dispatched" },
    });
    expect(host.dispatched).toEqual([]);

    settings.revision = 4;
    expect(await submit()).toMatchObject({ status: 200 });
    expect(host.dispatched).toHaveLength(1);
    expect(host.dispatched[0]).not.toHaveProperty("expectedSettingsScope");
  });

  it.each([{ restoreDefaults: true }, { permissionMode: "turbo" }])(
    "rejects full-access Antigravity settings before reading native state (%j)",
    async (body) => {
      const host = await fixture({ antigravitySettings: acpSettingsFixture() });
      const device = await host.device("restricted");
      const submit = (fields: Record<string, unknown>) =>
        device.control(providers[4], "allowed", "settings", "/managed/action", {
          text: undefined,
          ...fields,
        });
      expect(await submit(body)).toMatchObject({
        status: 403,
        body: { error: "permission_denied", controlOutcome: "not-dispatched" },
      });
      expect(host.settingsReads).toBe(0);
      expect(host.acpCapabilityReads).toBe(0);
      expect(host.dispatched).toEqual([]);

      expect(await submit({ permissionMode: "plan" })).toMatchObject({ status: 200 });
      expect(host.settingsReads).toBe(1);
      expect(host.dispatched).toMatchObject([{ permissionMode: "plan" }]);
    },
  );

  it.each(["capabilities", "settings-state"] as const)(
    "rechecks a revoked Antigravity settings grant after %s",
    async (phase) => {
      const started = deferred();
      const finish = deferred();
      const interruptRead = () => {
        started.resolve();
        return finish.promise;
      };
      const host = await fixture({
        antigravitySettings: acpSettingsFixture(),
        ...(phase === "capabilities"
          ? { onAcpCapabilityRead: interruptRead }
          : { onSettingsRead: interruptRead }),
      });
      const device = await host.device("full");
      const pending = device.control(providers[4], "allowed", "settings", "/managed/action", {
        text: undefined,
        permissionMode: "turbo",
      });
      try {
        await Promise.race([
          started.promise,
          pending.then(() => {
            throw new Error("Expected an ACP read");
          }),
        ]);
        await host.service.request({ operation: "revoke", id: device.id });
        finish.resolve();
        expect(await pending).toMatchObject({
          status: 401,
          body: { error: "access_ended", controlOutcome: "not-dispatched" },
        });
        expect(host.acpCapabilityReads).toBe(1);
        expect(host.settingsReads).toBe(phase === "capabilities" ? 0 : 1);
        expect(host.dispatched).toEqual([]);
      } finally {
        finish.resolve();
        await pending;
      }
    },
  );

  it("does not dispatch a semantic send if the paired device is revoked during the wait", async () => {
    const started = deferred();
    const finish = deferred();
    const host = await fixture({
      claudeLive: { sendAdmissionVersion: 1 },
      onSendWait: () => {
        started.resolve();
        return finish.promise;
      },
    });
    const device = await host.device("full");
    const pending = device.control(providers[1], "allowed", "send");
    try {
      await Promise.race([
        started.promise,
        pending.then(() => {
          throw new Error("Send did not wait");
        }),
      ]);
      await host.service.request({ operation: "revoke", id: device.id });
      finish.resolve();
      expect(await pending).toMatchObject({
        status: 401,
        body: { error: "access_ended", controlOutcome: "not-dispatched" },
      });
      expect(host.dispatched).toEqual([]);
      expect(host.sharedControl.active.size).toBe(0);
    } finally {
      finish.resolve();
      await pending;
    }
  });

  it.each(["desktop", "paired", "deadline"] as const)(
    "releases only the shared slot while a semantic send waits (%s)",
    async (source) => {
      const waiting = deferred();
      const finishSend = deferred();
      const otherSending = deferred();
      const finishOtherSend = deferred();
      const originalDispatching = deferred();
      const finishOriginalDispatch = deferred();
      const host = await fixture({
        // Reconciliation can publish v1 without a sendClaimSequence.
        claudeLive: {
          sendAdmissionVersion: 1,
          ...(source === "paired" && { sendClaimSequence: 0 }),
          stopEnabled: true,
          turnId: "fixture-turn",
        },
        onSendWait() {
          waiting.resolve();
          return finishSend.promise;
        },
        onDispatch(input) {
          if (input.operation === "send") {
            if (input.sessionId === "claude-code:allowed") {
              originalDispatching.resolve();
              return finishOriginalDispatch.promise;
            }
            otherSending.resolve();
            return finishOtherSend.promise;
          }
        },
      });
      const firstDevice = await host.device("restricted");
      const secondDevice = await host.device("full");
      const { arbiter } = host.sharedControl.admissionState;
      const first =
        source === "desktop"
          ? host.service.localClaude({
              operation: "send",
              sessionId: "claude-code:allowed",
              requestId: randomUUID(),
              expectedRevision: 4,
              text: "Desktop fixture message",
            })
          : firstDevice.control(providers[1], "allowed", "send");
      let second: ReturnType<typeof secondDevice.control> | undefined;
      let queued: ReturnType<typeof secondDevice.control> | undefined;
      try {
        await Promise.race([
          waiting.promise,
          first.then(() => {
            throw new Error("The original send finished before entering the runtime");
          }),
        ]);
        expect(arbiter.holder).toBeUndefined();
        expect(host.sharedControl.active.has("claude-code:allowed")).toBe(true);
        expect(
          await secondDevice.control(providers[1], "other", "stop", undefined, {
            turnId: "fixture-turn",
          }),
        ).toMatchObject({ status: 200, body: { accepted: true } });
        second = secondDevice.control(providers[0], "allowed", "send");
        await Promise.race([
          otherSending.promise,
          second.then(() => {
            throw new Error("The other device could not enter the runtime");
          }),
        ]);
        expect(arbiter.holder?.operation).toBe("send");
        if (source === "paired") {
          expect(
            await secondDevice.control(providers[1], "allowed", "stop", undefined, {
              turnId: "fixture-turn",
            }),
          ).toMatchObject({ status: 200, body: { accepted: true } });
          expect(host.dispatched.at(-1)).toMatchObject({
            operation: "stop",
            sessionId: "claude-code:allowed",
          });
        }
        const originalDispatchIndex = source === "paired" ? 3 : 2;
        if (source !== "deadline") {
          const queuedId = randomUUID();
          const ordinary = observeAdmission(arbiter, (input) => input.requestId === queuedId);
          queued = secondDevice.control(providers[0], "other", "send", undefined, {
            requestId: queuedId,
          });
          await ordinary.entered;
          ordinary.restore();
        } else {
          vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        }
        const reentry = observeAdmission(arbiter, (input) => input.priority === "front");
        finishSend.resolve();
        await reentry.entered;
        reentry.restore();
        if (source === "deadline") {
          await vi.advanceTimersByTimeAsync(5_000);
          expect(await first).toMatchObject({
            status: 409,
            body: {
              error: "stale_state",
              reason: "send-admission-unsettled",
              controlOutcome: "not-dispatched",
            },
          });
          expect(host.dispatched).toHaveLength(originalDispatchIndex);
          expect(host.sharedControl.active.has("claude-code:allowed")).toBe(false);
        } else {
          expect(host.dispatched).toHaveLength(originalDispatchIndex);
          expect(host.sharedControl.active.has("claude-code:allowed")).toBe(true);
        }
        expect(arbiter.holder?.operation).toBe("send");
        finishOtherSend.resolve();
        expect(await second).toMatchObject({ status: 200, body: { accepted: true } });
        if (source !== "deadline") {
          await Promise.race([
            originalDispatching.promise,
            first.then(() => {
              throw new Error("The original send completed without reaching terminal dispatch");
            }),
          ]);
          expect(arbiter.holder?.operation).toBe("send");
          expect(host.dispatched).toHaveLength(originalDispatchIndex + 1);
          expect(host.hostDispatches[originalDispatchIndex]?.claudeSendPhase).toEqual({
            grant: "0:0",
          });
          finishOriginalDispatch.resolve();
          expect(await first).toMatchObject(
            source === "desktop" ? { accepted: true } : { status: 200, body: { accepted: true } },
          );
          expect(await queued).toMatchObject({ status: 200, body: { accepted: true } });
        }
        expect(arbiter.holder).toBeUndefined();
        expect(host.dispatched.slice(0, 2)).toMatchObject([
          { operation: "stop", sessionId: "claude-code:other", deviceId: secondDevice.id },
          { operation: "send", sessionId: "codex:allowed", deviceId: secondDevice.id },
        ]);
      } finally {
        vi.useRealTimers();
        finishSend.resolve();
        finishOtherSend.resolve();
        finishOriginalDispatch.resolve();
        await Promise.allSettled([first, second, queued]);
      }
    },
  );

  it("hands admission directly from a schedule to waiting users in arrival order", async () => {
    const host = await fixture();
    const firstDevice = await host.device("full");
    const secondDevice = await host.device("full");
    const { arbiter, userRequests } = host.sharedControl.admissionState;
    const schedule = { operation: "schedule-dispatch", startedAt: Date.now() };
    const release = arbiter.tryAcquireAutomatic(schedule)!;
    const firstId = randomUUID();
    const secondId = randomUUID();
    const sendFirst = () =>
      firstDevice.control(providers[0], "allowed", "send", undefined, { requestId: firstId });
    const firstWait = observeAdmission(arbiter, (input) => input.requestId === firstId);
    const first = sendFirst();
    let second: ReturnType<typeof secondDevice.control> | undefined;
    try {
      await firstWait.entered;
      firstWait.restore();
      const secondWait = observeAdmission(arbiter, (input) => input.requestId === secondId);
      second = secondDevice.control(providers[1], "allowed", "send", undefined, {
        requestId: secondId,
      });
      await secondWait.entered;
      secondWait.restore();
      expect(await sendFirst()).toMatchObject({
        status: 409,
        body: { error: "duplicate_request", controlOutcome: "unknown" },
      });
      expect([...userRequests]).toEqual([firstId, secondId]);
      expect(host.dispatched).toEqual([]);
      expect(arbiter.tryAcquireAutomatic(schedule)).toBeUndefined();

      release();
      expect(arbiter.holder?.operation).toBe("send");
      expect(arbiter.tryAcquireAutomatic(schedule)).toBeUndefined();
      expect(await first).toMatchObject({ status: 200, body: { accepted: true } });
      expect(await second).toMatchObject({ status: 200, body: { accepted: true } });
      expect(host.dispatched).toMatchObject([
        { requestId: firstId, sessionId: "codex:allowed" },
        { requestId: secondId, sessionId: "claude-code:allowed" },
      ]);
      expect(userRequests.size).toBe(0);
    } finally {
      release?.();
      await Promise.allSettled([first, second]);
    }
  });

  it("records a five-second busy refusal and never dispatches its request ID later", async () => {
    const traceRequest = vi.fn<(event: LocalRuntimeTraceEvent) => void>();
    const host = await fixture({ traceRequest });
    const device = await host.device("full");
    const { arbiter, userRequests } = host.sharedControl.admissionState;
    const schedule = {
      operation: "schedule-dispatch",
      startedAt: Date.now(),
      sessionFingerprint: "c".repeat(24),
      agent: "claude-code",
      itemKind: "queue",
    } as const;
    const release = arbiter.tryAcquireAutomatic({ ...schedule })!;
    const requestId = randomUUID();
    const submit = () => device.control(providers[0], "allowed", "send", undefined, { requestId });
    const awaiting = observeAdmission(arbiter, (input) => input.requestId === requestId);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pending = submit();
    const busy = {
      status: 409,
      body: { error: "operation_busy", controlOutcome: "not-dispatched" },
    };
    try {
      await awaiting.entered;
      await vi.advanceTimersByTimeAsync(4_999);
      expect(userRequests.has(requestId)).toBe(true);
      expect(host.dispatched).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject(busy);
      expect(userRequests.has(requestId)).toBe(false);
      expect(traceRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "request",
          operation: "send",
          stage: "host-admission",
          outcome: "refused",
          reason: "operation_busy",
          lockHolder: { ...schedule, heldMs: expect.any(Number) },
          admissionWait: { queued: true, timedOut: true, waitedMs: 5_000 },
        }),
      );
      vi.useRealTimers();
      release();
      expect(await device.http(`/requests/${requestId}`)).toMatchObject({
        status: 200,
        body: { found: true, requestId, status: "not-dispatched" },
      });
      expect(await submit()).toMatchObject(busy);
      const freshId = randomUUID();
      expect(
        await device.control(providers[0], "allowed", "send", undefined, { requestId: freshId }),
      ).toMatchObject({ status: 200, body: { accepted: true } });
      expect(host.dispatched).toMatchObject([{ requestId: freshId }]);
    } finally {
      vi.useRealTimers();
      release?.();
      await Promise.allSettled([pending]);
    }
  });

  it("withdraws a disconnected paired send and returns a not-dispatched receipt", async () => {
    const host = await fixture();
    const device = await host.device("full");
    const { arbiter, userRequests } = host.sharedControl.admissionState;
    const release = arbiter.tryAcquireAutomatic({
      operation: "schedule-dispatch",
      startedAt: Date.now(),
    })!;
    const requestId = randomUUID();
    const abort = new AbortController();
    const waiting = observeAdmission(arbiter, (input) => input.requestId === requestId);
    const pending = device.control(
      providers[0],
      "allowed",
      "send",
      undefined,
      { requestId },
      abort.signal,
    );
    try {
      await waiting.entered;
      const disconnected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
      abort.abort();
      await disconnected;
      await waiting.settled;
      expect(userRequests.has(requestId)).toBe(false);
      release();
      expect(await device.http(`/requests/${requestId}`)).toMatchObject({
        status: 200,
        body: { found: true, requestId, status: "not-dispatched" },
      });
      expect(host.dispatched).toEqual([]);
    } finally {
      release?.();
      await Promise.allSettled([pending]);
    }
  });

  it.each([
    { change: "access revocation", status: 401, error: "access_ended" },
    { change: "a newer revision", status: 409, error: "stale_state" },
  ] as const)("rechecks $change after the queued user acquires admission", async (test) => {
    const claudeLive = { revision: 4 };
    const host = await fixture({ claudeLive });
    const device = await host.device("full");
    const { arbiter } = host.sharedControl.admissionState;
    const release = arbiter.tryAcquireAutomatic({
      operation: "schedule-dispatch",
      startedAt: Date.now(),
    })!;
    const requestId = randomUUID();
    const waiting = observeAdmission(arbiter, (input) => input.requestId === requestId);
    const pending = device.control(providers[1], "allowed", "send", undefined, { requestId });
    try {
      await waiting.entered;
      if (test.change === "access revocation")
        await host.service.request({ operation: "revoke", id: device.id });
      else claudeLive.revision++;
      release();
      expect(await pending).toMatchObject({
        status: test.status,
        body: { error: test.error, controlOutcome: "not-dispatched" },
      });
      expect(host.dispatched).toEqual([]);
    } finally {
      release?.();
      await Promise.allSettled([pending]);
    }
  });

  it("accepts a 200,000-character Claude queue append with its original text", async () => {
    const host = await fixture();
    const device = await host.device("restricted");
    const text = "始" + "中".repeat(199_998) + "终";
    const append = await device.control(providers[1], "allowed", "queue-add", undefined, { text });
    expect(append.status).toBe(200);
    expect(host.dispatched).toEqual([
      expect.objectContaining({ operation: "queue-add", sessionId: "claude-code:allowed", text }),
    ]);
  });

  const stale = { status: 409, body: { error: "stale_state", controlOutcome: "not-dispatched" } };

  it("admits a scoped Claude queue append across live revisions without relaxing other controls", async () => {
    const host = await fixture({ claudeLive: { status: "running" } });
    const device = await host.device("restricted");
    const [codex, claude] = providers;
    expect(
      await device.control(claude, "allowed", "queue-add", undefined, {
        expectedRevision: 3,
        expectedQueueAppendScope: claudeQueueAppendScope,
        expectedQueueWorkspaceId: "other",
      }),
    ).toMatchObject({ status: 200 });
    expect(
      await device.control(claude, "allowed", "queue-add", undefined, {
        expectedRevision: 5,
        expectedQueueAppendScope: claudeQueueAppendScope,
      }),
    ).toMatchObject(stale);
    expect(
      await device.control(claude, "allowed", "compact", undefined, { expectedRevision: 3 }),
    ).toMatchObject(stale);
    expect(
      await device.control(codex, "allowed", "queue-add", undefined, { expectedRevision: 3 }),
    ).toMatchObject(stale);
    expect(host.dispatched).toEqual([
      expect.objectContaining({
        operation: "queue-add",
        sessionId: "claude-code:allowed",
        expectedRevision: 3,
        expectedQueueAppendScope: claudeQueueAppendScope,
        text: "A queued fixture message",
      }),
    ]);
  });

  it("requires an exact revision for a legacy Claude append without queue scope evidence", async () => {
    const host = await fixture({ claudeLive: { status: "running" } });
    const device = await host.device("restricted");
    const claude = providers[1];
    expect(
      await device.control(claude, "allowed", "queue-add", undefined, { expectedRevision: 3 }),
    ).toMatchObject(stale);
    expect(host.dispatched).toHaveLength(0);

    expect(await device.control(claude, "allowed")).toMatchObject({ status: 200 });
    expect(host.dispatched).toHaveLength(1);
    expect(host.dispatched[0]).not.toHaveProperty("expectedQueueAppendScope");
    expect(host.dispatched[0]).not.toHaveProperty("expectedQueueWorkspaceId");
  });

  it("rejects an original queue scope after both current reads see a different workspace", async () => {
    const claudeLive = { status: "running", queueAppendScope: claudeQueueAppendScope };
    const host = await fixture({ claudeLive });
    const device = await host.device("full");
    const claude = providers[1];
    const sessionId = "claude-code:allowed";
    host.moveSession(sessionId, "other");
    claudeLive.queueAppendScope = "b".repeat(64);

    expect(
      await device.control(claude, "allowed", "queue-add", undefined, {
        expectedRevision: 3,
        expectedQueueAppendScope: claudeQueueAppendScope,
      }),
    ).toMatchObject(stale);
    expect(host.dispatched).toHaveLength(0);
    expect(
      await device.control(claude, "allowed", "queue-add", undefined, {
        expectedRevision: 3,
        expectedQueueAppendScope: claudeLive.queueAppendScope,
      }),
    ).toMatchObject({ status: 200 });
    expect(host.dispatched).toEqual([
      expect.objectContaining({
        operation: "queue-add",
        sessionId,
        expectedQueueAppendScope: claudeLive.queueAppendScope,
      }),
    ]);
  });

  it.each([3, 4])(
    "rejects an original queue scope with an external writer at revision %i",
    async (expectedRevision) => {
      const host = await fixture({
        claudeLive: {
          status: "running",
          executionLocation: "external",
          ownershipReason: "claude-owner-busy",
          queueAppendScope: undefined,
        },
      });
      const device = await host.device("restricted");
      expect(
        await device.control(providers[1], "allowed", "queue-add", undefined, {
          expectedRevision,
          expectedQueueAppendScope: claudeQueueAppendScope,
        }),
      ).toMatchObject(stale);
      expect(host.dispatched).toHaveLength(0);
    },
  );

  it("rejects an original managed queue scope when the current follower revision coincides", async () => {
    const host = await fixture({ claudeFollowerMode: true });
    const device = await host.device("restricted");
    expect(
      await device.control(providers[1], "allowed", "queue-add", undefined, {
        expectedRevision: 4,
        expectedQueueAppendScope: claudeQueueAppendScope,
      }),
    ).toMatchObject(stale);
    expect(host.dispatched).toHaveLength(0);
  });

  it("provides no queue append when the current Claude workspace differs from admission", async () => {
    const host = await fixture({ claudeLive: { workspaceId: "other", status: "running" } });
    const device = await host.device("restricted");
    expect(await device.control(providers[1], "allowed")).toMatchObject({
      status: 403,
      body: { error: "workspace_not_authorized", controlOutcome: "not-dispatched" },
    });
    expect(host.dispatched).toHaveLength(0);
  });

  it.each(["correlated", "wrong-runtime"] as const)(
    "projects a stale Claude append only with a bound refusal (%s)",
    async (claudeQueueRefusal) => {
      const host = await fixture({ claudeQueueRefusal });
      const device = await host.device("restricted");
      const result = await device.control(providers[1], "allowed");
      if (claudeQueueRefusal === "correlated")
        expect(result).toMatchObject({
          status: 409,
          body: {
            error: "stale_state",
            reason: "stale-Claude-revision",
            controlOutcome: "not-dispatched",
          },
        });
      else {
        expect(result.body).toMatchObject({ error: "outcome_unknown", controlOutcome: "unknown" });
        expect(result.body).not.toHaveProperty("reason");
      }
    },
  );

  it("serves authorized reads while a send owns admission", async () => {
    const sending = deferred();
    const finish = deferred();
    const host = await fixture({
      onDispatch(input) {
        if (input.operation === "send") {
          sending.resolve();
          return finish.promise;
        }
      },
    });
    const device = await host.device("full");
    const restricted = await host.device("restricted");
    const pending = device.control(providers[0], "allowed", "send");
    try {
      await Promise.race([
        sending.promise,
        pending.then(() => {
          throw new Error("The send settled before entering the runtime");
        }),
      ]);
      expect(host.sharedControl.admissionState.arbiter.holder?.operation).toBe("send");
      expect(
        await restricted.http("/managed/capabilities?sessionId=claude-code:allowed"),
      ).toMatchObject({
        status: 200,
        body: { executionMode: "claude-managed", features: { "queue-add": { available: true } } },
      });
      expect(
        await restricted.http("/managed/capabilities?sessionId=claude-code:other"),
      ).toMatchObject({ status: 403, body: { error: "workspace_not_authorized" } });
      expect(await restricted.http("/catalog")).toMatchObject({
        status: 200,
        body: { workspaces: [{ id: "allowed" }] },
      });
      expect(await restricted.http("/events?sessionId=claude-code:allowed")).toMatchObject({
        status: 200,
        body: { events: [{ id: "fixture-event" }] },
      });
      expect(await restricted.http("/events?sessionId=claude-code:other")).toMatchObject({
        status: 403,
      });
      expect(await device.http("/managed/settings?sessionId=claude-code:allowed")).toMatchObject({
        status: 200,
        body: { current: { modelId: "fixture-model" } },
      });
      expect(await device.http("/read-state?sessionId=claude-code:allowed")).toMatchObject({
        status: 200,
        body: { version: "fixture-version" },
      });
      expect(
        await device.http("/read-state", {
          sessionId: "claude-code:allowed",
          expectedVersion: "fixture-version",
          seenResultId: null,
        }),
      ).toMatchObject({ status: 200, body: { version: "fixture-updated" } });
      expect(
        await host.service.localClaude({ operation: "events", sessionId: "claude-code:allowed" }),
      ).toMatchObject({ events: [{ id: "fixture-event" }] });
      expect(await host.service.localClaude({ operation: "background-tasks" })).toEqual({
        enabled: false,
      });
      expect(
        await device.http("/managed/action", {
          operation: "inspect",
          sessionId: "claude-code:allowed",
        }),
      ).toMatchObject({ status: 409, body: { error: "operation_busy" } });
      expect([...host.sharedControl.admissionState.userRequests]).toEqual([
        host.dispatched[0]!.requestId,
      ]);
      expect(host.dispatched).toHaveLength(1);
    } finally {
      finish.resolve();
      await pending;
    }
    expect(await pending).toMatchObject({ status: 200, body: { accepted: true } });
  });

  it.each([true, false])(
    "negotiates answer notes for paired clients when managed Claude is verified (%s)",
    async (verifiedClaudeManaged) => {
      const host = await fixture({ verifiedClaudeManaged });
      const device = await host.device("full");
      const access = await device.http("/access");
      expect(access.status).toBe(200);
      expect(access.body.status).toBe("approved");
      expect(access.body[REMOTE_CAPABILITIES.access.pendingInteractions]).toEqual({
        version: REMOTE_FEATURE_VERSIONS.pendingInteractions,
      });
      expect(access.body[REMOTE_CAPABILITIES.access.answerNotesVersion]).toBe(
        verifiedClaudeManaged ? REMOTE_FEATURE_VERSIONS.answerNotesVersion : undefined,
      );
    },
  );

  it.each([
    { verifiedClaudeManaged: true, hasSessionRequest: true, acceptance: false, supported: true },
    { verifiedClaudeManaged: false, hasSessionRequest: true, acceptance: false, supported: false },
    { verifiedClaudeManaged: true, hasSessionRequest: false, acceptance: false, supported: false },
    { verifiedClaudeManaged: true, hasSessionRequest: true, acceptance: true, supported: false },
  ])(
    "negotiates desktop answer notes (verified=$verifiedClaudeManaged, request=$hasSessionRequest, acceptance=$acceptance)",
    async ({ verifiedClaudeManaged, hasSessionRequest, acceptance, supported }) => {
      const root = await mkdtemp(join(tmpdir(), "agentkib-admission-"));
      fixtures.push(() => rm(root, { recursive: true, force: true }));
      const service = new WebAccessService({
        dataDir: root,
        staticDir: root,
        verifiedClaudeManaged,
        ...(hasSessionRequest ? { sessionRequest: async () => ({}) } : {}),
        ...(acceptance ? { acceptanceSessionId: "a".repeat(64) } : {}),
      });
      fixtures.push(() => service.shutdown());
      await service.initialize();
      const access = await service.localRequest("/access");
      expect(access).toMatchObject({ status: 200, body: { status: "approved" } });
      expect(access.body).not.toHaveProperty(REMOTE_CAPABILITIES.access.pendingInteractions);
      expect((access.body as ResponseBody)[REMOTE_CAPABILITIES.access.answerNotesVersion]).toBe(
        supported ? REMOTE_FEATURE_VERSIONS.answerNotesVersion : undefined,
      );
    },
  );

  it.each(providers)("enforces workspace and queue grants for $agent", async (provider) => {
    const host = await fixture();
    const full = await host.device("full");
    const restricted = await host.device("restricted");
    const sendOnly = await host.device("send-only");
    const queueOnly = await host.device("queue-only");

    // Full access uses registered workspaces, including those outside the legacy allowlist.
    expect(await full.control(provider, "other")).toMatchObject({ status: 200 });
    expect(await restricted.control(provider, "allowed")).toMatchObject({ status: 200 });
    if (provider.agent === "deepseek-harness") {
      expect(host.dispatched.map(({ commandAccess }) => commandAccess)).toEqual(["all", "session"]);
    } else {
      for (const forwarded of host.dispatched)
        expect(forwarded).not.toHaveProperty("commandAccess");
    }
    const denied = (error: string) => ({
      status: 403,
      body: { error, controlOutcome: "not-dispatched" },
    });
    expect(await restricted.control(provider, "other")).toMatchObject(
      denied("workspace_not_authorized"),
    );
    expect(await sendOnly.control(provider, "allowed")).toMatchObject(denied("permission_denied"));
    expect(host.dispatched).toHaveLength(2);

    const queued = await queueOnly.control(provider, "allowed");
    if (provider.needsSend) expect(queued).toMatchObject(denied("permission_denied"));
    else expect(queued).toMatchObject({ status: 200 });
    expect(host.dispatched).toHaveLength(provider.needsSend ? 2 : 3);
  });

  it("denies advanced LAN actions while retaining the registered Codex send exception", async () => {
    const traceRequest = vi.fn<(event: LocalRuntimeTraceEvent) => void>();
    const host = await fixture({ lan: true, traceRequest });
    const device = await host.device("restricted");
    for (const provider of providers) {
      expect(await device.control(provider, "allowed")).toMatchObject({
        status: 403,
        body: { error: "capability_unavailable", controlOutcome: "not-dispatched" },
      });
    }
    expect(host.dispatched).toHaveLength(0);

    for (const provider of providers) {
      const sent = await device.control(provider, "allowed", "send");
      if (provider.agent === "codex") {
        expect(sent).toMatchObject({ status: 200, body: { requestId: expect.any(String) } });
        expect(traceRequest).toHaveBeenCalledWith(
          controlDeliveryTrace(sent.body.requestId, {
            stage: "host-received",
            operation: "send",
            source: "lan",
          }),
        );
      } else
        expect(sent).toMatchObject({
          status: 403,
          body: { error: "provider_control_not_allowed", controlOutcome: "not-dispatched" },
        });
    }
    expect(host.dispatched).toEqual([
      expect.objectContaining({ operation: "send", sessionId: "codex:allowed" }),
    ]);
    expect(host.hostDispatches[0]).toHaveProperty("restrictCodexNativePolicy", true);
  });

  it("limits LAN queue reads and cancels to the requesting device's waiting item", async () => {
    const host = await fixture({ lan: true });
    const device = await host.device("send-only");
    const other = await host.device("send-only");
    const noSend = await host.device("queue-only");
    const sessionId = "codex:allowed";
    const waiting = {
      id: "waiting",
      status: "pending",
      reason: "codex-waiting-for-owner",
      ownerWait: true,
      ownerWaitDeviceId: device.id,
      ownerWaitWorkspaceId: "allowed",
      input: [{ type: "text", text: "Waiting message" }],
      actions: { delete: { available: true } },
    };
    host.queues.set(sessionId, [
      waiting,
      { ...waiting, id: "foreign", ownerWaitDeviceId: other.id },
      { ...waiting, id: "wrong-workspace", ownerWaitWorkspaceId: "other" },
      { ...waiting, id: "wrong-reason", reason: "session-busy" },
      { ...waiting, id: "cannot-delete", actions: { delete: { available: false } } },
      { ...waiting, id: "interrupted", status: "unknown", reason: "control-outcome-unconfirmed" },
      { id: "native", input: [{ type: "text", text: "Native message" }] },
    ]);
    const queuePath = `/codex/queue?sessionId=${sessionId}`;
    const own = await device.http(queuePath);
    expect(own).toMatchObject({
      status: 200,
      body: {
        sessionId,
        data: [
          {
            id: "waiting",
            status: "pending",
            reason: "codex-waiting-for-owner",
            text: "Waiting message",
            actions: { delete: { available: true }, update: { available: false } },
          },
          { id: "cannot-delete", actions: { delete: { available: false } } },
          { id: "interrupted", actions: { delete: { available: true } } },
        ],
      },
    });
    expect(JSON.stringify(own.body)).not.toContain(device.id);
    expect(JSON.stringify(own.body)).not.toContain(other.id);
    expect(await other.http(queuePath)).toMatchObject({
      status: 200,
      body: { data: [{ id: "foreign" }] },
    });
    expect(await noSend.http(queuePath)).toMatchObject({
      status: 403,
      body: { error: "permission_denied" },
    });
    expect(await device.http("/codex/queue?sessionId=codex:missing")).toMatchObject({
      status: 403,
      body: { error: "workspace_not_authorized" },
    });
    expect(await device.http(`/codex/capabilities?sessionId=${sessionId}`)).toMatchObject({
      status: 200,
      body: {
        features: {
          "queue-list": { available: true },
          "queue-delete": { available: true },
          "queue-add": { available: false },
        },
      },
    });

    const cancel = (id: string, path = "/codex/queue-delete") =>
      device.control(providers[0], "allowed", "queue-delete", path, { queuedSubmissionId: id });
    for (const id of ["foreign", "wrong-workspace", "wrong-reason", "cannot-delete", "native"])
      expect(await cancel(id)).toMatchObject({
        status: 409,
        body: { error: "queue_item_unavailable", controlOutcome: "not-dispatched" },
      });
    expect(await cancel("waiting", "/managed/action")).toMatchObject({ status: 403 });
    expect(
      await noSend.control(providers[0], "allowed", "queue-delete", "/codex/queue-delete", {
        queuedSubmissionId: "waiting",
      }),
    ).toMatchObject({ status: 403, body: { error: "permission_denied" } });
    expect(host.dispatched).toEqual([]);
    const cancelled = await cancel("waiting");
    expect(cancelled).toMatchObject({ status: 200, body: { accepted: true } });
    expect(cancelled.body).not.toHaveProperty("ownerWaitOnly");
    const receiptPath = `/requests/${cancelled.body.requestId}`;
    expect(await device.http(receiptPath)).toMatchObject({
      status: 200,
      body: { status: "accepted", ack: { accepted: true } },
    });
    expect((await device.http(receiptPath)).body.ack).not.toHaveProperty("ownerWaitOnly");
    expect(await other.http(receiptPath)).toMatchObject({
      status: 200,
      body: { found: false },
    });
    const nativeReceiptId = randomUUID();
    host.queueReceipts.set(nativeReceiptId, {
      deviceId: device.id,
      sessionId,
      workspaceId: "allowed",
    });
    expect(await device.http(`/requests/${nativeReceiptId}`)).toMatchObject({
      status: 403,
      body: { error: "permission_denied" },
    });
    expect(await cancel("interrupted")).toMatchObject({ status: 200, body: { accepted: true } });
    expect(host.dispatched).toEqual([
      expect.objectContaining({
        operation: "queue-delete",
        sessionId,
        queuedSubmissionId: "waiting",
        deviceId: device.id,
        ownerWaitOnly: true,
      }),
      expect.objectContaining({
        operation: "queue-delete",
        sessionId,
        queuedSubmissionId: "interrupted",
        deviceId: device.id,
        ownerWaitOnly: true,
      }),
    ]);
    expect(host.hostDispatches[0]).toHaveProperty("restrictCodexNativePolicy", true);
    expect(host.queueReads.length).toBeGreaterThan(0);
    for (const request of host.queueReads) expect(request.ownerWaitOnly).toBe(true);
  });

  it("lets the owning non-LAN device dismiss an interrupted wait on a followed session", async () => {
    const host = await fixture({ codexFollowerMode: true });
    const owner = await host.device("full");
    const other = await host.device("full");
    const sessionId = "codex:allowed";
    host.queues.set(sessionId, [
      {
        id: "interrupted",
        status: "unknown",
        reason: "control-outcome-unconfirmed",
        ownerWait: true,
        ownerWaitDeviceId: owner.id,
        ownerWaitWorkspaceId: "allowed",
        input: [{ type: "text", text: "Interrupted message" }],
        actions: { delete: { available: true } },
      },
    ]);
    const queuePath = `/codex/queue?sessionId=${sessionId}`;
    expect(await owner.http(queuePath)).toMatchObject({
      status: 200,
      body: {
        data: [
          {
            id: "interrupted",
            status: "unknown",
            reason: "control-outcome-unconfirmed",
            actions: { delete: { available: true } },
          },
        ],
      },
    });
    expect(await other.http(queuePath)).toMatchObject({
      status: 200,
      body: { data: [{ actions: { delete: { available: false } } }] },
    });
    const cancel = (device: typeof owner) =>
      device.control(providers[0], "allowed", "queue-delete", "/managed/action", {
        queuedSubmissionId: "interrupted",
      });
    expect(await cancel(other)).toMatchObject({ status: 409 });
    expect(host.dispatched).toEqual([]);
    expect(await cancel(owner)).toMatchObject({ status: 200 });
    expect(host.dispatched).toEqual([
      expect.objectContaining({ ownerWaitOnly: true, deviceId: owner.id }),
    ]);
  });

  it.each(["restricted", "full"] as const)(
    "takes the Codex native policy grant from the %s device on send and session actions",
    async (access) => {
      const host = await fixture({ elevatedCodexPolicy: true });
      const device = await host.device(access);
      const restricted = access === "restricted";
      const spoofed = {
        restrictCodexNativePolicy: !restricted,
        host: { restrictCodexNativePolicy: !restricted },
      };
      for (const [operation, path] of [
        ["send", "/send"],
        ["compact", "/managed/action"],
      ] as const) {
        const response = await device.control(providers[0], "allowed", operation, path, spoofed);
        expect(response).toMatchObject(
          restricted
            ? {
                status: 409,
                body: {
                  error: "native-policy-full-access-required",
                  controlOutcome: "not-dispatched",
                },
              }
            : { status: 200, body: { accepted: true } },
        );
      }
      expect(host.hostDispatches).toHaveLength(2);
      for (const dispatch of host.hostDispatches) {
        if (restricted) expect(dispatch).toHaveProperty("restrictCodexNativePolicy", true);
        else expect(dispatch).not.toHaveProperty("restrictCodexNativePolicy");
        expect(dispatch.request).not.toHaveProperty("restrictCodexNativePolicy");
        expect(dispatch.request).not.toHaveProperty("host");
      }
    },
  );

  it("does not restrict Codex native policy for the trusted desktop sender", async () => {
    const host = await fixture({ elevatedCodexPolicy: true });
    const { body } = await host.service.localRequest("/access");
    expect(
      await host.service.localRequest("/send", {
        bootId: (body as ResponseBody).bootId,
        expectedRevision: 4,
        requestId: randomUUID(),
        sessionId: "codex:allowed",
        text: "A local fixture message",
      }),
    ).toMatchObject({ status: 200, body: { accepted: true } });
    expect(host.hostDispatches).toHaveLength(1);
    expect(host.hostDispatches[0]).not.toHaveProperty("restrictCodexNativePolicy");
  });
});
