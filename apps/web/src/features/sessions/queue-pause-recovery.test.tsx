// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";
import { useEffect } from "react";
import { builtinEnvironments } from "vitest/runtime";
import {
  decodeApiError,
  WebClient,
  type ConversationClientBridge,
  type ConversationSessionSummary,
  type Live,
  type SessionCapabilities,
} from "@agentkib/web-client";
import { publishSessionInvalidation } from "@agentkib/conversation-state";
import { CodexHostQueue } from "../../../../../packages/backend/src/agents/codex/codex-host-queue";
import { LeadReportUsageLimit } from "../../../../../packages/backend/src/message-lead-reports";
import { projectCatalogRoles } from "../../../../../packages/backend/src/orchestration-notifications";
import { OrchestrationService } from "../../../../../packages/backend/src/orchestration-service";
import { RUNTIME_METHODS } from "../../../../../packages/runtime-protocol/src/index";
import { WebAccessService } from "../../../../desktop/electron/main/web/service";
import { createProtectedLeadFixture } from "../../../../desktop/test/fixtures/protected-lead-resume";
// Run the real host in Node, and install DOM globals before importing the renderer.
const dom = await builtinEnvironments.jsdom.setup(globalThis, {});
window.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};
afterAll(() => dom.teardown(globalThis));

const { act, cleanup, fireEvent, within } = await import("@testing-library/react");
const view = () => within(document.body);
const { render } = await import("@/features/conversation/web-reader-test-utils");
const { SessionProvider, useSession } = await import("@/features/conversation/web-session-context");
const { SessionReader } =
  await import("@/features/conversation/features/sessions/web-session-reader");
const { SessionWorkspace } = await import("./session-workspace");

vi.mock("@tanstack/react-router", () => ({
  useLocation: ({ select }: { select: (location: { pathname: string }) => unknown }) =>
    select({ pathname: "/sessions/session" }),
  useRouter: () => ({ state: { location: { pathname: "/sessions/session" } } }),
  useNavigate: () => () => undefined,
  Outlet: () => <SessionReader />,
}));
vi.mock("@/features/conversation/features/catalog/session-catalog", () => ({
  SessionCatalog: () => null,
}));
vi.mock("@/features/conversation/features/history/web-history-search", () => ({
  WebHistorySearchTrigger: () => null,
  WebHistorySearchControls: () => null,
}));

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

const id = "session";
const workspaceId = "workspace";
const deviceId = "paired-browser";
const runtimeBootId = "runtime";
const owner = { sessionId: id, deviceId, workspaceId };
const cursor = "test-cursor";

function row(agent: ConversationSessionSummary["agent"]) {
  return {
    id,
    title: "Queue test",
    agent,
    workspace_id: workspaceId,
    availability: "readable",
    archived: false,
    sidechain: false,
  } satisfies Partial<ConversationSessionSummary>;
}

function idle(executionMode: Live["executionMode"]): Live {
  return {
    sessionId: id,
    workspaceId,
    revision: 4,
    status: "idle",
    executionMode,
    runtimeBootId,
    sendEnabled: true,
    stopEnabled: false,
    approvals: [],
    questions: [],
  };
}

function Workspace({ manualNavigation }: { manualNavigation: boolean }) {
  const { access, sessions, selected, choose, leaveSession, page } = useSession();
  useEffect(() => {
    if (!manualNavigation && access?.status === "approved" && sessions.length && !selected)
      void choose(id);
  }, [access?.status, sessions.length, selected, choose, manualNavigation]);
  return (
    <>
      {manualNavigation && access?.status === "approved" && sessions.length > 0 && (
        <button type="button" onClick={selected ? leaveSession : () => void choose(id)}>
          {selected ? "Leave session" : "Open session"}
        </button>
      )}
      {page && selected && <SessionWorkspace />}
    </>
  );
}

async function mountReader(
  live: Live,
  readSessions: () => unknown[],
  endpoint: (path: string, input: unknown) => Promise<unknown>,
  {
    send = true,
    capabilities,
    manualNavigation = false,
    hostRequest,
  }: {
    send?: boolean;
    capabilities?: SessionCapabilities | (() => SessionCapabilities);
    manualNavigation?: boolean;
    hostRequest?: (path: string, body?: unknown) => Promise<unknown>;
  } = {},
) {
  const writes = vi.fn<(operation: string, input: unknown) => void>();
  const readBack = vi.fn<(path: string) => void>();
  const request: ConversationClientBridge["request"] = async <T,>(path: string, body?: unknown) => {
    const route = path.split("?")[0]!;
    if (route === "live" || route.endsWith("/queue")) readBack(route);
    if (route === "managed/action" || (route === "managed/project-agent" && body))
      writes(route, body);
    if (hostRequest && (route === "access" || route === "managed/project-agent"))
      return (await hostRequest(path, body)) as T;
    const response =
      route === "access"
        ? {
            status: "approved",
            protocolVersion: 2,
            projectAgentResumeGuardVersion: 1,
            csrfToken: "test",
            bootId: runtimeBootId,
            experimentalEnabled: true,
            device: {
              id: deviceId,
              attachments: true,
              files: true,
              name: "Browser",
              accessMode: send ? "full" : undefined,
              send,
              manage: send,
              approve: send,
              advancedControl: true,
            },
          }
        : route === "catalog"
          ? {
              indexEnabled: true,
              sessions: readSessions(),
              workspaces: [{ id: workspaceId, name: "Project", path: "/project" }],
            }
          : route === "events"
            ? {
                events: [{ id: "history", kind: "agent-message", content: "Saved history" }],
                warnings: [],
              }
            : route === "live"
              ? { ...live }
              : route.endsWith("capabilities")
                ? typeof capabilities === "function"
                  ? capabilities()
                  : (capabilities ?? { ...live, features: { send: { available: true } } })
                : await endpoint(route, body);
    return response as T;
  };
  const client = new WebClient(
    undefined,
    { type: "same-origin" },
    {
      request,
      uploadAttachment: vi.fn(),
      stream(sessionId, handlers) {
        let closed = false;
        queueMicrotask(() => {
          if (closed) return;
          handlers.open();
          if (sessionId)
            handlers.event(
              "session-event",
              JSON.stringify({
                protocolVersion: 2,
                subscriptionId: sessionId,
                sessionId,
                runtimeBootId,
                epoch: "test",
                seq: 0,
                cursor,
                type: "snapshot",
                payload: { live },
              }),
            );
          handlers.event("session-ready", JSON.stringify({ cursor }));
        });
        return () => {
          closed = true;
        };
      },
    },
  );
  render(
    <SessionProvider client={client} embedded initialLocale="en-US">
      <Workspace manualNavigation={manualNavigation} />
    </SessionProvider>,
  );
  if (manualNavigation)
    fireEvent.click(await view().findByRole("button", { name: "Open session" }));
  await view().findByText("Saved history");
  return { client, writes, readBack };
}

