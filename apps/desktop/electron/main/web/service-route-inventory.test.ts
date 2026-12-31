// @vitest-environment node
import {
  CONVERSATION_PROTOCOL_VERSION,
  HISTORY_SEARCH_METHODS,
  REMOTE_HEADERS,
  REMOTE_LEGACY_CODEX,
  REMOTE_ROUTE,
  REMOTE_ROUTE_BASE,
  REMOTE_ROUTE_SPECS,
  RUNTIME_METHODS,
} from "@agentkib/runtime-protocol";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { WebSocket } from "ws";
import { ConversationHub } from "../conversation-hub";
import { NotificationPolicyStore } from "../push/policy";
import { WebAccessService } from "./service";

const sessionId = "a".repeat(64);
const receiptId = "00000000-0000-0000-0000-000000000001";
const sessionQuery = `?sessionId=${sessionId}`;
const workspaceQuery = "?workspaceId=fixture";
const sessionFileQuery = `${workspaceQuery}&sessionId=${sessionId}`;
const operationReply = (operation: string) => ({ fixtureOperation: operation });
type Route = keyof typeof REMOTE_ROUTE;
const ok = (body: object) => ({ status: 200, body });
const refusal = (status: number, error: string) => ({ status, body: { error } });
const invalidInput = refusal(400, "invalid_input");
const ownerRequired = refusal(403, "owner_required");
const staleBoot = refusal(409, "stale_boot");
const policyReply = ok({ policy: { enabled: true } });
const read = (operation: string) => ok(operationReply(operation));
const sessionRead = <T>(result: T) => [sessionQuery, result] as const;

// The response or route-specific validation must distinguish the handler from the
// gateway. The registered 404 for a disabled optional capability is intentional.
const get = {
  info: [
    "",
    ok({ transport: "local", conversationProtocolVersion: CONVERSATION_PROTOCOL_VERSION }),
  ],
  access: ["", ok({ status: "approved", device: { name: "Route inventory" } })],
  catalog: ["", ok({ sessions: [{ id: sessionId }] })],
  events: sessionRead(ok({ ...operationReply("events"), events: [] })),
  live: sessionRead(ok({ ...operationReply("live"), revision: 1 })),
  readState: sessionRead(read("read-state")),
  sessionImages: sessionRead(refusal(400, "invalid_image_request")),
  sessionMedia: [`${sessionQuery}&mediaId=opaque-media`, refusal(404, "session-media-unavailable")],
  pushPolicy: ["", policyReply],
  sendWhileRunningPreference: ["", ok({ preference: null })],
  pushActivity: ["", ok({ activity: { waiting: 0, running: 0 } })],
  approvalAudit: ["?limit=0", refusal(400, "invalid_approval_audit_query")],
  approvalRules: ["", refusal(404, "capability_unavailable")],
  historyStatus: ["", read(HISTORY_SEARCH_METHODS.status)],
  attachments: sessionRead(ok({ attachments: [] })),
  codexCapabilities: sessionRead(read("capabilities")),
  codexQueue: sessionRead(ok({ sessionId, data: [] })),
  codexSessionSettings: sessionRead(ok({ sessionId, current: {}, writable: {} })),
  codexGoals: sessionRead(ok({ sessionId, actions: { set: { available: false } } })),
  codexContextOptions: sessionRead(ok({ sessionId, resources: expect.any(Array) })),
  managedOptions: ["?agent=unsupported", refusal(400, "invalid_agent")],
  managedCapabilities: sessionRead(read("capabilities")),
  managedInspect: sessionRead(read("inspect")),
  managedContext: sessionRead(read("context")),
  managedResumeCommand: sessionRead(refusal(503, "codex_context_unavailable")),
  managedSettings: sessionRead(ok({ sessionId, current: {}, writable: {} })),
  managedQueue: sessionRead(ok({ sessionId, paused: false, data: [] })),
  managedGoals: sessionRead(ok({ sessionId, actions: { set: { available: false } } })),
  managedResources: sessionRead(ok({ sessionId, resources: expect.any(Array) })),
  managedProjectAgent: [`${sessionQuery}&operation=unsupported`, refusal(400, "invalid_operation")],
  filesWorkspaces: ["", ok({ workspaces: [{ id: "fixture", name: "Fixture" }] })],
  filesList: [workspaceQuery, ok({ entries: [{ name: "fixture.txt", kind: "file" }] })],
  filesText: [sessionFileQuery, invalidInput],
  artifacts: [sessionFileQuery, ok({ artifacts: [] })],
  artifactsResolve: [sessionFileQuery, invalidInput],
  diff: [workspaceQuery, read("diff")],
  subagents: sessionRead(read("subagents")),
  subagentEvents: [`${sessionQuery}&subagentId=wrong`, refusal(400, "invalid_subagent_id")],
  receipt: ["", ok({ found: false, requestId: receiptId })],
} as const satisfies Partial<Record<Route, readonly [string, object]>>;

