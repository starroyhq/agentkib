// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { useEffect } from "react";
import {
  decodeApiError,
  WebClient,
  type ConversationClientBridge,
  type Live,
} from "@agentkib/web-client";
import {
  validateEmbeddedControl,
  type HostControlValidationCall,
} from "@agentkib/backend/session-control-validation";
import { openReadDeliveryAuthority } from "@agentkib/backend/read-delivery-coordination";
import {
  READ_DELIVERY_CANCEL,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  readDeliveryTarget,
} from "@agentkib/backend/read-delivery-ipc";
import { controlDeliveryTrace } from "@agentkib/backend/control-delivery-trace";
import type { LocalRuntimeTraceEvent } from "@agentkib/backend/local-runtime-trace";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, request, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approveLegacyBrowser } from "./legacy-pairing-fixture";
import { registeredReadDeliverySource } from "./read-delivery-fixture";
import { CLAUDE_SEND_ADMISSION_PHASES, WEB_ADMISSION_RELEASED } from "./claude-dispatch";
import {
  ACP_SEND_QUEUE_CAPABILITY,
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CODES,
  REMOTE_FEATURE_VERSIONS,
  SESSION_SEND_SCOPE_CAPABILITY,
} from "@agentkib/runtime-protocol";
import { ClaudeHostScheduler, type ClaudeScheduledSession } from "./claude-scheduler";
import { CLAUDE_LOCAL_OWNER } from "./local-claude";
import { ownsScheduledDevice } from "./local-desktop";
import { RuntimeRequestError } from "../runtime-host";
import { useSessionController } from "../../../src/features/sessions/conversation/desktop-session-controller";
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
const sendScope = {
  workspaceId: "allowed",
  runtimeBootId: "fixture-runtime",
  bindingId: "fixture-binding",
};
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
afterEach(async () => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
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
  codexSettings,
  devinSettings,
  onSettingsRead,
  onAcpCapabilityRead,
  onSendWait,
  sendScopeSupported,
  readReceipt,
  onDispatch,
  liveObservation,
  claudeQueueRefusal,
  traceRequest,
  scheduler,
  acpSendQueue = false,
}: {
  lan?: boolean;
  elevatedCodexPolicy?: boolean;
  codexFollowerMode?: boolean;
  verifiedClaudeManaged?: boolean;
  claudeFollowerMode?: boolean;
  claudeLive?: {
    workspaceId?: string;
    status?: string;
    revision?: number;
    runtimeBootId?: string;
    executionLocation?: "agentkib" | "external" | null;
    ownershipReason?: string | null;
    queueAppendScope?: string | null;
    sendAdmissionVersion?: number;
    sendClaimSequence?: number;
    stopEnabled?: boolean;
    turnId?: string;
  };
  antigravitySettings?: Record<string, unknown>;
  codexSettings?: Record<string, unknown>;
  devinSettings?: Record<string, unknown>;
  onSettingsRead?: () => Promise<void>;
  onAcpCapabilityRead?: () => Promise<void>;
  onSendWait?: (input: HostSessionRequest["host"]["request"]) => Promise<void>;
  sendScopeSupported?: boolean;
  readReceipt?: (requestId: string, deviceId: string) => Record<string, unknown> | undefined;
  onDispatch?: (
    input: HostSessionRequest["host"]["request"],
  ) => Promise<Record<string, unknown> | void> | undefined;
  liveObservation?: () => Partial<Live>;
  claudeQueueRefusal?: "correlated" | "wrong-runtime";
  traceRequest?: (event: LocalRuntimeTraceEvent) => void;
  scheduler?: ClaudeHostScheduler;
  acpSendQueue?: boolean;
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
  const hostWaits: HostSessionRequest["host"][] = [];
  let settingsReads = 0;
  let acpCapabilityReads = 0;
  const queues = new Map<string, Record<string, unknown>[]>();
  const pausedQueues = new Set<string>();
  const queueReads: Record<string, unknown>[] = [];
  const queueReceipts = new Map<
    string,
    { deviceId: string; sessionId: string; workspaceId: string; ownerWaitOnly?: true }
  >();
  const sharedControl = createWebControlState();
  if (scheduler) sharedControl.claudeScheduler = scheduler;
  const service = new WebAccessService({
    ...(lan ? { mode: "lan", addresses: () => [{ name: "fixture", address: lanAddress }] } : {}),
    dataDir: root,
    staticDir: root,
    sharedControl,
    enableSerialSessionScheduler: !!scheduler,
    traceRequest,
    ...((onSendWait || acpSendQueue || sendScopeSupported !== undefined) && {
      scopeRuntime: () => ({
        boot: sendScopeSupported !== undefined ? "fixture-host-scope" : "fixture-runtime",
        capabilities: [
          ...(onSendWait ? [CLAUDE_SEND_ADMISSION_PHASES] : []),
          ...(acpSendQueue
            ? [REMOTE_CAPABILITIES.access.sendQueueVersion, ACP_SEND_QUEUE_CAPABILITY]
            : []),
          ...(sendScopeSupported ? [SESSION_SEND_SCOPE_CAPABILITY] : []),
        ],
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
      const provided = readReceipt?.(requestId, deviceId);
      if (provided) return provided;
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
        hostWaits.push(host);
        await onSendWait?.(input);
        const result = { ready: true, grant: "0:0" };
        if (!host.scope) return result;
        return {
          scope: {
            boot: "fixture-host-scope",
            registry: 1,
            attribution: 1,
            session: {
              requested: input.sessionId,
              canonical: input.sessionId,
              agent: "claude-code",
              workspaceId: "allowed",
              registered: true,
            },
          },
          result,
        };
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
        if (session.executionMode === "codex-managed" && codexSettings) return codexSettings;
        if (session.executionMode === "devin-print" && devinSettings) return devinSettings;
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
        const live = liveObservation?.();
        return {
          ...(live && {
            sessionId: session.id,
            status: live.status ?? "idle",
            runtimeBootId: live.runtimeBootId ?? "fixture-runtime",
          }),
          executionMode: session.executionMode,
          features: {
            ...(live && { send: { available: live.sendEnabled ?? true } }),
            ...(acpSendQueue && { attachments: { available: true } }),
            "queue-add": { available: true },
            compact: { available: true },
            ...(codexSettings &&
              session.executionMode === "codex-managed" && { settings: { available: true } }),
            ...(devinSettings &&
              session.executionMode === "devin-print" && { settings: { available: true } }),
            ...(antigravitySettings &&
              session.executionMode === "acp-managed" && {
                settings: { available: true },
                "queue-resume": { available: true },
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
        return {
          sessionId: session.id,
          data: queues.get(session.id) ?? [],
          paused: pausedQueues.has(session.id),
          requiresResume: pausedQueues.has(session.id),
        };
      }
      if (input.operation === "live")
        return {
          sessionId: session.id,
          workspaceId: session.workspace_id,
          executionMode: session.executionMode,
          runtimeBootId: "fixture-runtime",
          revision: session.executionMode === "codex-managed" ? (codexSettings?.revision ?? 4) : 4,
          status: "idle",
          approvals: [],
          questions: [],
          sendEnabled: true,
          ...(session.executionMode === "devin-print" &&
            devinSettings && { status: "running", sendEnabled: false, turnId: "devin-turn" }),
          ...(sendScopeSupported && {
            sendScope: { ...sendScope, workspaceId: session.workspace_id },
          }),
          ...liveObservation?.(),
          ...(session.executionMode === "claude-managed" && {
            executionLocation: "agentkib",
            ownershipReason: null,
            queueAppendScope: claudeQueueAppendScope,
            ...claudeLive,
          }),
        };
      if (
        ![
          "queue-add",
          "queue-delete",
          "queue-resume",
          "send",
          "stop",
          "compact",
          "settings",
        ].includes(String(input.operation))
      )
        throw new Error("unexpected-fixture-operation");
      hostDispatches.push(host);
      const directed = await onDispatch?.(input);
      if (directed !== undefined) return directed;
      if (host.scope && input.expectedSendScope !== undefined)
        return {
          scope: {
            boot: "fixture-host-scope",
            registry: 1,
            attribution: 1,
            session: {
              requested: session.id,
              canonical: session.id,
              agent: session.agent,
              workspaceId: session.workspace_id,
              registered: true,
            },
          },
          result: {
            accepted: true,
            requestId: input.requestId,
            sessionId: session.id,
            runtimeBootId: input.runtimeBootId,
          },
        };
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

  async function device(
    kind: "full" | "restricted" | "send-only" | "queue-only",
    settings = antigravitySettings !== undefined,
  ) {
    let cookie: string | undefined;
    let csrf: string | undefined;
    let bearer: string | undefined;
    function http(path: string, body?: Record<string, unknown>) {
      return new Promise<{ status: number; body: ResponseBody }>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            path: `/api/web/v1${path}`,
            method: body === undefined ? "GET" : "POST",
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
        settings,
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
      ) {
        return http(path, {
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
        });
      },
    };
  }
  return {
    device,
    service,
    sharedControl,
    hostDispatches,
    hostWaits,
    queues,
    pausedQueues,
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

describe("send recovery through the host admission routes", () => {
  const channels = ["desktop", "paired Web"] as const;
  const normalInterleavings = ["report", "another input", "idle", "revoke", "unknown"] as const;
  const liveChanges = [
    "moved while busy",
    "moved while idle",
    "moved after busy live read",
    "moved after idle live read",
    "revoked workspace",
    "new boot",
  ] as const;
  const pausedCases = ["paused while idle", "image with paused idle queue"] as const;
  const refusalReplies = [
    "same session",
    "same session moved",
    "different session",
    "different request",
    "different boot",
    "missing receipt",
  ] as const;
  const cases = channels.flatMap((channel) =>
    providers.flatMap((provider) => [
      ...normalInterleavings.map((scenario) => ({ channel, provider, scenario })),
      ...(provider.needsSend
        ? [...liveChanges, ...pausedCases]
            .filter((scenario) => scenario !== "revoked workspace" || channel === "paired Web")
            .map((scenario) => ({ channel, provider, scenario }))
        : []),
      ...(provider.executionMode === "claude-managed"
        ? refusalReplies.map((scenario) => ({ channel, provider, scenario }))
        : []),
    ]),
  );

  it.each(cases)("$channel $provider.agent: $scenario", async ({ channel, provider, scenario }) => {
    const sessionId = `${provider.agent}:allowed`;
    const text = "Follow up on the fixture";
    const paused = pausedCases.some((value) => value === scenario);
    const image = scenario === "image with paused idle queue";
    const observedMove =
      scenario === "moved while busy" ||
      scenario === "moved while idle" ||
      scenario === "same session moved";
    let catalogWorkspace = "allowed";
    const livePath = `/live?sessionId=${encodeURIComponent(sessionId)}`;
    let live: Partial<Live> = {};
    const startTurn = () => {
      live = {
        revision: 5,
        status: "running",
        turnId: scenario === "another input" ? "other-input-turn" : "report-turn",
        sendEnabled: false,
      };
    };
    const runtimeRefuses =
      refusalReplies.some((entry) => entry === scenario) || scenario === "unknown";
    const host = await fixture({
      acpSendQueue: paused,
      liveObservation: () => live,
      onDispatch: async (body) => {
        if (paused && body.operation === "queue-add") {
          host.queues
            .get(sessionId)!
            .push({ id: String(body.requestId), text: body.text, status: "pending" });
        }
        if (!runtimeRefuses || body.operation !== "send") return;
        startTurn();
        if (scenario === "same session moved") {
          host.moveSession(sessionId, "other");
          catalogWorkspace = "other";
        }
        if (scenario === "missing receipt") return {};
        return {
          accepted: false,
          completed: false,
          requestId: scenario === "different request" ? randomUUID() : body.requestId,
          sessionId: scenario === "different session" ? "claude-code:other" : body.sessionId,
          runtimeBootId: scenario === "different boot" ? "other-runtime" : body.runtimeBootId,
          controlOutcome: scenario === "unknown" ? "unknown" : "not-dispatched",
          reason: "stale-Claude-revision",
        };
      },
    });
    const device =
      channel === "paired Web"
        ? await host.device(scenario === "revoked workspace" ? "restricted" : "full")
        : undefined;
    const http = (path: string, body?: Record<string, unknown>) =>
      device ? device.http(path, body) : host.service.localRequest(path, body);
    const initial = await http(livePath);
    expect(initial.status).toBe(200);
    const writes: Array<{
      operation: string;
      body: Record<string, unknown>;
      status: number;
      response: ResponseBody;
    }> = [];
    const reads: Array<{ route: string; body: ResponseBody }> = [];
    const catalogRead = deferred();
    const selectedLiveRead = deferred();
    const selectedCapabilitiesRead = deferred();
    const releaseCapabilities = deferred();
    const selectedCapabilitiesCommitted = deferred();
    const bridge: ConversationClientBridge = {
      async request<T>(path: string, body?: unknown) {
        const route = path.split("?")[0]!;
        if (route === "catalog") {
          catalogRead.resolve();
          return {
            indexEnabled: true,
            sessions: [
              {
                id: sessionId,
                agent: provider.agent,
                workspace_id: catalogWorkspace,
                availability: "readable",
                archived: false,
                sidechain: false,
              },
            ],
          } as T;
        }
        if (route === "events") return { events: [], warnings: [] } as T;
        if (
          ![
            "send",
            "access",
            "live",
            "managed/capabilities",
            "managed/action",
            "managed/queue",
          ].includes(route)
        )
          return { available: false } as T;

        const first = route === "send" && writes.length === 0;
        if (first && !runtimeRefuses) startTurn();
        const input = body as Record<string, unknown> | undefined;
        const result = await http(`/${path}`, input);
        const response = result.body as ResponseBody;
        if (input && (route === "send" || input.operation === "queue-add"))
          writes.push({
            operation: route === "send" ? "send" : "queue-add",
            body: input,
            status: result.status!,
            response,
          });
        else if (writes.length) reads.push({ route, body: response });
        if (
          route === "live" &&
          writes.length === 1 &&
          (scenario === "moved after busy live read" || scenario === "moved after idle live read")
        )
          host.moveSession(sessionId, "other");
        if (route === "live") selectedLiveRead.resolve();
        if (image && route === "managed/capabilities" && writes.length === 0) {
          selectedCapabilitiesRead.resolve();
          await releaseCapabilities.promise;
        }

        if (first && !runtimeRefuses) {
          if (scenario === "revoke" && device)
            await host.service.request({ operation: "set-access", id: device.id, access: "read" });
          if (observedMove || scenario === "revoked workspace")
            host.moveSession(sessionId, "other");
          if (observedMove) catalogWorkspace = "other";
          if (scenario === "new boot") live = { ...live, runtimeBootId: "next-runtime" };
          if (
            scenario === "idle" ||
            scenario === "moved while idle" ||
            scenario === "moved after idle live read" ||
            paused
          )
            live = { revision: 6, status: "idle", sendEnabled: true };
          if (paused) {
            host.queues.set(sessionId, [{ id: "earlier", text: "Earlier", status: "pending" }]);
            host.pausedQueues.add(sessionId);
          }
        }
        if (typeof result.status !== "number" || result.status !== 200)
          throw decodeApiError(result.status ?? 500, response, { path: route });
        if (route === "access" && writes.length && scenario === "revoke" && !device)
          return { ...response, device: { ...(response.device as object), send: false } } as T;
        return response as T;
      },
      stream(id, handlers) {
        let closed = false;
        queueMicrotask(() => {
          if (closed) return;
          handlers.open();
          if (id)
            handlers.event(
              "session-event",
              JSON.stringify({
                protocolVersion: 2,
                subscriptionId: "fixture-stream",
                sessionId: id,
                runtimeBootId: "fixture-runtime",
                epoch: "fixture",
                seq: 0,
                cursor: "fixture-cursor",
                type: "snapshot",
                payload: { live: initial.body },
              }),
            );
        });
        return () => {
          closed = true;
        };
      },
      uploadAttachment: vi.fn(),
    };
    const client = new WebClient(undefined, { type: "same-origin" }, bridge);
    const view = renderHook(() => {
      const controller = useSessionController({ client, embedded: true });
      const capabilities = controller.capabilities;
      useEffect(() => {
        if (capabilities?.sessionId === sessionId && capabilities.features.attachments?.available)
          selectedCapabilitiesCommitted.resolve();
      }, [capabilities]);
      return controller;
    });
    await act(async () => catalogRead.promise);
    act(() => {
      view.result.current.choose(sessionId);
    });
    await act(async () => selectedLiveRead.promise);
    if (image) {
      await act(async () => {
        await selectedCapabilitiesRead.promise;
        releaseCapabilities.resolve();
      });
      await selectedCapabilitiesCommitted.promise;
      expect(view.result.current.capabilities).toMatchObject({
        sessionId,
        features: { attachments: { available: true } },
      });
    }
    expect(view.result.current.controlReady).toBe(true);
    act(() => view.result.current.setMessage(text));
    await act(async () => {
      await view.result.current.control("send", undefined, undefined, undefined, undefined, {
        draft: { message: text, references: [], preserveText: false },
        ...(image && { attachmentIds: [randomUUID()] }),
      });
    });

    const [first] = writes;
    expect(first).toMatchObject({
      operation: "send",
      body: { sessionId, text, expectedRevision: 4 },
    });
    if (runtimeRefuses && scenario !== "same session" && scenario !== "same session moved") {
      expect(first).toMatchObject({ status: 502, response: { error: "outcome_unknown" } });
      expect(writes).toHaveLength(1);
      expect(host.dispatched).toMatchObject([
        { operation: "send", requestId: first!.body.requestId },
      ]);
      expect(view.result.current.notice).toBe("uncertain");
      return;
    }
    expect(first).toMatchObject({
      status: 409,
      response: {
        error: "stale_state",
        controlOutcome: "not-dispatched",
      },
    });
    if (scenario === "new boot")
      expect(reads).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            route: "live",
            body: expect.objectContaining({ runtimeBootId: "next-runtime", revision: 5 }),
          }),
        ]),
      );
    expect(writes).toHaveLength(1);
    expect(host.dispatched).toMatchObject(
      runtimeRefuses ? [{ operation: "send", requestId: first!.body.requestId }] : [],
    );
    if (paused) {
      expect(host.pausedQueues.has(sessionId)).toBe(true);
      expect(host.queues.get(sessionId)?.map(({ text }) => text)).toEqual(["Earlier"]);
    } else {
      expect(host.queues.get(sessionId) ?? []).toEqual([]);
    }
    if (observedMove) {
      expect(reads.find(({ route }) => route === "live")?.body.workspaceId).toBe("other");
      expect(view.result.current.message).toBe("");
      expect(view.result.current.pendingMessagePreviews ?? []).toEqual([]);
      host.moveSession(sessionId, "allowed");
      catalogWorkspace = "allowed";
      await act(async () => view.result.current.refresh());
      expect(view.result.current.pendingMessagePreviews).toMatchObject([
        { text, recover: expect.any(Function) },
      ]);
      act(() => view.result.current.pendingMessagePreviews?.[0]?.recover?.());
    }
    expect(view.result.current.message).toBe(text);
    if (image) {
      expect(first?.body.attachmentIds).toEqual([expect.any(String)]);
      expect(view.result.current.noticeReason).toBe("paused-queue-text-only");
    }
  });
});

function codexHostSchedule(onPrepare?: () => void | Promise<unknown>) {
  const session: ClaudeScheduledSession = {
    sessionId: "codex:allowed",
    workspaceId: "allowed",
    agent: "codex",
    hostQueue: true,
    runtimeBootId: "fixture-runtime",
    revision: 4,
    paused: false,
    next: null,
  };
  const invoke = vi.fn(async (input: unknown) => {
    const { operation } = input as { operation: string };
    if (operation === "schedule-list") return { sessions: [structuredClone(session)] };
    if (operation === "schedule-prepare") {
      await onPrepare?.();
      return { accepted: true, permitId: "permit", runtimeBootId: session.runtimeBootId };
    }
    if (operation === "schedule-dispatch") session.next = null;
    if (["schedule-dispatch", "schedule-invalidate", "schedule-pause"].includes(operation))
      return { accepted: true };
    throw new Error("unexpected-fixture-operation");
  });
  return {
    session,
    invoke,
    scheduler: new ClaudeHostScheduler(invoke),
    operations: () =>
      invoke.mock.calls.map(([input]) => (input as { operation: string }).operation),
  };
}

describe("host session-control admission by provider and device", () => {
  it.each(["desktop-local", CLAUDE_LOCAL_OWNER])(
    "dispatches a Codex host queue item for %s without a paired device",
    async (deviceId) => {
      const { session, invoke, scheduler } = codexHostSchedule();
      const { service } = await fixture({ scheduler });
      await scheduler.tick();
      invoke.mockClear();

      expect(service.credentials).toHaveLength(0);
      const work = { itemId: "item", requestId: randomUUID(), deviceId, kind: "queue" } as const;
      session.next = work;
      await scheduler.tick();

      const identity = {
        agent: "codex",
        hostQueue: true,
        sessionId: session.sessionId,
        itemId: work.itemId,
        requestId: work.requestId,
        deviceId,
      };
      expect(invoke.mock.calls.map(([input]) => input)).toEqual([
        expect.objectContaining({ operation: "schedule-list" }),
        expect.objectContaining({ operation: "schedule-prepare", ...identity }),
        expect.objectContaining({
          operation: "schedule-dispatch",
          ...identity,
          permitId: "permit",
          restrictNativePolicy: false,
        }),
      ]);
    },
  );

  it.each(["LAN", "secondary desktop"] as const)(
    "leaves the local Codex host queue with the primary desktop when scanned by %s",
    async (authority) => {
      const { service } = await fixture({ lan: authority === "LAN" });
      if (authority === "secondary desktop") service.setSharedRuntimePrimary(false);
      expect(ownsScheduledDevice(service, "desktop-local", "codex")).toBe(false);
      expect(ownsScheduledDevice(service, CLAUDE_LOCAL_OWNER, "codex")).toBe(false);
    },
  );

  it("rechecks the local Codex host queue item's workspace before dispatch", async () => {
    const onPrepare = vi.fn();
    const { session, scheduler, invoke, operations } = codexHostSchedule(onPrepare);
    const host = await fixture({ scheduler });
    await scheduler.tick();
    invoke.mockClear();
    onPrepare.mockImplementation(() => host.moveSession(session.sessionId, "other"));

    session.next = {
      itemId: "item",
      requestId: randomUUID(),
      deviceId: "desktop-local",
      kind: "queue",
    };
    await scheduler.tick();

    expect(operations()).toEqual(["schedule-list", "schedule-prepare", "schedule-pause"]);
    expect(invoke).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: "workspace_not_authorized",
        scheduledRequestId: session.next.requestId,
      }),
    );
    expect(session.next).not.toBeNull();
  });

  it("does not dispatch a Codex host queue item when its pairing is revoked after prepare", async () => {
    const onPrepare = vi.fn();
    const { session, scheduler, invoke, operations } = codexHostSchedule(onPrepare);
    const host = await fixture({ scheduler });
    const { id: deviceId } = await host.device("full");
    await scheduler.tick();
    invoke.mockClear();
    onPrepare.mockImplementation(() => host.service.request({ operation: "revoke", id: deviceId }));

    session.next = { itemId: "item", requestId: randomUUID(), deviceId, kind: "queue" };
    await scheduler.tick();

    expect(operations()).toEqual([
      "schedule-list",
      "schedule-prepare",
      "schedule-invalidate",
      "schedule-pause",
    ]);
    expect(host.service.credentials).toHaveLength(0);
  });

  it("accepts a Codex settings form across display revisions using the runtime watermark", async () => {
    const settings = {
      available: true,
      sessionId: "codex:allowed",
      workspaceId: "allowed",
      executionMode: "codex-managed",
      runtimeBootId: "fixture-runtime",
      revision: 7,
      settingsRevisionFloor: 4,
      current: { model: "fixture-model" },
      models: [{ id: "next-model" }],
      writable: { model: true },
    };
    const host = await fixture({ codexSettings: settings });
    const device = await host.device("full");
    const submit = (expectedRevision = 4) =>
      device.control(providers[0], "allowed", "settings", "/managed/action", {
        model: "next-model",
        text: undefined,
        expectedRevision,
      });

    const publicSettings = await device.http("/managed/settings?sessionId=codex:allowed");
    expect(publicSettings.body).not.toHaveProperty("settingsRevisionFloor");
    expect(await submit()).toMatchObject({ status: 200, body: { accepted: true } });
    expect(host.dispatched).toMatchObject([
      { expectedRevision: 4, runtimeBootId: "fixture-runtime", model: "next-model" },
    ]);

    const stale = { status: 409, body: { error: "stale_state", controlOutcome: "not-dispatched" } };
    expect(await submit(8)).toMatchObject(stale);
    expect(
      await device.control(providers[0], "allowed", "compact", "/managed/action", {
        text: undefined,
        expectedRevision: 4,
      }),
    ).toMatchObject(stale);
    settings.settingsRevisionFloor = 5;
    expect(await submit()).toMatchObject(stale);
    settings.workspaceId = "other";
    expect(await submit(7)).toMatchObject(stale);
    expect(host.dispatched).toHaveLength(1);
  });

  it("uses exact settings revisions for Codex when the runtime omits its watermark", async () => {
    const host = await fixture({
      codexSettings: {
        available: true,
        executionMode: "codex-managed",
        revision: 7,
        models: [{ id: "next-model" }],
        writable: { model: true },
      },
    });
    const device = await host.device("full");
    const submit = (expectedRevision: number) =>
      device.control(providers[0], "allowed", "settings", "/managed/action", {
        model: "next-model",
        text: undefined,
        expectedRevision,
      });

    expect(await submit(4)).toMatchObject({
      status: 409,
      body: { error: "stale_state", controlOutcome: "not-dispatched" },
    });
    expect(await submit(7)).toMatchObject({ status: 200, body: { accepted: true } });
    expect(host.dispatched).toMatchObject([{ expectedRevision: 7 }]);
  });

  it.each(["settings", "queue-resume"] as const)(
    "clears only the affected schedule's backoff after a desktop %s succeeds",
    async (operation) => {
      const host = await fixture({ antigravitySettings: acpSettingsFixture() });
      const sessionId = "antigravity:allowed";
      const otherId = "antigravity:other";
      const sessions = [sessionId, otherId].map((id) => ({
        sessionId: id,
        agent: "antigravity" as const,
        workspaceId: "allowed",
        runtimeBootId: "fixture-runtime",
        revision: 4,
        paused: false,
        next: { itemId: id, requestId: id, deviceId: "desktop-local", kind: "queue" },
      }));
      let busy = true;
      const prepare = vi.fn((_sessionId: string) =>
        busy
          ? { accepted: false, reason: "session-busy" }
          : { accepted: true, permitId: "permit", runtimeBootId: "fixture-runtime" },
      );
      const dispatch = vi.fn((_sessionId: string) => ({ accepted: true }));
      const scheduler = new ClaudeHostScheduler(async (input) => {
        const request = input as { operation: string; sessionId: string };
        if (request.operation === "schedule-list") return { sessions };
        if (request.operation === "schedule-prepare") return prepare(request.sessionId);
        return dispatch(request.sessionId);
      });
      host.service.scheduler = scheduler;
      const unregister = scheduler.register({
        owns: (id) => id === "desktop-local",
        authorize: async () => {},
        reserve: () => true,
        release: () => {},
        settled: async () => {},
      });
      const clock = vi.spyOn(Date, "now");
      let now = Date.now();
      clock.mockImplementation(() => now);
      try {
        const access = await host.service.localRequest("/access");
        const bootId = (access.body as { bootId: string }).bootId;
        const submit = (boot: string) =>
          host.service.localRequest("/managed/action", {
            operation,
            agent: "antigravity",
            bootId: boot,
            sessionId,
            expectedRevision: 4,
            requestId: randomUUID(),
            ...(operation === "settings" && { model: "hydrogen" }),
          });

        await scheduler.tick();
        now += 5_000;
        await scheduler.tick();
        expect(prepare.mock.calls).toEqual([[sessionId], [otherId], [sessionId], [otherId]]);
        expect(await submit("old-boot")).toMatchObject({
          status: 409,
          body: { controlOutcome: "not-dispatched" },
        });
        await scheduler.tick();
        expect(prepare).toHaveBeenCalledTimes(4);

        busy = false;
        expect(await submit(bootId)).toMatchObject({ status: 200, body: { accepted: true } });
        await scheduler.tick();
        expect(prepare.mock.calls.slice(4)).toEqual([[sessionId]]);
        expect(dispatch).toHaveBeenCalledExactlyOnceWith(sessionId);
      } finally {
        clock.mockRestore();
        unregister();
      }
    },
  );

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

  it("saves Devin next-turn settings while busy with a settings grant and no send grant", async () => {
    const host = await fixture({
      devinSettings: {
        available: true,
        executionMode: "devin-print",
        revision: 4,
        writable: { permissionMode: { available: true } },
      },
      async onDispatch(input) {
        if (input.operation !== "settings") return;
        return {
          accepted: true,
          completed: true,
          appliesTo: "next-turn",
          requestId: input.requestId,
          sessionId: input.sessionId,
          runtimeBootId: input.runtimeBootId,
        };
      },
    });
    const noSettings = await host.device("queue-only");
    const settingsOnly = await host.device("queue-only", true);
    const selected = { text: undefined, permissionMode: "accept-edits" };
    const denied = {
      status: 403,
      body: { error: "permission_denied", controlOutcome: "not-dispatched" },
    };
    expect(
      await noSettings.control(providers[3], "allowed", "settings", undefined, selected),
    ).toMatchObject(denied);
    expect(await settingsOnly.control(providers[3], "allowed", "send")).toMatchObject(denied);
    expect(host.dispatched).toHaveLength(0);

    expect(
      await settingsOnly.control(providers[3], "allowed", "settings", undefined, selected),
    ).toMatchObject({
      status: 200,
      body: { accepted: true, completed: true, appliesTo: "next-turn" },
    });
    expect(host.dispatched).toMatchObject([
      { operation: "settings", permissionMode: "accept-edits" },
    ]);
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
      try {
        await Promise.race([
          waiting.promise,
          first.then(() => {
            throw new Error("The original send finished before entering the runtime");
          }),
        ]);
        expect(host.sharedControl.admission).toBe(false);
        expect(host.sharedControl.active.has("claude-code:allowed")).toBe(true);
        expect(await firstDevice.control(providers[1], "allowed", "send")).toMatchObject({
          status: 409,
          body: { error: "operation_busy" },
        });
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
        expect(host.sharedControl.admission).toBe(true);
        finishSend.resolve();
        if (source === "deadline") {
          expect(await first).toMatchObject({
            status: 409,
            body: {
              error: "stale_state",
              reason: "send-admission-unsettled",
              controlOutcome: "not-dispatched",
            },
          });
          expect(host.dispatched).toHaveLength(2);
          expect(host.sharedControl.active.has("claude-code:allowed")).toBe(false);
        } else {
          await vi.waitFor(() =>
            expect(host.sharedControl.events.listenerCount(WEB_ADMISSION_RELEASED)).toBe(1),
          );
          expect(host.dispatched).toHaveLength(2);
          expect(host.sharedControl.active.has("claude-code:allowed")).toBe(true);
        }
        expect(host.sharedControl.admission).toBe(true);
        finishOtherSend.resolve();
        expect(await second).toMatchObject({ status: 200, body: { accepted: true } });
        if (source !== "deadline") {
          await Promise.race([
            originalDispatching.promise,
            first.then(() => {
              throw new Error("The original send completed without reaching terminal dispatch");
            }),
          ]);
          expect(host.sharedControl.admission).toBe(true);
          expect(host.hostDispatches[2]?.claudeSendPhase).toEqual({ grant: "0:0" });
          finishOriginalDispatch.resolve();
          expect(await first).toMatchObject(
            source === "desktop" ? { accepted: true } : { status: 200, body: { accepted: true } },
          );
        }
        expect(host.sharedControl.admission).toBe(false);
        expect(host.dispatched.slice(0, 2)).toMatchObject([
          { operation: "stop", sessionId: "claude-code:other", deviceId: secondDevice.id },
          { operation: "send", sessionId: "codex:allowed", deviceId: secondDevice.id },
        ]);
      } finally {
        finishSend.resolve();
        finishOtherSend.resolve();
        finishOriginalDispatch.resolve();
        await Promise.allSettled([first, second]);
      }
    },
  );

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

  it.each(["desktop", "paired", "claude-direct"] as const)(
    "forwards the click send scope and host authorization through %s",
    async (entry) => {
      const host = await fixture({ sendScopeSupported: true });
      const sessionId = entry === "claude-direct" ? "claude-code:allowed" : "devin:allowed";
      const expectedSendScope = { ...sendScope };
      const content = { sessionId, expectedSendScope, requestId: randomUUID(), text: "scope" };
      const desktopGrant = { workspaces: "registered", expect: { workspaceId: "allowed" } };
      let result: unknown;
      if (entry === "claude-direct") {
        result = await host.service.localClaude({
          ...content,
          operation: "send",
          expectedRevision: 4,
        });
        expect(result).toMatchObject({ accepted: true });
      } else if (entry === "paired") {
        const device = await host.device("restricted");
        result = await device.control(providers[3], "allowed", "send", "/send", content);
        expect(result).toMatchObject({ status: 200, body: { accepted: true } });
      } else {
        result = await host.service.localRequest("/managed/action", {
          ...content,
          operation: "queue-add",
          bootId: host.service.bootId,
          expectedRevision: 4,
        });
        expect(result).toMatchObject({ status: 200, body: { accepted: true } });
      }
      expect(host.hostDispatches).toEqual([
        expect.objectContaining({
          scope: entry === "paired" ? { ...desktopGrant, workspaces: ["allowed"] } : desktopGrant,
          request: expect.objectContaining({ sessionId, expectedSendScope }),
        }),
      ]);
    },
  );

  it.each(["desktop", "paired"] as const)(
    "carries the same click scope through the Claude wait and final dispatch from %s",
    async (entry) => {
      const host = await fixture({
        sendScopeSupported: true,
        claudeLive: { sendAdmissionVersion: 1, sendClaimSequence: 0 },
        onSendWait: async () => {},
      });
      const requestId = randomUUID();
      const expectedSendScope = { ...sendScope };
      if (entry === "desktop") {
        expect(
          await host.service.localClaude({
            operation: "send",
            sessionId: "claude-code:allowed",
            expectedRevision: 4,
            requestId,
            text: "Scoped after Claude wait",
            expectedSendScope,
          }),
        ).toMatchObject({ accepted: true });
      } else {
        const device = await host.device("full");
        expect(
          await device.control(providers[1], "allowed", "send", undefined, {
            requestId,
            expectedSendScope,
          }),
        ).toMatchObject({ status: 200, body: { accepted: true } });
      }
      expect(host.hostWaits).toHaveLength(1);
      expect(host.hostDispatches).toHaveLength(1);
      expect(host.hostWaits[0]).toMatchObject({
        claudeSendPhase: "wait",
        scope: { workspaces: "registered", expect: { workspaceId: "allowed" } },
        request: { operation: "send", requestId, expectedSendScope },
      });
      expect(host.hostDispatches[0]).toMatchObject({
        claudeSendPhase: { grant: "0:0" },
        scope: host.hostWaits[0].scope!,
        request: { operation: "send", requestId, expectedSendScope },
      });
    },
  );

  it("refuses a pinned send before dispatch when the runtime does not negotiate it", async () => {
    const host = await fixture({
      sendScopeSupported: false,
      // Provide live sendScope so refusal must come from the handshake capability gate.
      liveObservation: () => ({ sendScope }),
    });
    const device = await host.device("full");
    expect(
      await device.control(providers[3], "allowed", "send", "/send", {
        expectedSendScope: sendScope,
      }),
    ).toMatchObject({
      status: 503,
      body: { error: "runtime_unavailable", controlOutcome: "not-dispatched" },
    });
    expect(host.hostDispatches).toEqual([]);
    expect(await device.control(providers[3], "allowed", "send")).toMatchObject({
      status: 200,
      body: { accepted: true },
    });
  });

  it("refuses a pinned send before dispatch when the live snapshot omits sendScope", async () => {
    const host = await fixture({
      sendScopeSupported: true,
      liveObservation: () => ({ sendScope: undefined }),
    });
    const device = await host.device("full");
    expect(
      await device.control(providers[3], "allowed", "send", "/send", {
        expectedSendScope: sendScope,
      }),
    ).toMatchObject({
      status: 503,
      body: { error: "runtime_unavailable", controlOutcome: "not-dispatched" },
    });
    expect(host.hostDispatches).toEqual([]);
  });

  it("does not advertise sendScopeVersion on /access even when the runtime supports it", async () => {
    const host = await fixture({ sendScopeSupported: true });
    const device = await host.device("full");
    const paired = await device.http("/access");
    const local = await host.service.localRequest("/access");
    expect(paired.status).toBe(200);
    expect(paired.body).not.toHaveProperty(REMOTE_CAPABILITIES.access.sendScopeVersion);
    expect(local.status).toBe(200);
    expect(local.body).not.toHaveProperty(REMOTE_CAPABILITIES.access.sendScopeVersion);
  });

  it.each(["epoch", "reader-scope"] as const)(
    "refuses claiming a pinned send when authorization changes before claim (%s)",
    async (change) => {
      let readerScope = "local";
      let service!: WebAccessService;
      const host = await fixture({
        sendScopeSupported: true,
        liveObservation: () => {
          if (change === "epoch") service.serviceGrantEpoch += 1;
          else readerScope = "account:other";
          return {};
        },
      });
      service = host.service;
      if (change === "reader-scope")
        vi.spyOn(service, "readerScope").mockImplementation(() => readerScope);
      const device = await host.device("full");
      expect(
        await device.control(providers[3], "allowed", "send", "/send", {
          expectedSendScope: sendScope,
        }),
      ).toMatchObject({
        status: 409,
        body: { error: "access_changed", controlOutcome: "not-dispatched" },
      });
      expect(host.hostDispatches).toEqual([]);
    },
  );

  it("refuses claiming a pinned send when a restricted device loses workspace access before claim", async () => {
    const host = await fixture({ sendScopeSupported: true });
    const device = await host.device("restricted");
    const checkSnapshot = host.service.controlsEnabledForSnapshot.bind(host.service);
    vi.spyOn(host.service, "controlsEnabledForSnapshot").mockImplementationOnce(async (...args) => {
      const allowed = await checkSnapshot(...args);
      host.service.config.allowedWorkspaceIds = ["other"];
      return allowed;
    });
    expect(
      await device.control(providers[3], "allowed", "send", "/send", {
        expectedSendScope: sendScope,
      }),
    ).toMatchObject({
      status: 403,
      body: { error: "workspace_not_authorized", controlOutcome: "not-dispatched" },
    });
    expect(host.hostDispatches).toEqual([]);
  });

  it.each([null, { ...sendScope, extra: true }, { ...sendScope, bindingId: "" }])(
    "rejects malformed expectedSendScope %j without dispatch",
    async (value) => {
      const host = await fixture({ sendScopeSupported: true });
      const device = await host.device("restricted");
      expect(
        await device.control(providers[3], "allowed", "send", "/send", {
          expectedSendScope: value,
        }),
      ).toMatchObject({ status: 400, body: { controlOutcome: "not-dispatched" } });
      expect(host.hostDispatches).toEqual([]);
    },
  );

  it.each([
    { field: "bindingId", expected: "binding-changed" },
    { field: "runtimeBootId", expected: "runtime-restarted" },
  ] as const)(
    "refuses an obsolete scope with the original reason: $field",
    async ({ field, expected }) => {
      const host = await fixture({ sendScopeSupported: true });
      const device = await host.device("full");
      expect(
        await device.control(providers[3], "allowed", "send", "/send", {
          expectedSendScope: { ...sendScope, [field]: "old" },
        }),
      ).toMatchObject({
        status: 409,
        body: { error: "stale_state", reason: expected, controlOutcome: "not-dispatched" },
      });
      expect(host.hostDispatches).toEqual([]);
    },
  );

  it.each(["send", "queue-add"] as const)(
    "replays a %s receipt in its original workspace after the current session has moved",
    async (operation) => {
      const requestId = randomUUID();
      let known: Record<string, unknown> | undefined;
      let deviceId: string | undefined;
      const host = await fixture({
        sendScopeSupported: true,
        readReceipt: (id, owner) => (id === requestId && owner === deviceId ? known : undefined),
      });
      const device = await host.device("restricted");
      deviceId = device.id;
      const provider = providers[3];
      const route = operation === "send" ? "/send" : "/managed/action";
      const body = { requestId, expectedSendScope: sendScope };
      const first = await device.control(provider, "allowed", operation, route, body);
      expect(first).toMatchObject({ status: 200, body: { accepted: true } });
      const { publicInputHash, sessionId } = host.hostDispatches[0].request;
      expect(publicInputHash).toMatch(/^[a-f0-9]{64}$/);
      known = {
        found: true,
        requestId,
        sessionId,
        operation,
        publicInputHash,
        executionMode: provider.executionMode,
        workspaceId: "allowed",
        runtimeBootId: sendScope.runtimeBootId,
        status: "accepted",
        ack: first.body,
      };
      host.moveSession(String(sessionId), "other");
      expect(await device.control(provider, "allowed", operation, route, body)).toEqual(first);
      expect(
        await device.control(provider, "allowed", operation, route, {
          ...body,
          expectedSendScope: { ...sendScope, bindingId: "changed" },
        }),
      ).toMatchObject({ status: 409, body: { error: "request_id_conflict" } });
      expect(host.hostDispatches).toHaveLength(1);
    },
  );

  it("returns outcome_unknown instead of replaying an accepted scoped receipt with an uncorrelated ack", async () => {
    const requestId = randomUUID();
    let known: Record<string, unknown> | undefined;
    let deviceId: string | undefined;
    const host = await fixture({
      sendScopeSupported: true,
      readReceipt: (id, owner) => (id === requestId && owner === deviceId ? known : undefined),
    });
    const device = await host.device("restricted");
    deviceId = device.id;
    const provider = providers[3];
    const body = { requestId, expectedSendScope: sendScope };
    const first = await device.control(provider, "allowed", "send", "/send", body);
    expect(first).toMatchObject({ status: 200, body: { accepted: true } });
    const { publicInputHash, sessionId } = host.hostDispatches[0].request;
    known = {
      found: true,
      requestId,
      sessionId,
      operation: "send",
      publicInputHash,
      executionMode: provider.executionMode,
      workspaceId: "allowed",
      runtimeBootId: sendScope.runtimeBootId,
      status: "accepted",
      ack: {
        accepted: true,
        requestId,
        sessionId,
        runtimeBootId: "other-runtime",
      },
    };
    expect(await device.control(provider, "allowed", "send", "/send", body)).toMatchObject({
      body: { error: "outcome_unknown", controlOutcome: "unknown" },
    });
    expect(host.hostDispatches).toHaveLength(1);
  });

  it("rejects unscoped replay of a scoped send receipt and keeps unscoped sends unhashed", async () => {
    const requestId = randomUUID();
    let known: Record<string, unknown> | undefined;
    let deviceId: string | undefined;
    const host = await fixture({
      sendScopeSupported: true,
      readReceipt: (id, owner) => (id === requestId && owner === deviceId ? known : undefined),
    });
    const device = await host.device("restricted");
    deviceId = device.id;
    const provider = providers[3];
    // Prerequisite for downgrade detection: only scoped sends record publicInputHash.
    expect(await device.control(provider, "allowed", "send", "/send")).toMatchObject({
      status: 200,
      body: { accepted: true },
    });
    expect(host.hostDispatches[0].request).not.toHaveProperty("publicInputHash");
    const first = await device.control(provider, "allowed", "send", "/send", {
      requestId,
      expectedSendScope: sendScope,
    });
    expect(first).toMatchObject({ status: 200, body: { accepted: true } });
    const { publicInputHash, sessionId } = host.hostDispatches[1].request;
    expect(publicInputHash).toMatch(/^[a-f0-9]{64}$/);
    known = {
      found: true,
      requestId,
      sessionId,
      operation: "send",
      publicInputHash,
      executionMode: provider.executionMode,
      workspaceId: "allowed",
      runtimeBootId: sendScope.runtimeBootId,
      status: "accepted",
      ack: first.body,
    };
    expect(await device.control(provider, "allowed", "send", "/send", { requestId })).toMatchObject(
      {
        status: 409,
        body: { error: "request_id_conflict", controlOutcome: "unknown" },
      },
    );
    expect(host.hostDispatches).toHaveLength(2);
  });

  it.each(["send", "queue-add"] as const)(
    "does not take a raw or unproved %s reply as success after forwarding the pinned request",
    async (operation) => {
      const host = await fixture({
        sendScopeSupported: true,
        onDispatch: async (input) => ({
          accepted: true,
          requestId: input.requestId,
          sessionId: input.sessionId,
          runtimeBootId: input.runtimeBootId,
        }),
      });
      const device = await host.device("restricted");
      expect(
        await device.control(providers[3], "allowed", operation, undefined, {
          expectedSendScope: sendScope,
        }),
      ).toMatchObject({ body: { error: "outcome_unknown", controlOutcome: "unknown" } });
      expect(host.hostDispatches).toHaveLength(1);
    },
  );

  it("returns outcome_unknown when a scoped reply carries a mismatched host scope boot", async () => {
    const sessionId = "devin:allowed";
    const host = await fixture({
      sendScopeSupported: true,
      onDispatch: async (input) => ({
        scope: {
          boot: "wrong-host-scope",
          registry: 1,
          attribution: 1,
          session: {
            requested: sessionId,
            canonical: sessionId,
            workspaceId: "allowed",
            registered: true,
          },
        },
        result: {
          accepted: true,
          requestId: input.requestId,
          sessionId: input.sessionId,
          runtimeBootId: input.runtimeBootId,
        },
      }),
    });
    const device = await host.device("restricted");
    expect(
      await device.control(providers[3], "allowed", "send", "/send", {
        expectedSendScope: sendScope,
      }),
    ).toMatchObject({ body: { error: "outcome_unknown", controlOutcome: "unknown" } });
    expect(host.hostDispatches).toHaveLength(1);
  });

  it.each(["send", "queue-add"] as const)(
    "preserves a definitive binding refusal returned by the scoped %s endpoint",
    async (operation) => {
      const sessionId = "devin:allowed";
      const host = await fixture({
        sendScopeSupported: true,
        onDispatch: async (input) => ({
          scope: {
            boot: "fixture-host-scope",
            registry: 1,
            attribution: 1,
            session: {
              requested: sessionId,
              canonical: sessionId,
              workspaceId: "allowed",
              registered: true,
            },
          },
          result: {
            accepted: false,
            completed: false,
            requestId: input.requestId,
            sessionId: input.sessionId,
            runtimeBootId: input.runtimeBootId,
            controlOutcome: "not-dispatched",
            reason: "binding-changed",
          },
        }),
      });
      const device = await host.device("restricted");
      expect(
        await device.control(providers[3], "allowed", operation, undefined, {
          expectedSendScope: sendScope,
        }),
      ).toMatchObject({
        status: 409,
        body: { error: "stale_state", reason: "binding-changed", controlOutcome: "not-dispatched" },
      });
      expect(host.hostDispatches).toHaveLength(1);
    },
  );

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

  it("passes the original desktop queue scope through a newer host preflight", async () => {
    const claudeLive = { revision: 4, status: "running" };
    const host = await fixture({ claudeLive });
    const access = await host.service.localRequest("/access");
    const sessionId = "claude-code:allowed";
    const click = await host.service.localRequest(
      `/live?sessionId=${encodeURIComponent(sessionId)}`,
    );
    expect(click).toMatchObject({
      status: 200,
      body: { status: "running", revision: 4, queueAppendScope: claudeQueueAppendScope },
    });
    claudeLive.revision++;
    const requestId = randomUUID();
    expect(
      await host.service.localRequest("/managed/action", {
        operation: "queue-add",
        sessionId,
        requestId,
        text: "Queue for the next turn",
        bootId: (access.body as { bootId: string }).bootId,
        expectedRevision: (click.body as { revision: number }).revision,
        expectedQueueAppendScope: (click.body as { queueAppendScope: string }).queueAppendScope,
      }),
    ).toMatchObject({ status: 200, body: { accepted: true } });
    expect(host.dispatched).toEqual([
      expect.objectContaining({
        requestId,
        expectedRevision: 4,
        expectedQueueAppendScope: claudeQueueAppendScope,
      }),
    ]);
  });

  it("rejects an unscoped desktop click when a restarted runtime has the same revision", async () => {
    const trace = vi.fn<(event: LocalRuntimeTraceEvent) => void>();
    const claudeLive = { revision: 4, status: "running", runtimeBootId: "original-runtime" };
    const host = await fixture({ traceRequest: trace, claudeLive });
    const access = await host.service.localRequest("/access");
    const sessionId = "claude-code:allowed";
    const click = await host.service.localRequest(
      `/live?sessionId=${encodeURIComponent(sessionId)}`,
    );
    expect(click).toMatchObject({ body: { revision: 4, runtimeBootId: "original-runtime" } });
    claudeLive.runtimeBootId = "restarted-runtime";
    const requestId = randomUUID();
    const input = {
      operation: "queue-add",
      sessionId,
      requestId,
      text: "Keep the input on the original runtime",
      bootId: (access.body as { bootId: string }).bootId,
      expectedRevision: 4,
      desktopQueueRuntimeBootId: (click.body as { runtimeBootId: string }).runtimeBootId,
    };
    expect(await host.service.localRequest("/managed/action", input)).toMatchObject(stale);
    expect(host.dispatched).toEqual([]);
    const arrival = controlDeliveryTrace(requestId, {
      stage: "host-received",
      operation: "queue-add",
      source: "desktop",
    })!;
    expect(trace).toHaveBeenCalledWith({
      kind: "control-delivery",
      stage: "host-queue-admission",
      operation: "queue-add",
      requestFingerprint: arrival.requestFingerprint,
      check: "boot-mismatch",
    });
    expect(
      await host.service.localRequest("/managed/action", {
        ...input,
        requestId: randomUUID(),
        desktopQueueRuntimeBootId: claudeLive.runtimeBootId,
      }),
    ).toMatchObject({ status: 200, body: { accepted: true } });
    expect(host.dispatched).toHaveLength(1);
  });

  it("ignores desktop queue runtime evidence sent by a paired device", async () => {
    const claudeLive = { status: "running", runtimeBootId: "current-runtime" };
    const host = await fixture({ claudeLive });
    const device = await host.device("full");
    const requestId = randomUUID();

    expect(
      await device.control(providers[1], "allowed", "queue-add", undefined, {
        requestId,
        desktopQueueRuntimeBootId: "previous-runtime",
      }),
    ).toMatchObject({ status: 200, body: { accepted: true, requestId } });
    expect(host.dispatched).toEqual([
      expect.objectContaining({
        operation: "queue-add",
        sessionId: "claude-code:allowed",
        requestId,
        deviceId: device.id,
        runtimeBootId: claudeLive.runtimeBootId,
      }),
    ]);
    expect(host.dispatched[0]).not.toHaveProperty("desktopQueueRuntimeBootId");
  });

  it.each([
    ["scope-missing", undefined, undefined, 3],
    ["scope-unavailable", claudeQueueAppendScope, { queueAppendScope: null }, 3],
    ["scope-mismatch", "b".repeat(64), undefined, 4],
    ["revision-ahead", claudeQueueAppendScope, undefined, 5],
    ["binding-unavailable", claudeQueueAppendScope, { executionLocation: "external" }, 4],
    ["runtime-unavailable", claudeQueueAppendScope, { runtimeBootId: undefined }, 4],
  ] as const)(
    "correlates a desktop queue refusal with %s",
    async (check, scope, hostLive, expectedRevision) => {
      const trace = vi.fn<(event: LocalRuntimeTraceEvent) => void>();
      const host = await fixture({
        traceRequest: trace,
        claudeLive: { status: "running", ...hostLive },
      });
      const access = await host.service.localRequest("/access");
      const requestId = randomUUID();
      const sessionId = "claude-code:allowed";
      const text = "private fixture input";
      const response = await host.service.localRequest("/managed/action", {
        operation: "queue-add",
        sessionId,
        requestId,
        text,
        bootId: (access.body as { bootId: string }).bootId,
        expectedRevision,
        ...(scope && { expectedQueueAppendScope: scope }),
      });
      expect(response).toMatchObject(stale);
      expect(response.body).toEqual(stale.body);
      expect(host.dispatched).toEqual([]);
      const arrival = controlDeliveryTrace(requestId, {
        stage: "host-received",
        operation: "queue-add",
        source: "desktop",
      })!;
      expect(trace.mock.calls.filter(([row]) => row.kind === "control-delivery")).toEqual([
        [arrival],
        [
          {
            kind: "control-delivery",
            stage: "host-queue-admission",
            operation: "queue-add",
            requestFingerprint: arrival.requestFingerprint,
            check,
          },
        ],
      ]);
    },
  );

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

  it("projects a paired Codex append refusal from the host", async () => {
    const first = randomUUID();
    const stale = randomUUID();
    const host = await fixture({
      async onDispatch(input) {
        if (input.requestId !== stale) return;
        return {
          accepted: false,
          completed: false,
          requestId: input.requestId,
          sessionId: input.sessionId,
          runtimeBootId: input.runtimeBootId,
          controlOutcome: "not-dispatched",
          reason: "stale_state",
        };
      },
    });
    const device = await host.device("full");
    const append = (requestId: string, text: string) =>
      device.control(providers[0], "allowed", "queue-add", undefined, { requestId, text });
    expect(await append(first, "First")).toMatchObject({ status: 200 });
    expect(await append(stale, "Stale")).toMatchObject({
      status: 409,
      body: { error: "stale_state", controlOutcome: "not-dispatched" },
    });
    expect(host.dispatched).toMatchObject([{ requestId: first }, { requestId: stale }]);
  });

  it("leaves a stale Codex append unknown if the host reply belongs to a different boot", async () => {
    const host = await fixture({
      async onDispatch(input) {
        return {
          accepted: false,
          completed: false,
          requestId: input.requestId,
          sessionId: input.sessionId,
          runtimeBootId: "another-boot",
          controlOutcome: "not-dispatched",
          reason: "stale_state",
        };
      },
    });
    const device = await host.device("full");
    expect(await device.control(providers[0], "allowed")).toMatchObject({
      body: { error: "outcome_unknown", controlOutcome: "unknown" },
    });
  });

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
      expect(host.sharedControl.admission).toBe(true);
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
      await expect(
        host.service.localClaude({ operation: "background-tasks", enabled: true }),
      ).rejects.toThrow("operation_busy");
      expect(
        await device.http("/managed/action", {
          operation: "inspect",
          sessionId: "claude-code:allowed",
        }),
      ).toMatchObject({ status: 409, body: { error: "operation_busy" } });
      expect(
        await device.http("/managed/project-agent", {
          operation: "designate",
          sessionId: "claude-code:allowed",
          scope: {},
        }),
      ).toMatchObject({ status: 409, body: { error: "operation_busy" } });
      expect(await device.control(providers[0], "allowed", "send")).toMatchObject({
        status: 409,
        body: { controlOutcome: "not-dispatched" },
      });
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

  const ownerWaitFailures = [
    {
      fault: "observation expired",
      detail: REMOTE_ERROR_CODES.sessionUnavailable,
      status: 409,
      code: REMOTE_ERROR_CODES.sessionUnavailable,
    },
    {
      fault: "indexed target lost",
      detail: "session-not-adoptable",
      status: 409,
      code: REMOTE_ERROR_CODES.sessionUnavailable,
    },
    {
      fault: "host reports access ended",
      detail: REMOTE_ERROR_CODES.accessEnded,
      status: 401,
      code: REMOTE_ERROR_CODES.accessEnded,
    },
    {
      fault: "host denies permission",
      detail: REMOTE_ERROR_CODES.permissionDenied,
      status: 403,
      code: REMOTE_ERROR_CODES.permissionDenied,
    },
    {
      fault: "host reports a known conflict",
      detail: REMOTE_ERROR_CODES.sessionWorkspaceUnavailable,
      status: 409,
      code: REMOTE_ERROR_CODES.sessionWorkspaceUnavailable,
    },
    {
      fault: "host returns a witnessed code the desktop has never seen",
      detail: "fixture-future-read-refusal",
      category: "ineligible",
      status: 409,
      code: REMOTE_ERROR_CODES.sessionUnavailable,
    },
    {
      fault: "owner read failed",
      detail: "Unexpected I/O failure at /fixture/private/path",
      status: 500,
      code: REMOTE_ERROR_CODES.requestFailed,
    },
    { fault: "session removed", status: 403, code: REMOTE_ERROR_CODES.workspaceNotAuthorized },
    { fault: "catalog read failed", status: 500, code: REMOTE_ERROR_CODES.requestFailed },
    { fault: "workspace removed", status: 403, code: REMOTE_ERROR_CODES.workspaceNotAuthorized },
    { fault: "registry read failed", status: 500, code: REMOTE_ERROR_CODES.requestFailed },
  ] as const;

  it.each(
    ["codex", "managed"].flatMap((route) =>
      ownerWaitFailures.flatMap((failure) =>
        [false, true].map((revoked) => ({ route, revoked, ...failure })),
      ),
    ),
  )(
    "checks the original LAN grant after $route owner-wait $fault (revoked=$revoked)",
    async ({ route, revoked, ...failure }) => {
      const { fault, status, code } = failure;
      const detail = "detail" in failure ? failure.detail : undefined;
      const category = "category" in failure ? failure.category : undefined;
      const host = await fixture({ lan: true });
      const service = host.service;
      const device = await host.device("send-only");
      const sessionId = "codex:allowed";
      const waiting = {
        id: "personal-wait",
        status: "pending",
        reason: "codex-waiting-for-owner",
        ownerWait: true,
        ownerWaitDeviceId: device.id,
        ownerWaitWorkspaceId: "allowed",
        input: [{ type: "text", text: "Waiting message" }],
        actions: { delete: { available: true } },
      };
      host.queues.set(sessionId, [structuredClone(waiting)]);
      const { dataDir, sessionRequest, workspaceRequest } = service.options;
      const source = await registeredReadDeliverySource(dataDir, join(dataDir, "allowed"), {
        sessionId,
        workspaceId: "allowed",
      });
      const catalogSession = service.catalogSession.bind(service);
      let ownerRead = false;
      const faultReached = vi.fn(async () => {
        if (revoked) await service.request({ operation: "revoke", id: device.id });
      });
      vi.spyOn(service, "catalogSession").mockImplementation(async (id) => {
        if (ownerRead && (fault === "session removed" || fault === "catalog read failed")) {
          await faultReached();
          if (fault === "session removed") return undefined;
          throw new Error("Directory read failed");
        }
        return catalogSession(id);
      });
      service.options.workspaceRequest = async () => {
        if (ownerRead && (fault === "workspace removed" || fault === "registry read failed")) {
          await faultReached();
          if (fault === "workspace removed") return [];
          throw new Error("Registry read failed");
        }
        return workspaceRequest!();
      };
      const prepare = vi.fn();
      const cancel = vi.fn();
      const candidateIds: string[] = [];
      service.options.readDelivery = {
        dataDir,
        connect: () => ({
          current: () => true,
          async request<T>(method: string, params: unknown): Promise<T> {
            if (method === READ_DELIVERY_CANCEL) return cancel(params) as T;
            if (method === READ_DELIVERY_PREPARE) return prepare(params) as T;
            if (method !== READ_DELIVERY_READ) throw new Error("Unexpected read delivery method");
            const input = params as HostSessionRequest;
            const result = await sessionRequest!(input);
            if (input.host.request.operation === "queue-list") {
              ownerRead = true;
              if (detail) {
                await faultReached();
                throw new RuntimeRequestError({
                  code: -32000,
                  message: "Owner read failed",
                  data: { detail, ...(category && { readRefusal: { code: detail, category } }) },
                });
              }
            }
            const id = randomUUID();
            candidateIds.push(id);
            const target = readDeliveryTarget(params);
            return {
              result,
              target,
              candidate: { id, instance: "test-host", target, source },
            } as T;
          },
        }),
      };
      const response = await device.http(`/${route}/capabilities?sessionId=${sessionId}`);
      expect(ownerRead).toBe(true);
      expect(faultReached).toHaveBeenCalledOnce();
      expect(candidateIds).toHaveLength(detail ? 1 : 2);
      expect(prepare).not.toHaveBeenCalled();
      expect(cancel.mock.calls).toEqual(candidateIds.map((candidate) => [{ candidate }]));
      expect(host.dispatched).toEqual([]);
      expect(host.queues.get(sessionId)).toEqual([waiting]);
      expect(response).toEqual(
        revoked
          ? { status: 401, body: { error: REMOTE_ERROR_CODES.accessEnded } }
          : { status, body: { error: code, ...(category && { reason: detail }) } },
      );
    },
  );

  it.each(
    ["codex", "managed"].flatMap((route) =>
      (
        [
          "both current",
          "empty owner wait",
          "stale capabilities",
          "stale owner wait",
          "stale empty owner wait",
        ] as const
      ).map((scenario) => ({ route, scenario })),
    ),
  )(
    "consumes both LAN owner-wait observations together on $route when $scenario",
    async ({ route, scenario }) => {
      const host = await fixture({ lan: true });
      const device = await host.device("send-only");
      const sessionId = "codex:allowed";
      const empty = scenario === "empty owner wait" || scenario === "stale empty owner wait";
      const waiting = [
        {
          id: "personal-wait",
          status: "pending",
          reason: "codex-waiting-for-owner",
          ownerWait: true,
          ownerWaitDeviceId: device.id,
          ownerWaitWorkspaceId: "allowed",
          input: [{ type: "text", text: "Waiting message" }],
          actions: { delete: { available: true } },
        },
      ];
      host.queues.set(sessionId, empty ? [] : waiting);
      const { dataDir, sessionRequest } = host.service.options;
      const source = await registeredReadDeliverySource(dataDir, join(dataDir, "allowed"), {
        sessionId,
        workspaceId: "allowed",
      });
      const authority = openReadDeliveryAuthority(dataDir);
      const observations = new Map<string, string>();
      const prepared: string[] = [];
      let invalid = "";
      host.service.options.readDelivery = {
        dataDir,
        connect: () => ({
          current: () => true,
          async request<T>(method: string, params: unknown): Promise<T> {
            if (method === READ_DELIVERY_READ) {
              const input = params as HostSessionRequest;
              const target = readDeliveryTarget(params);
              if (!target) throw new Error("The read must identify its role");
              const operation = target.operation;
              const id = randomUUID();
              observations.set(id, operation);
              return {
                result: { ...((await sessionRequest!(input)) as object), sessionId },
                target,
                candidate: {
                  id,
                  instance: authority.instance,
                  target,
                  source:
                    empty && target.role === "owner-wait"
                      ? {
                          kind: "owner-wait-empty",
                          directories: [],
                          storage: source.storage,
                          sessionId,
                          workspaceId: "allowed",
                        }
                      : source,
                },
              } as T;
            }
            if (method === READ_DELIVERY_PREPARE) {
              const { candidate, binding } = params as { candidate: string; binding: string };
              const operation = observations.get(candidate)!;
              const ticket = authority.register(binding, () => operation !== invalid);
              prepared.push(operation);
              if (prepared.length === 2 && scenario.startsWith("stale"))
                authority.write(() => {
                  invalid = scenario === "stale capabilities" ? "capabilities" : "queue-list";
                  return { outcome: "committed", value: undefined };
                });
              return ticket as T;
            }
            if (method === READ_DELIVERY_CANCEL) return undefined as T;
            throw new Error(`Unexpected private method ${method}`);
          },
        }),
      };
      try {
        const result = await device.http(`/${route}/capabilities?sessionId=${sessionId}`);
        expect(prepared, JSON.stringify(result)).toEqual(["capabilities", "queue-list"]);
        if (scenario === "both current" || scenario === "empty owner wait")
          expect(result).toMatchObject({
            status: 200,
            body: {
              features: {
                "queue-list": { available: !empty },
                "queue-delete": { available: !empty },
                "queue-add": { available: false },
              },
            },
          });
        else
          expect(result).toEqual({
            status: 409,
            body: { error: REMOTE_ERROR_CODES.sessionUnavailable },
          });
        expect(await device.http(`/managed/queue?sessionId=${sessionId}`)).toMatchObject({
          status: 403,
        });
        expect(host.dispatched).toEqual([]);
      } finally {
        authority.close();
      }
    },
  );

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

  it("ignores report-only control options in a paired device request", async () => {
    const host = await fixture();
    const device = await host.device("full");
    expect(
      await device.control(providers[0], "allowed", "send", "/send", {
        report: { beforeDispatch: "claimed report callback" },
        requireManaged: true,
        host: { report: true, requireManaged: true },
      }),
    ).toMatchObject({ status: 200, body: { accepted: true } });
    expect(host.hostDispatches).toHaveLength(1);
    const dispatch = host.hostDispatches[0]!;
    for (const key of ["report", "requireManaged", "host"]) {
      expect(dispatch).not.toHaveProperty(key);
      expect(dispatch.request).not.toHaveProperty(key);
    }
  });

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