async function tempDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "queue-pause-ui-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

type LeadProjection = {
  lead: {
    paused: boolean;
    reason: string | null;
    resumeGuard?: { version: 1; pauseId: string; context: string };
  };
  resumeGuardVersion?: 1;
  resumeOutcome?: string;
};
type Json = Record<string, unknown>;

function enabledButton(name: string, root = document.body) {
  return new Promise<HTMLButtonElement>((resolve) => {
    const observe = () => {
      const element = within(root).queryByRole<HTMLButtonElement>("button", { name });
      if (!element || element.disabled || element.getAttribute("aria-disabled") === "true") return;
      observer.disconnect();
      resolve(element);
    };
    const observer = new MutationObserver(observe);
    onTestFinished(() => observer.disconnect());
    observer.observe(root, { subtree: true, childList: true, attributes: true });
    observe();
  });
}

async function pairedLeadHost(
  live: Live,
  beforeResume: (
    request: Json,
    leadRequest: <T>(body: Json) => Promise<T>,
    revokeCaller: () => Promise<void>,
  ) => Promise<void>,
  projectAccess?: (access: Json) => Json,
) {
  const { directory, workspace, handshake, rpc, leadRequest } = await createProtectedLeadFixture({
    sessionId: id,
    workspaceId,
    live,
  });

  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const bound = listener.address();
  if (!bound || typeof bound === "string") throw new Error("expected a loopback listener");
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  const port = bound.port;
  const origin = `http://127.0.0.1:${port}`;
  const httpPath = `${origin}/api/web/v1`;
  let pairedDeviceId: string | undefined;
  const service = new WebAccessService({
    dataDir: join(directory, "web"),
    staticDir: directory,
    scopeRuntime: () => handshake,
    runtimeRequest: (params) => rpc(RUNTIME_METHODS.webRequest, params),
    sessionRequest: async (params) => {
      const { request } = params.host;
      if (
        request.operation === "lead-resume" ||
        request.operation === "lead-resume-if-paused" ||
        request.operation === "lead-reauthorize-if-paused"
      )
        await beforeResume(request, leadRequest, async () => {
          if (!pairedDeviceId) throw new Error("Expected an approved paired device");
          await service.request({ operation: "revoke", id: pairedDeviceId });
        });
      return rpc(RUNTIME_METHODS.sessionRequest, params);
    },
    workspaceRequest: async () => [{ id: workspaceId, name: "Fixture workspace", path: workspace }],
    verifiedClaudeManaged: true,
  });
  onTestFinished(() => service.dispose());
  await service.initialize();
  await service.request({
    operation: "configure",
    enabled: true,
    port,
    externalOrigin: "",
    experimentalEnabled: true,
    allowedWorkspaceIds: [workspaceId],
  });
  const firstAccess = await fetch(`${httpPath}/access`);
  const cookie = firstAccess.headers.getSetCookie()[0]!.split(";")[0]!;
  const { csrfToken } = await firstAccess.json();
  const headers = {
    Cookie: cookie,
    Origin: origin,
    "X-CSRF-Token": csrfToken,
    "X-AgentKib-Protocol": "2",
    "Content-Type": "application/json",
  };
  const pairing = await service.request({ operation: "generate-code", access: "full" });
  const paired = await fetch(`${httpPath}/pair`, {
    method: "POST",
    headers,
    body: JSON.stringify({ code: pairing.code!.value, name: "Fixture browser" }),
  });
  const approval = await paired.json();
  expect(approval).toMatchObject({
    status: "approved",
    device: { accessMode: "full", id: expect.any(String) },
  });
  const deviceId: string = approval.device.id;
  pairedDeviceId = deviceId;
  const delivered: Array<{ status: number; value: unknown }> = [];
  const displayed: LeadProjection[] = [];
  const commandWaiters = new Map<number, () => void>();
  let settledCommands = 0;
  const commandFinished = (count: number) => {
    if (settledCommands >= count) return Promise.resolve();
    return new Promise<void>((resolve) => commandWaiters.set(count, resolve));
  };
  const pairedClient = new WebClient(async (target, options) => {
    if (typeof target !== "string") throw new Error("Expected an HTTP route");
    const requestHeaders = new Headers(options?.headers);
    requestHeaders.set("Cookie", cookie);
    requestHeaders.set("Origin", origin);
    const response = await fetch(new URL(target, origin), { ...options, headers: requestHeaders });
    if (projectAccess && target === "/api/web/v1/access" && response.ok)
      return Response.json(projectAccess(await response.json()), { headers: response.headers });
    if (target.startsWith("/api/web/v1/managed/project-agent")) {
      const value: unknown = await response.clone().json();
      if (options?.method === "POST") {
        delivered.push({ status: response.status, value });
      } else if (response.ok) {
        displayed.push(value as LeadProjection);
      }
    }
    return response;
  });
  await pairedClient.access();
  const request = async (path: string, body?: unknown) => {
    try {
      return await pairedClient.request(path, body);
    } finally {
      if (body !== undefined && path === "managed/project-agent") {
        settledCommands++;
        commandWaiters.get(settledCommands)?.();
        commandWaiters.delete(settledCommands);
      }
    }
  };
  return { request, delivered, displayed, leadRequest, commandFinished, service, deviceId };
}