const post = {
  abandonRequest: [{}, invalidInput],
  pushPolicy: [{}, policyReply],
  sendWhileRunningPreference: [{ preference: "steer" }, ok({ preference: "steer" })],
  readState: [{}, refusal(400, "invalid_read_state_request")],
  attachments: [{}, invalidInput],
  managedProjectAgent: [{ operation: "unsupported" }, invalidInput],
  approvalRulesRevoke: [{}, refusal(400, "invalid_agent")],
  sessionPin: [{}, refusal(400, "invalid_session_pin_request")],
  historySearch: [{ query: "fixture" }, read(HISTORY_SEARCH_METHODS.query)],
  historyLocate: [{}, refusal(400, "invalid_history_reference")],
  historyReferences: [{}, refusal(400, "invalid_history_references")],
  historyConfigure: [{}, ownerRequired],
  historyClear: [{}, ownerRequired],
  historyRebuild: [{}, ownerRequired],
  devinTerminal: [{}, ownerRequired],
  pair: [{}, refusal(409, "already_paired")],
  pairCancel: [{}, ok({ ok: true })],
  accountBinding: [{ sessionId: receiptId }, ok({ bound: false, reason: "account_unavailable" })],
  pushSubscribe: [{}, refusal(400, "invalid_push_subscription")],
  pushUnsubscribe: [{}, ok({ subscribed: false })],
  logout: [{}, ok({ ok: true })],
  send: [{ requestId: receiptId }, invalidInput],
  stop: [{ requestId: receiptId }, invalidInput],
  approve: [{ requestId: receiptId }, invalidInput],
  answer: [{ requestId: receiptId }, invalidInput],
  codexQueueDelete: [{}, invalidInput],
  codexGoalSet: [{}, invalidInput],
  codexGoalPause: [{}, invalidInput],
  codexGoalResume: [{}, invalidInput],
  codexGoalClear: [{}, invalidInput],
  managedCreate: [{ requestId: receiptId }, staleBoot],
  managedRelease: [{ requestId: receiptId }, staleBoot],
  managedReconcile: [{ requestId: receiptId }, staleBoot],
  managedAction: [{ operation: "rename" }, invalidInput],
  managedSettingsPrepare: [{ sessionId }, staleBoot],
  artifactTickets: [{ workspaceId: "fixture" }, invalidInput],
  livePreviewTickets: [{}, invalidInput],
  attachmentsDelete: [{}, invalidInput],
  codexInspect: [{}, invalidInput],
} as const satisfies Partial<Record<Route, readonly [Record<string, unknown>, object]>>;

function cases<T>(table: Partial<Record<Route, T>>) {
  return Object.entries(table).map(([name, probe]) => ({
    name,
    path: REMOTE_ROUTE[name as Route],
    probe,
  }));
}

let root: string | undefined;
let host: WebAccessService | undefined;
let origin: string;
let browser: Awaited<ReturnType<typeof pairBrowser>>;
const url = (path: string) => `${origin}${REMOTE_ROUTE_BASE}${path}`;

