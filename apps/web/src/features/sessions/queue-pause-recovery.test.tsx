// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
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
  }: {
    send?: boolean;
    capabilities?: SessionCapabilities | (() => SessionCapabilities);
    manualNavigation?: boolean;
  } = {},
) {
  const writes = vi.fn<(operation: string, input: unknown) => void>();
  const readBack = vi.fn<(path: string) => void>();
  const request: ConversationClientBridge["request"] = async <T,>(path: string, body?: unknown) => {
    const route = path.split("?")[0]!;
    if (route === "live" || route.endsWith("/queue")) readBack(route);
    if (route === "managed/action" || (route === "managed/project-agent" && body))
      writes(route, body);
    const response =
      route === "access"
        ? {
            status: "approved",
            protocolVersion: 2,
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

it.each([
  ["manual", "1 Worker reports waiting for delivery"],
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
    if (mode === "manual" || mode === "revoked-after-catalog" || mode === "zero") service.pause(id);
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
    const catalog = () => projectCatalogRoles([row("claude-code")], service).sessions;
    const observedStatus = vi.fn();
    const { writes } = await mountReader(live, catalog, async (path, input) => {
      if (path === "managed/project-agent") {
        if (input && "operation" in Object(input)) service.resume(id, deviceId);
        else observedStatus(service.status(id)?.reason);
        return { lead: service.status(id), capable: true };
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
      expect(resume).toBeEnabled();
      await act(async () => fireEvent.click(resume!));
      expect(writes).toHaveBeenCalledExactlyOnceWith("managed/project-agent", {
        sessionId: id,
        operation: "resume",
      });
      expect(service.status(id)?.paused).toBe(false);
    } else if (mode === "revoked-after-catalog") {
      expect(resume).toBeEnabled();
      service.invalidateDevice(deviceId);
      expect(service.status(id)?.reason).toBe("authorization-changed");
      await act(async () => fireEvent.click(resume!));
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