it("rejects a rendered Lead resume before dispatch when its paired write grant changes and returns during catalog lookup", async () => {
  const live = idle("claude-managed");
  const runtimeCommands: string[] = [];
  const host = await pairedLeadHost(live, async ({ operation }) => {
    runtimeCommands.push(String(operation));
  });
  const catalog = (await host.request("catalog")) as { sessions: ConversationSessionSummary[] };
  const { writes } = await mountReader(
    live,
    () => catalog.sessions,
    async () => ({ available: false, data: [] }),
    { hostRequest: host.request },
  );
  const resume = await enabledButton("Resume delegation");
  const previous = await host.leadRequest<LeadProjection>({ operation: "lead-status" });
  expect(previous.lead).toMatchObject({ paused: true, reason: "user-paused" });
  const catalogSession = host.service.catalogSession.bind(host.service);
  let changedGrant = false;
  vi.spyOn(host.service, "catalogSession").mockImplementation(async (sessionId, ...args) => {
    const session = await catalogSession(sessionId, ...args);
    if (writes.mock.calls.length === 1 && !changedGrant) {
      expect(session).toBeTruthy();
      changedGrant = true;
      await host.service.request({ operation: "set-access", id: host.deviceId, access: "read" });
      await host.service.request({ operation: "set-access", id: host.deviceId, access: "full" });
    }
    return session;
  });

  await act(async () => {
    fireEvent.click(resume);
    await host.commandFinished(1);
  });

  expect(changedGrant).toBe(true);
  expect(runtimeCommands).toEqual([]);
  expect(host.delivered).toEqual([{ status: 409, value: { error: "access_changed" } }]);
  expect((await host.leadRequest<LeadProjection>({ operation: "lead-status" })).lead).toEqual(
    previous.lead,
  );
});