async function exchange(path: string, input?: Record<string, unknown>, headers?: HeadersInit) {
  const response = await fetch(url(path), {
    method: input === undefined ? "GET" : "POST",
    headers,
    body: input === undefined ? undefined : JSON.stringify(input),
    signal: AbortSignal.timeout(5000),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
    cookie: response.headers.get("set-cookie")?.split(";")[0],
  };
}

async function pairBrowser() {
  const bootstrap = await exchange(REMOTE_ROUTE.access);
  expect(bootstrap).toMatchObject({ status: 200, body: { csrfToken: expect.any(String) } });
  expect(bootstrap.cookie).toBeDefined();
  const headers = {
    Cookie: bootstrap.cookie!,
    Origin: origin,
    "Content-Type": "application/json",
    "X-CSRF-Token": String(bootstrap.body.csrfToken),
    [REMOTE_HEADERS.protocol]: String(CONVERSATION_PROTOCOL_VERSION),
  };
  const { code } = await host!.request({ operation: "generate-code", access: "full" });
  const request = (path: string, input?: Record<string, unknown>) => exchange(path, input, headers);
  expect(
    await request(REMOTE_ROUTE.pair, { name: "Route inventory", code: code?.value }),
  ).toMatchObject({
    status: 200,
    body: { status: "approved" },
  });
  return { headers, request };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "agentkib-web-route-inventory-"));
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", resolve);
  });
  const { port } = reservation.address() as AddressInfo;
  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  await writeFile(join(workspace, "fixture.txt"), "Synthetic file");
  const workspaces = [{ id: "fixture", path: workspace, name: "Fixture" }];
  const sessions = [
    { id: sessionId, workspace_id: "fixture", agent: "codex", availability: "readable" },
  ];
  const policy = new NotificationPolicyStore(root);
  await policy.initialize();
  host = new WebAccessService({
    conversationHub: new ConversationHub(async (method) =>
      method === RUNTIME_METHODS.sessionsUnsubscribe
        ? { removed: true }
        : { subscriptionId: "fixture-subscription", cursor: "fixture-cursor", events: [] },
    ),
    dataDir: root,
    staticDir: root,
    addresses: () => [],
    workspaceRequest: async () => workspaces,
    historyRequest: async (method) => operationReply(method),
    receiptRequest: async ({ requestId }) => ({ found: false, requestId }),
    notificationPolicy: policy,
    sendWhileRunningPreference: async (input) => ({ preference: input.preference ?? null }),
    verifiedCodex: true,
    verifiedExperimental: true,
    sessionRequest: async ({ host: { request } }) => {
      const operation = String(request.operation);
      switch (operation) {
        case "catalog":
          return { indexEnabled: true, sessions, workspaces };
        case "events":
          return { ...operationReply(operation), events: [] };
        case "live":
          return { ...operationReply(operation), sessionId, status: "idle", revision: 1 };
        default:
          return operationReply(operation);
      }
    },
  });
  await host.initialize();
  const listening = await host.request({
    operation: "configure",
    enabled: true,
    port,
    externalOrigin: "",
    experimentalEnabled: true,
    allowedWorkspaceIds: ["fixture"],
  });
  expect(listening).toMatchObject({ running: true });
  origin = listening.localUrl;
  browser = await pairBrowser();
});

afterAll(async () => {
  try {
    await host?.dispose();
  } finally {
    if (root) await rm(root, { recursive: true, force: true });
  }
});

it("covers every registered HTTP method and route, plus the dynamic receipt and socket", () => {
  expect(
    cases(get)
      .map(({ path }) => path)
      .sort(),
  ).toEqual(
    [
      ...Object.keys(REMOTE_ROUTE_SPECS.GET).filter((path) => path !== REMOTE_ROUTE.stream),
      REMOTE_ROUTE.receipt,
    ].sort(),
  );
  expect(
    cases(post)
      .map(({ path }) => path)
      .sort(),
  ).toEqual(Object.keys(REMOTE_ROUTE_SPECS.POST).sort());
  expect(
    new Set([
      ...cases(get).map(({ path }) => path),
      ...cases(post).map(({ path }) => path),
      REMOTE_ROUTE.stream,
      REMOTE_ROUTE.socket,
    ]),
  ).toEqual(new Set(Object.values(REMOTE_ROUTE)));
});