it.each([
  "same reason re-pause",
  "new authorization pause",
  "caller revoked",
  "same pause",
  "before click",
] as const)("only consumes the rendered Lead pause over paired HTTP after %s", async (change) => {
  const live = idle("claude-managed");
  const observations: LeadProjection[] = [];
  const host = await pairedLeadHost(live, async (request, leadRequest, revokeCaller) => {
    if (request.operation === "lead-reauthorize-if-paused") return;
    if (change === "same reason re-pause") {
      await leadRequest({ operation: "lead-resume", authorizedWorkspaceIds: [workspaceId] });
      await leadRequest({ operation: "lead-pause" });
    } else if (change === "new authorization pause") {
      await leadRequest({ operation: "schedule-invalidate" });
    } else if (change === "caller revoked") {
      await revokeCaller();
    }
    observations.push(await leadRequest<LeadProjection>({ operation: "lead-status" }));
  });
  const catalog = (await host.request("catalog")) as { sessions: ConversationSessionSummary[] };
  expect(catalog).toMatchObject({
    sessions: [
      expect.objectContaining({
        id,
        availability: "readable",
        orchestration: expect.objectContaining({ paused: true }),
      }),
    ],
  });
  const { writes } = await mountReader(
    live,
    () => catalog.sessions,
    async () => ({ available: false, data: [] }),
    { hostRequest: host.request },
  );
  const resume = await enabledButton("Resume delegation");
  const displayedGuard = host.displayed.at(-1)?.lead.resumeGuard;
  if (change === "before click") {
    await host.leadRequest({ operation: "lead-resume", authorizedWorkspaceIds: [workspaceId] });
    await host.leadRequest({ operation: "lead-pause" });
    fireEvent.click(resume);
    await view().findByText(/Delegation state changed/);
    expect(writes).not.toHaveBeenCalled();
    expect(view().getByText(/Delegation state changed/)).toBeVisible();
    expect(observations).toHaveLength(0);
    expect(await host.leadRequest({ operation: "lead-status" })).toMatchObject({
      lead: { paused: true, reason: "user-paused" },
    });
    const newResume = await enabledButton("Resume delegation");
    expect(host.displayed.at(-1)?.lead.resumeGuard?.pauseId).not.toBe(displayedGuard?.pauseId);
    await act(async () => {
      fireEvent.click(newResume);
      await host.commandFinished(1);
    });
    expect(writes).toHaveBeenCalledOnce();
    expect(await host.leadRequest({ operation: "lead-status" })).toMatchObject({
      lead: { paused: false, reason: null },
    });
    return;
  }
  await act(async () => {
    fireEvent.click(resume);
    await host.commandFinished(1);
  });
  const final = await host.leadRequest<LeadProjection>({ operation: "lead-status" });
  expect(observations).toHaveLength(1);
  expect(writes).toHaveBeenCalledOnce();
  expect(writes).toHaveBeenCalledExactlyOnceWith("managed/project-agent", {
    sessionId: id,
    operation: "resume-if-paused",
    expectedPauseId: displayedGuard?.pauseId,
    expectedContext: displayedGuard?.context,
  });
  expect(displayedGuard).toBeDefined();
  if (change === "same pause") {
    expect(final.lead).toMatchObject({ paused: false, reason: null });
    expect(host.delivered).toEqual([
      expect.objectContaining({
        status: 200,
        value: expect.objectContaining({ resumeOutcome: "applied" }),
      }),
    ]);
    return;
  }
  expect(final.lead).toMatchObject({
    paused: true,
    reason: change === "new authorization pause" ? "authorization-changed" : "user-paused",
  });
  if (change === "caller revoked") {
    expect(host.delivered).toMatchObject([{ status: 401, value: { error: "access_ended" } }]);
    await expect(host.request("access")).resolves.toMatchObject({ status: "ended" });
    return;
  }
  expect(host.delivered).toEqual([
    expect.objectContaining({
      status: 409,
      value: expect.objectContaining({ error: "stale_state" }),
    }),
  ]);
  await view().findByText(/Delegation state changed/);
  expect(view().getByText(/Delegation state changed/)).toBeVisible();
  if (change === "new authorization pause") {
    fireEvent.click(view().getByRole("button", { name: "Session actions" }));
    const dialog = await view().findByRole("dialog");
    const reauthorize = await enabledButton("Reauthorize delegation", dialog);
    const authorizationGuard = host.displayed.at(-1)?.lead.resumeGuard;
    expect(authorizationGuard).toBeDefined();
    expect(authorizationGuard?.pauseId).not.toBe(displayedGuard?.pauseId);
    await act(async () => {
      fireEvent.click(reauthorize);
      await host.commandFinished(2);
    });
    expect(writes).toHaveBeenCalledTimes(2);
    expect(writes).toHaveBeenLastCalledWith("managed/project-agent", {
      sessionId: id,
      operation: "reauthorize-if-paused",
      expectedPauseId: authorizationGuard?.pauseId,
      expectedContext: authorizationGuard?.context,
    });
    expect(host.delivered[1]).toMatchObject({ status: 200, value: { resumeOutcome: "applied" } });
    expect(await host.leadRequest({ operation: "lead-status" })).toMatchObject({
      lead: { paused: false, reason: null },
    });
  }
});

it.each([undefined, 2])(
  "keeps paired recovery read-only with /access version %s",
  async (version) => {
    const live = idle("claude-managed");
    const host = await pairedLeadHost(
      live,
      async () => undefined,
      (response) => {
        const { projectAgentResumeGuardVersion: advertised, ...access } = response;
        expect(advertised).toBe(1);
        return version === undefined
          ? access
          : { ...access, projectAgentResumeGuardVersion: version };
      },
    );
    const approved = await host.request("access");
    expect(approved).toMatchObject({ status: "approved", device: { accessMode: "full" } });
    const status = await host.request(`managed/project-agent?sessionId=${id}`);
    expect(status).toMatchObject({ resumeGuardVersion: 1, lead: { resumeGuard: { version: 1 } } });
    const catalog = (await host.request("catalog")) as { sessions: ConversationSessionSummary[] };
    const { writes } = await mountReader(
      live,
      () => catalog.sessions,
      async () => ({ available: false, data: [] }),
      { hostRequest: host.request },
    );
    const upgrade = "Update AgentKib on the host to resume delegation here.";
    const button = await new Promise<HTMLButtonElement | null>((resolve) => {
      const observe = () => {
        const warning = view().queryByText(upgrade);
        const action = view().queryByRole<HTMLButtonElement>("button", {
          name: "Resume delegation",
        });
        if (!warning && (!action || action.disabled)) return;
        observer.disconnect();
        resolve(warning ? null : action);
      };
      const observer = new MutationObserver(observe);
      onTestFinished(() => observer.disconnect());
      observer.observe(document.body, { childList: true, subtree: true, attributes: true });
      observe();
    });
    if (button)
      await act(async () => {
        fireEvent.click(button);
        await host.commandFinished(1);
      });
    expect(writes).not.toHaveBeenCalled();
    expect(view().getByText(upgrade)).toBeVisible();
    expect(await host.leadRequest({ operation: "lead-status" })).toMatchObject({
      lead: { paused: true },
    });
  },
);

it.each([
  ["manual", "1 Worker reports waiting for delivery"],
  ["incomplete-reader", "1 Worker reports waiting for delivery"],
  ["revoked-after-catalog", "1 Worker reports waiting for delivery"],
  ["quota", "16 Worker reports waiting for delivery"],
  ["authorization", "16 Worker reports waiting for delivery"],
  ["partial", "Pending Worker report count unavailable"],
  ["active", "1 Worker reports waiting for delivery"],
  ["zero", "Project Agent delegation paused"],
  ["turn", "Delegation paused at the limit of automatic turns."],
  ["runaway", "Delegation paused at the limit of automatic turns."],
] as const)(
  "projects live Lead reports and %s recovery into the paired workspace",
  async (mode, label) => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const live = idle("claude-managed");
    const workerIds = Array.from({ length: 16 }, (_, index) => `worker-${index}`);
    const hasQuota = mode === "quota" || mode === "authorization" || mode === "partial";
    let releaseReport!: (value: boolean) => void;
    const delivery = new Promise<boolean>((resolve) => {
      releaseReport = resolve;
    });
    const reports = vi.fn(() => {
      if (hasQuota) throw new LeadReportUsageLimit("usage-limit", "user");
      return delivery;
    });
    const service = new OrchestrationService(
      await tempDirectory(),
      runtimeBootId,
      {
        control: async () => ({ accepted: true }),
        live: async () => ({ ...live }),
        events: async () => [],
        session: (key) => ({
          agent: key === id ? "claude-code" : "codex",
          workspaceId,
          title: key,
        }),
        managed: async () => true,
        workspaces: () => [{ id: workspaceId, name: "Project" }],
      },
      (key) => key === id,
      reports,
      () => {
        if (mode === "partial") throw new Error("count unavailable");
        return 0;
      },
    );
    onTestFinished(async () => {
      releaseReport(false);
      await service.close();
    });
    service.designate({ ...owner, scope: { maxAutoTurns: mode === "turn" ? 2 : 25 } });
    for (const worker of hasQuota ? workerIds : workerIds.slice(0, 1))
      await service.assignWorkers({ ...owner, workers: [worker] });
    if (
      mode === "manual" ||
      mode === "incomplete-reader" ||
      mode === "revoked-after-catalog" ||
      mode === "zero"
    )
      service.pause(id);
    if (mode === "turn") service.pause(id, "auto-turn-limit");
    if (mode === "runaway") {
      for (let turn = 0; turn < 30; turn++) expect(service.leadSelfTurn(id)).toBe(true);
      expect(service.leadSelfTurn(id)).toBe(false);
      expect(service.leadPauseReason(id)).toBe("auto-turn-runaway");
    }
    if (mode !== "zero" && mode !== "turn" && mode !== "runaway")
      await service.laneTurnEnded(
        workerIds[0]!,
        "first",
        "completed",
        20,
        undefined,
        "First report",
      );
    if (hasQuota) {
      now += 61_000;
      await service.catchUp();
      expect(service.leadPauseReason(id)).toBe("usage-limit");
      for (const worker of workerIds.slice(1))
        await service.laneTurnEnded(worker, worker, "completed", 20, undefined, worker);
      if (mode === "authorization") service.invalidateDevice(deviceId);
    }
    const catalog = () => {
      const roles =
        mode === "incomplete-reader"
          ? {
              roles(hidden: Set<string>) {
                const current = service.roles(hidden);
                const lead = current.get(id);
                if (lead?.role === "lead") current.set(id, { ...lead, workers: 0 });
                return current;
              },
            }
          : service;
      return projectCatalogRoles([row("claude-code")], roles).sessions;
    };
    const observedStatus = vi.fn();
    const resumeGuard = { version: 1, pauseId: randomUUID(), context: "a".repeat(64) };
    const { writes } = await mountReader(live, catalog, async (path, input) => {
      if (path === "managed/project-agent") {
        const action = !!input && "operation" in Object(input);
        if (action) service.resume(id, deviceId);
        else observedStatus(service.status(id)?.reason);
        const lead = await service.overview(id, workspaceId);
        return {
          lead: lead && { ...lead, ...(lead.reason === "user-paused" && { resumeGuard }) },
          capable: true,
          resumeGuardVersion: 1,
          ...(action && { resumeOutcome: "applied" }),
        };
      }
      return { available: false, data: [] };
    });
    expect(
      await view().findByText(label, { exact: mode !== "turn" && mode !== "runaway" }),
    ).toBeVisible();
    if (mode === "zero") expect(view().getByText(label).parentElement).toHaveTextContent(/paused$/);
    if (mode === "quota") expect(view().getByText(/needs your action/)).toBeVisible();
    if (mode === "partial")
      expect(view().queryByText("16 Worker reports waiting for delivery")).toBeNull();
    const resume = view().queryByRole("button", { name: "Resume delegation" });
    if (mode === "manual") {
      const button = await enabledButton("Resume delegation");
      expect(
        view().getByRole("list", { name: "Workers" }).querySelector("[data-delegation-member]"),
      ).toHaveAttribute("data-delegation-member", workerIds[0]);
      expect(view().getByRole("list", { name: "Workspace" })).toHaveTextContent("Project");
      await act(async () => fireEvent.click(button));
      expect(writes).toHaveBeenCalledExactlyOnceWith("managed/project-agent", {
        sessionId: id,
        operation: "resume-if-paused",
        expectedPauseId: resumeGuard.pauseId,
        expectedContext: resumeGuard.context,
      });
      expect(service.status(id)?.paused).toBe(false);
    } else if (mode === "incomplete-reader") {
      if (resume) await act(async () => fireEvent.click(resume));
      expect(writes).not.toHaveBeenCalled();
      expect(service.status(id)?.paused).toBe(true);
      expect(resume).toBeDisabled();
      expect(view().queryByRole("list", { name: "Workers" })).toBeNull();
    } else if (mode === "revoked-after-catalog") {
      const button = await enabledButton("Resume delegation");
      service.invalidateDevice(deviceId);
      expect(service.status(id)?.reason).toBe("authorization-changed");
      await act(async () => fireEvent.click(button));
      expect(writes).not.toHaveBeenCalled();
      expect(observedStatus).toHaveBeenCalledWith("authorization-changed");
      expect(service.status(id)?.reason).toBe("authorization-changed");
      expect(await view().findByText(/device’s access changed/i)).toBeVisible();
      expect(view().queryByRole("button", { name: "Resume delegation" })).toBeNull();
    } else if (mode !== "zero") {
      if (resume) await act(async () => fireEvent.click(resume));
      expect(writes).not.toHaveBeenCalled();
      expect(resume).toBeNull();
    }
  },
);