it.each(cases(get))("dispatches GET $path", async ({ path, probe: [query, expected] }) => {
  expect(await browser.request(path.replace("{requestId}", receiptId) + query)).toMatchObject(
    expected,
  );
});

it.each(cases(post))("dispatches POST $path", async ({ name, path, probe: [input, expected] }) => {
  const client = name === "logout" ? await pairBrowser() : browser;
  expect(await client.request(path, input)).toMatchObject(expected);
});

it.each(REMOTE_LEGACY_CODEX.postOperations)(
  "dispatches legacy Codex POST %s",
  async (operation) => {
    expect(await browser.request(REMOTE_LEGACY_CODEX.prefix + operation, {})).toMatchObject(
      invalidInput,
    );
  },
);

it.each([
  [REMOTE_ROUTE.historyConfigure, { enabled: true }, HISTORY_SEARCH_METHODS.configure],
  [REMOTE_ROUTE.historyClear, {}, HISTORY_SEARCH_METHODS.clear],
  [REMOTE_ROUTE.historyRebuild, {}, HISTORY_SEARCH_METHODS.refresh],
  [REMOTE_ROUTE.devinTerminal, { action: "login" }, "devin-terminal"],
] as const)("dispatches the trusted desktop POST %s", async (path, body, operation) => {
  expect(await host!.localRequest(path, body)).toMatchObject(read(operation));
});

it("opens the catalog stream and writes the ready event", async () => {
  const response = await fetch(
    url(`${REMOTE_ROUTE.stream}?protocolVersion=${CONVERSATION_PROTOCOL_VERSION}`),
    {
      headers: browser.headers,
      signal: AbortSignal.timeout(5000),
    },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.getReader();
  try {
    const decoder = new TextDecoder();
    let frames = "";
    while (!frames.includes("fixture-cursor")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      frames += decoder.decode(chunk.value, { stream: true });
    }
    expect(frames).toContain("event: session-ready");
    expect(frames).toContain("fixture-cursor");
  } finally {
    await reader.cancel();
  }
});

it("upgrades the registered WebSocket route and dispatches an authenticated read", async () => {
  const socket = new WebSocket(url(REMOTE_ROUTE.socket).replace(/^http/, "ws"), {
    headers: browser.headers,
    handshakeTimeout: 5000,
  });
  try {
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    const frame = once(socket, "message", { signal: AbortSignal.timeout(5000) });
    socket.send(
      JSON.stringify({
        id: "fixture",
        path: REMOTE_ROUTE.managedInspect + sessionQuery,
        csrfToken: browser.headers["X-CSRF-Token"],
        protocolVersion: CONVERSATION_PROTOCOL_VERSION,
      }),
    );
    const [data] = await frame;
    expect(JSON.parse(String(data))).toMatchObject({ id: "fixture", ...read("inspect") });
  } finally {
    socket.on("error", () => {});
    socket.terminate();
  }
});

it("keeps unknown paths on the 404 fallback", async () => {
  expect(await browser.request("/not-a-route" + sessionQuery)).toMatchObject(
    refusal(404, "not_found"),
  );
  expect(await browser.request("/not-a-route", {})).toMatchObject(refusal(404, "not_found"));
});

it("does not project the desktop provider account method through Web", async () => {
  expect(
    await browser.request("/agent-account", { agent: "codex", action: "login" }),
  ).toMatchObject(refusal(404, "not_found"));
  expect(
    await browser.request("/localRuntime.agentAccount", { agent: "antigravity", action: "status" }),
  ).toMatchObject(refusal(404, "not_found"));
});