it.each([
  ["missing-manual", "Session queue paused · Reason unverified"],
  ["missing-authorization", "Session queue paused · Reason unverified"],
  ["operations", "Reason unverified"],
  ["stale_state", "Session state changed. Read it again."],
  ["authorization-changed", "Authorization required"],
  ["control-outcome-unconfirmed", "Check the unconfirmed operation"],
  ["session-busy", "Resume is blocked by the current turn"],
  ["quota-observation", "Waiting for quota"],
] as const)(
  "uses real queued input evidence and handles %s in the paired reader",
  async (result, label) => {
    const live = idle("codex-managed");
    const host = new CodexHostQueue(
      await tempDirectory(),
      runtimeBootId,
      () => ({ agent: "codex", workspaceId, nativeId: "native", enabled: true }),
      async () => ({ ...live }),
      async () => {
        throw new Error("A paused queued input must not dispatch");
      },
      () => undefined,
      { reconcile: async () => ({ outcome: "not-dispatched" }) },
      async () => ({ data: [], complete: true }),
    );
    const control = (operation: string, fields = {}) =>
      host.control(
        {
          operation,
          sessionId: id,
          requestId: crypto.randomUUID(),
          deviceId,
          runtimeBootId,
          expectedRevision: live.revision,
          experimentalEnabled: true,
          ...fields,
        },
        false,
        () => undefined,
      );
    await control("queue-add", { text: "My pending text" });
    const quota = result === "quota-observation";
    if (!quota) await control("queue-pause");
    expect(host.serial.list(id).reason ?? null).toBe(quota ? null : "user-paused");
    let operationsReread = false;
    const operations = result === "operations";
    const missingReason = operations || result.startsWith("missing");
    if (result === "missing-authorization") host.serial.invalidate(deviceId);
    const stored = host.serial.list(id);
    expect(stored.reason ?? null).toBe(
      quota ? null : result === "missing-authorization" ? "authorization-changed" : "user-paused",
    );
    const persisted = stored.data.map(({ requestId }) => requestId);
    const capabilities: SessionCapabilities = {
      sessionId: id,
      status: "idle",
      executionMode: "codex-managed",
      features: {
        send: { available: !operations },
        ...host.capabilityObservation(id, { ...live }, !operations),
      },
    };
    const projectQueue = () =>
      host
        .readPlan(id, 100, undefined, () => quota)!
        .list(async () => ({
          kind: "owner-wait",
          page: { data: [], complete: true, nextCursor: null },
        }));
    if (!missingReason) {
      const projected = await projectQueue();
      live.schedule = {
        paused: "paused" in projected && projected.paused === true,
        revision: 1,
        reason: projected.reason ?? null,
      };
      capabilities.schedule = live.schedule;
    }
    const { writes, readBack } = await mountReader(
      live,
      () => [row("codex")],
      async (path, payload) => {
        if (path.endsWith("/queue")) {
          const { reason: _reason, ...snapshot } = await projectQueue();
          return operationsReread
            ? {
                ...snapshot,
                data: snapshot.data.map((item) => ({ ...item, text: "Current host queue" })),
              }
            : snapshot;
        }
        if (
          path === "managed/action" &&
          (payload as { operation?: string })?.operation === "queue-resume"
        )
          throw decodeApiError(
            409,
            {
              error: result === "stale_state" ? result : "request_failed",
              reason: result,
              controlOutcome: "not-dispatched",
            },
            path,
          );
        return { available: false, data: [] };
      },
      { capabilities, send: !operations },
    );
    if (operations) {
      await act(async () =>
        fireEvent.click(view().getByRole("button", { name: "Session actions" })),
      );
      const dialog = within(await view().findByRole("dialog"));
      expect(await dialog.findByText("My pending text")).toBeVisible();
      expect(dialog.getByText("Session queue paused")).toBeVisible();
      expect(dialog.getByText(label)).toBeVisible();
      expect(dialog.queryByText("Worker dispatch paused")).toBeNull();
      expect(dialog.queryByRole("button", { name: /^(Resume|Resume queue)$/ })).toBeNull();
      operationsReread = true;
      readBack.mockClear();
      await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Check" })));
      expect(await dialog.findByText("Current host queue")).toBeVisible();
      expect(dialog.queryByText("My pending text")).toBeNull();
      expect(readBack).toHaveBeenCalledWith("codex/queue");
      expect(writes).not.toHaveBeenCalled();
      expect(host.serial.list(id).data.map(({ requestId }) => requestId)).toEqual(persisted);
      return;
    }
    const queue = await view().findByRole("region", { name: "Queued messages" });
    expect(within(queue).getByText("My pending text")).toBeVisible();
    const cannotResume = missingReason || quota;
    const resume = cannotResume
      ? view().queryByRole("button", { name: "Resume queue" })
      : await view().findByRole("button", { name: "Resume queue" });
    if (resume) await act(async () => fireEvent.click(resume));
    expect(await view().findByText(label)).toBeVisible();
    if (cannotResume) {
      expect(resume).toBeNull();
      expect(writes).not.toHaveBeenCalled();
    } else {
      expect(writes).toHaveBeenCalledTimes(1);
      expect(writes.mock.calls[0]?.[1]).toMatchObject({ operation: "queue-resume", sessionId: id });
    }
    const checkName = result === "authorization-changed" ? "Recheck authorization" : "Check";
    if (result === "session-busy" || quota) {
      expect(view().queryByRole("button", { name: checkName })).toBeNull();
    } else {
      const reads = readBack.mock.calls.length;
      await act(async () => fireEvent.click(view().getByRole("button", { name: checkName })));
      expect(readBack.mock.calls.length).toBeGreaterThan(reads);
    }
    expect(writes).toHaveBeenCalledTimes(cannotResume ? 0 : 1);
    expect(host.serial.list(id).data.map(({ requestId }) => requestId)).toEqual(persisted);
  },
);

it.each([
  "manual",
  "person stop",
  "restart confirmation",
  "restart authorization changed",
  "quota before write",
  "wrong session before write",
  "unpaused on recheck",
  "failed authorization recheck",
  "authorization refusal after leaving",
  "authorization receipt",
  "wrong authorization receipt",
  "replaced runtime authorization receipt",
  "preflight found the pause ended",
  "new turn",
  "original turn",
] as const)("uses current host queue evidence for %s through the paired reader", async (mode) => {
  const live = idle("codex-managed");
  const host = new CodexHostQueue(
    await tempDirectory(),
    runtimeBootId,
    () => ({ agent: "codex", workspaceId, nativeId: "native", enabled: true }),
    async () => ({ ...live }),
    async () => {
      throw new Error("Pending item has no native dispatch in this test");
    },
    () => undefined,
    { reconcile: async () => ({ outcome: "not-dispatched" }) },
    async () => ({ data: [], complete: true }),
  );
  const control = (operation: string, fields: Record<string, unknown> = {}) =>
    host.control(
      {
        deviceId,
        sessionId: id,
        operation,
        requestId: crypto.randomUUID(),
        runtimeBootId,
        expectedRevision: live.revision,
        experimentalEnabled: true,
        ...fields,
      },
      false,
      () => undefined,
    );
  await expect(control("queue-add", { text: "Retained input" })).resolves.toMatchObject({
    accepted: true,
  });
  if (mode === "person stop" || mode === "quota before write") {
    host.serial.stopUserQueue(id);
    expect(host.serial.list(id).reason).toBe("cancelled");
  } else if (mode.startsWith("restart ")) {
    host.serial.invalidate(deviceId, true);
    expect(host.serial.list(id).reason).toBe("restart-confirmation-required");
  } else await control("queue-pause");
  if (mode === "original turn") {
    live.status = "running";
    live.turnId = "original";
    live.schedule = { revision: 1, paused: true, reason: "user-paused" };
  }
  let quota = false;
  let wrongSession = false;
  let failedRead = false;
  let dispatched = false;
  let resumeRequest: string | undefined;
  let authorizeResume = false;
  let finishRefusal!: () => void;
  const pendingRefusal = new Promise<void>((resolve) => {
    finishRefusal = resolve;
  });
  const receiptReads = vi.fn<(requestId: string) => void>();
  const capabilities = (): SessionCapabilities => ({
    sessionId: id,
    status: live.status,
    executionMode: "codex-managed",
    features: {
      send: { available: true },
      ...host.capabilityObservation(id, { ...live }, true),
      ...(mode === "original turn" && { "stop-pauses-queue": { available: false } }),
    },
  });
  const { client, writes, readBack } = await mountReader(
    live,
    () => [row("codex")],
    async (path, payload) => {
      if (path === `requests/${resumeRequest}` && resumeRequest) {
        receiptReads(resumeRequest);
        return {
          found: true,
          requestId: mode === "wrong authorization receipt" ? "old-request" : resumeRequest,
          sessionId: id,
          operation: "queue-resume",
          runtimeBootId:
            mode === "replaced runtime authorization receipt" ? "old-runtime" : runtimeBootId,
          completionObserved: false,
          status: "not-dispatched",
          ack: { accepted: false, reason: "authorization-changed" },
        };
      }
      if (path.endsWith("/queue")) {
        if (failedRead) throw decodeApiError(403, { error: "workspace_not_authorized" }, path);
        const queue = await host
          .readPlan(id, 100, undefined, () => quota)!
          .list(async () => ({
            kind: "owner-wait",
            page: { data: [], complete: true, nextCursor: null },
          }));
        return {
          ...queue,
          sessionId: wrongSession ? "different-session" : id,
          data: queue.data.map((item) => (dispatched ? { ...item, status: "dispatched" } : item)),
        };
      }
      if (
        path === "managed/action" &&
        (payload as { operation?: string })?.operation === "queue-resume"
      ) {
        if (
          !authorizeResume &&
          (mode === "unpaused on recheck" ||
            mode === "failed authorization recheck" ||
            mode === "authorization refusal after leaving")
        ) {
          if (mode === "authorization refusal after leaving") await pendingRefusal;
          throw decodeApiError(
            409,
            {
              error: "request_failed",
              reason: "authorization-changed",
              controlOutcome: "not-dispatched",
            },
            path,
          );
        }
        if (mode.endsWith("authorization receipt")) {
          expect(payload).toMatchObject({ sessionId: id, requestId: expect.any(String) });
          resumeRequest = (payload as { requestId: string }).requestId;
          throw new TypeError("Response lost");
        }
        const submitted = payload as Record<string, unknown>;
        expect(submitted.sessionId).toBe(id);
        expect(submitted.expectedRevision).toBe(live.revision);
        const result = await control("queue-resume", { requestId: submitted.requestId });
        expect(result).toMatchObject({ accepted: true });
        if (mode === "original turn") {
          live.revision++;
          live.schedule = { revision: 2, paused: false, reason: null };
        }
        if (mode === "new turn") {
          live.revision++;
          live.status = "running";
          live.turnId = "dispatched-queue-head";
          dispatched = true;
        }
        return result;
      }
      return { available: false, data: [] };
    },
    { capabilities, manualNavigation: mode === "authorization refusal after leaving" },
  );

  const restart = mode.startsWith("restart ");
  if (restart) expect(view().queryByRole("button", { name: /^Resume(?: queue)?$/ })).toBeNull();
  const resume = await view().findByRole("button", {
    name: restart ? "Confirm and resume queue" : /^Resume(?: queue)?$/,
  });
  if (mode !== "original turn") expect(live.schedule).toBeUndefined();
  expect(capabilities().schedule).toBeUndefined();
  quota = mode === "quota before write";
  wrongSession = mode === "wrong session before write";
  if (mode === "restart authorization changed") host.serial.invalidate(deviceId);
  if (mode === "preflight found the pause ended") await control("queue-resume");
  await act(async () => fireEvent.click(resume));
  const waitingLabel = "Queue resumed · Waiting for the current turn";
  if (quota || wrongSession || mode === "restart authorization changed") {
    expect(await view().findByText("Session state changed. Read it again.")).toBeVisible();
    expect(writes).not.toHaveBeenCalled();
    expect(host.serial.list(id).paused).toBe(true);
    return;
  }
  if (mode === "preflight found the pause ended") {
    const check = await view().findByRole("button", { name: "Check" });
    readBack.mockClear();
    await act(async () => fireEvent.click(check));
    expect(readBack).toHaveBeenCalledWith("codex/queue");
    expect(view().getByText("Session state changed. Read it again.")).toBeVisible();
    expect(writes).not.toHaveBeenCalled();
    return;
  }
  if (mode === "authorization refusal after leaving") {
    expect(writes).toHaveBeenCalledOnce();
    fireEvent.click(view().getByRole("button", { name: "Leave session" }));
    expect(view().queryByText("Saved history")).toBeNull();
    await act(async () => finishRefusal());
    fireEvent.click(view().getByRole("button", { name: "Open session" }));
    expect(await view().findByText("Retained input")).toBeVisible();
    for (const button of view().queryAllByRole("button", { name: /^Resume(?: queue)?$/ })) {
      await act(async () => fireEvent.click(button));
    }
    expect(writes).toHaveBeenCalledOnce();
    const recheck = await view().findByRole("button", { name: "Recheck authorization" });
    await act(async () => fireEvent.click(recheck));
    expect(view().queryByRole("button", { name: "Resume queue" })).toBeNull();
    expect(writes).toHaveBeenCalledOnce();
    return;
  }
  expect(writes).toHaveBeenCalledOnce();
  expect(writes.mock.calls[0]?.[1]).toMatchObject({ operation: "queue-resume", sessionId: id });
  if (mode.endsWith("authorization receipt")) {
    expect(receiptReads).toHaveBeenCalledWith(resumeRequest);
    if (mode === "authorization receipt") {
      expect(await view().findByRole("button", { name: "Recheck authorization" })).toBeVisible();
    } else {
      expect(view().queryByRole("button", { name: "Recheck authorization" })).toBeNull();
    }
    for (const button of view().queryAllByRole("button", { name: /^Resume(?: queue)?$/ })) {
      await act(async () => fireEvent.click(button));
    }
    expect(writes).toHaveBeenCalledOnce();
  } else if (mode === "unpaused on recheck" || mode === "failed authorization recheck") {
    const recheck = await view().findByRole("button", { name: "Recheck authorization" });
    // A refresh that still observes the old manual pause cannot authorize another resume.
    readBack.mockClear();
    await act(async () => fireEvent.click(recheck));
    expect(readBack).toHaveBeenCalledWith("codex/queue");
    for (const button of view().queryAllByRole("button", { name: /^Resume(?: queue)?$/ })) {
      await act(async () => fireEvent.click(button));
    }
    expect(writes).toHaveBeenCalledOnce();
    if (mode === "unpaused on recheck") {
      await control("queue-resume");
      live.revision++;
      const queue = host.serial.list(id);
      expect(queue.paused).toBe(false);
    } else failedRead = true;
    readBack.mockClear();
    await act(async () => fireEvent.click(recheck));
    expect(readBack).toHaveBeenCalledWith("codex/queue");
    expect(!!view().queryByText("Authorization required")).toBe(failedRead);
    expect(writes).toHaveBeenCalledOnce();
    if (!failedRead) {
      authorizeResume = true;
      await control("queue-pause");
      await act(async () => publishSessionInvalidation(client, id, ["queue", "capabilities"]));
      const afterRecovery = await view().findByRole("button", { name: "Resume queue" });
      await act(async () => fireEvent.click(afterRecovery));
      expect(writes).toHaveBeenCalledTimes(2);
      expect(host.serial.list(id).paused).toBe(false);
    }
  } else {
    expect(host.serial.list(id).paused).toBe(false);
    if (mode === "original turn") expect(await view().findByText(waitingLabel)).toBeVisible();
    if (mode === "new turn") {
      expect(live.turnId).toBe("dispatched-queue-head");
      expect(view().queryByText(waitingLabel)).toBeNull();
    }
  }
});
