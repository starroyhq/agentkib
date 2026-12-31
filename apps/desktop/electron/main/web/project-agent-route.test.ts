// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROJECT_AGENT_MAX_WORKERS,
  REMOTE_ERROR_CODES as codes,
  REMOTE_ERROR_CONTRACT,
  REMOTE_CONTROL_OUTCOMES as outcomes,
  REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT as assignment,
  RUNTIME_METHODS,
} from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../runtime-host";
import { WebAccessService, type HostSessionRequest, type WebAccessLevel } from "./service";
import { approveLegacyBrowser, readGrantEpochs } from "./legacy-pairing-fixture";

// A Project Agent set up, read and managed from Web or a phone: what each device may do, and
// that the backend hears it in that device's name.

describe("Project Agent from a paired device", () => {
  let service: WebAccessService;
  let directory: string;
  let origin: string;
  let port: number;
  let registered: string[];
  let indexedWorkerId: string | undefined;
  let workerWorkspace: string;
  let detachedAlias: string | undefined;
  let extraWorkerIds: string[];
  const deferred = () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { ready, release };
  };
  const lead = {
    sessionId: "claude-session",
    paused: false,
    reason: null,
    scope: {
      workspaceIds: ["first"],
      policies: [] as string[],
      maxLanes: PROJECT_AGENT_MAX_WORKERS,
      approvals: [] as string[],
    },
    workers: [] as { sessionId: string; status?: string; admissionRetryAt?: number }[],
  };
  const worktree = (id: string, kind: string) => ({
    id,
    name: id,
    path: join(directory, id),
    checkout: { repository_group_id: "focus", kind, status: "present" },
  });
  const runtime = vi.fn(async (input: unknown): Promise<unknown> => {
    const params = input as { operation: string; sessionIds?: string[] };
    if (params.operation !== "catalog" && params.operation !== "assignment-reply-scope") return {};
    const sessions: {
      id: string;
      agent: string;
      workspace_id: string;
      indexedSessionIds?: string[];
      archived?: boolean;
    }[] = [
      { id: "claude-session", agent: "claude-code", workspace_id: "first" },
      { id: "devin-session", agent: "devin", workspace_id: "first" },
      { id: "antigravity-session", agent: "antigravity", workspace_id: "first" },
      {
        id: "codex-worker",
        agent: "codex",
        workspace_id: workerWorkspace,
        ...(indexedWorkerId && { indexedSessionIds: [indexedWorkerId] }),
      },
      { id: "cursor-session", agent: "cursor", workspace_id: "first" },
      { id: "second-worker", agent: "codex", workspace_id: "second" },
      { id: "other-worker", agent: "codex", workspace_id: "other" },
      { id: "archived-worker", agent: "codex", workspace_id: "first", archived: true },
      ...(detachedAlias ? [{ id: detachedAlias, agent: "codex", workspace_id: "other" }] : []),
      ...extraWorkerIds.map((id) => ({ id, agent: "codex", workspace_id: "first" })),
    ];
    if (params.operation === "assignment-reply-scope") {
      const requested = new Set(params.sessionIds);
      return {
        workspaces: [...registered],
        sessions: sessions.filter(
          (session) =>
            requested.has(session.id) ||
            session.indexedSessionIds?.some((alias) => requested.has(alias)),
        ),
      };
    }
    return {
      workspaces: [
        worktree("first", "primary"),
        worktree("second", "worktree"),
        { id: "other", name: "Other", path: join(directory, "other") },
      ],
      sessions: sessions.map((session) => ({ ...session, availability: "readable" })),
    };
  });
  const managed = vi.fn(async (input: unknown): Promise<unknown> => {
    const params = input as { operation: string; sessionId: string };
    if (params.operation === "lead-status") return { lead: currentLead, capable: true };
    if (params.operation === "lead-designate")
      return { lead: { ...lead, sessionId: params.sessionId }, capable: true };
    return { lead: currentLead };
  });
  let currentLead: typeof lead | null = null;

  async function browser() {
    const initial = await fetch(`${origin}/api/web/v1/access`);
    const access = await initial.json();
    const cookie = initial.headers.get("set-cookie")!.split(";")[0]!;
    return {
      cookie,
      async api(path: string, body?: unknown) {
        const response = await fetch(`${origin}/api/web/v1/${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            Cookie: cookie,
            Origin: origin,
            "X-CSRF-Token": access.csrfToken,
            "X-AgentKib-Protocol": "2",
            "Content-Type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, data: await response.json() };
      },
    };
  }
  async function scopedBrowser(controls = false) {
    const device = await browser();
    const id = await approveLegacyBrowser(service, device.cookie, {
      send: controls,
      approve: controls,
      manage: controls,
    });
    return { ...device, id };
  }
  async function phone(access?: WebAccessLevel) {
    const device = await browser();
    const code = (await service.request({ operation: "generate-code", access })).code!.value;
    const paired = await device.api("pair", { code, name: "Phone" });
    expect(paired.data.status).toBe("approved");
    return { ...device, id: String(paired.data.device.id) };
  }
  const leadCalls = () =>
    managed.mock.calls
      .map(([value]) => value as Record<string, unknown>)
      .filter((value) => String(value.operation).startsWith("lead-"));
  const invalidations = () =>
    managed.mock.calls
      .map(([value]) => value as Record<string, unknown>)
      .filter((value) => value.operation === "schedule-invalidate");

  async function startService(
    verifiedClaudeManaged = true,
    options?: Pick<
      ConstructorParameters<typeof WebAccessService>[0],
      | "disabledSessionProviders"
      | "historyRequest"
      | "projectAgentPlatform"
      | "scopeRuntime"
      | "sessionRequest"
    >,
  ) {
    directory = await mkdtemp(join(tmpdir(), "ak-project-agent-route-"));
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    port = (listener.address() as { port: number }).port;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    origin = `http://127.0.0.1:${port}`;
    service = new WebAccessService({
      dataDir: directory,
      staticDir: directory,
      runtimeRequest: runtime,
      claudeManagedRequest: managed,
      receiptRequest: async () => ({ found: false }),
      workspaceRequest: async () =>
        [
          { id: "first", name: "First", path: directory },
          { id: "second", name: "Second", path: join(directory, "second") },
          { id: "other", name: "Other", path: join(directory, "other") },
        ].filter(({ id }) => registered.includes(id)),
      verifiedClaudeManaged,
      verifiedDevinManaged: true,
      verifiedAntigravityManaged: true,
      ...options,
    });
    await service.initialize();
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: false,
      allowedWorkspaceIds: ["first"],
    });
  }
  beforeEach(() => {
    runtime.mockClear();
    managed.mockClear();
    guardBridge.mockClear();
    currentLead = null;
    registered = ["first", "second"];
    indexedWorkerId = undefined;
    detachedAlias = undefined;
    workerWorkspace = "first";
    extraWorkerIds = [];
  });
  afterEach(async () => {
    await service.shutdown();
    await rm(directory, { recursive: true, force: true });
  });

  it.each([
    ["darwin", true],
    ["linux", false],
    ["win32", false],
  ] as const)(
    "publishes independent project roles in the paired catalog on %s",
    async (platform, supported) => {
      await startService(false, { projectAgentPlatform: platform });
      const device = await phone();
      const result = await device.api("catalog");
      expect(result.status).toBe(200);
      expect(result.data.sessions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "devin-session",
            projectAgent: { lead: true, worker: true },
          }),
          expect.objectContaining({
            id: "antigravity-session",
            projectAgent: { lead: supported, worker: supported },
          }),
          expect.objectContaining({
            id: "cursor-session",
            projectAgent: { lead: false, worker: false },
          }),
        ]),
      );
    },
  );

  const assignmentPath = `managed/project-agent?sessionId=claude-session&operation=${assignment.optionsOperation}`;
  const resumeGuard = {
    version: 1,
    pauseId: "c9c25310-3109-422e-b534-a5c94cf3119d",
    context: "658d5f32".repeat(8),
  } as const;
  const protectedResume = {
    operation: "resume-if-paused",
    sessionId: "claude-session",
    expectedPauseId: resumeGuard.pauseId,
    expectedContext: resumeGuard.context,
  } as const;
  const guardRuntime = () => ({ boot: "runtime", capabilities: ["project-agent-resume-guard-v1"] });
  const guardBridge = vi.fn(({ host }: HostSessionRequest) =>
    host.target ? managed(host.request) : runtime(host.request),
  );
  const guardSupport = { scopeRuntime: guardRuntime, sessionRequest: guardBridge };

  it("advertises guarded recovery and delivers its witness only to a qualified reader", async () => {
    await startService(true, guardSupport);
    const full = await phone();
    const read = await phone("read");
    const projection = { ...lead, paused: true, reason: "user-paused", resumeGuard };
    managed.mockResolvedValueOnce({ lead: projection, resumeGuardVersion: 1 });
    expect(await full.api("access")).toMatchObject({
      status: 200,
      data: { projectAgentResumeGuardVersion: 1 },
    });
    const path = "managed/project-agent?sessionId=claude-session";
    expect(await full.api(path)).toMatchObject({
      status: 200,
      data: { resumeGuardVersion: 1, lead: { resumeGuard } },
    });
    expect(leadCalls().at(-1)).toMatchObject({
      deviceId: full.id,
      resumeAuthorizationEpoch: expect.any(String),
      resumeAuthorizationExpiresAt: expect.any(Number),
      resumeMayDelegateApprovals: true,
    });
    managed.mockResolvedValueOnce({ lead: projection, resumeGuardVersion: 1 });
    const status = await read.api(path);
    expect(status).toMatchObject({ status: 200, data: { resumeGuardVersion: 1 } });
    expect(status.data.lead.resumeGuard).toBeUndefined();
    expect(leadCalls().at(-1)).not.toHaveProperty("resumeAuthorizationEpoch");
  });

  it("withholds a late pause witness across a downgrade and return to the same grants", async () => {
    await startService(true, guardSupport);
    const device = await phone();
    const entered = deferred();
    const finish = deferred();
    managed.mockImplementationOnce(async () => {
      entered.release();
      await finish.ready;
      return {
        lead: { ...lead, paused: true, reason: "user-paused", resumeGuard },
        resumeGuardVersion: 1,
      };
    });
    const read = device.api("managed/project-agent?sessionId=claude-session");
    try {
      await expect(Promise.race([entered.ready, read])).resolves.toBeUndefined();
      await service.request({ operation: "set-access", id: device.id, access: "read" });
      await service.request({ operation: "set-access", id: device.id, access: "full" });
    } finally {
      finish.release();
    }
    const result = await read;
    expect(result).toMatchObject({ status: 200, data: { resumeGuardVersion: 1 } });
    expect(result.data.lead.resumeGuard).toBeUndefined();
  });

  it.each(["resume-if-paused", "reauthorize-if-paused"] as const)(
    "passes the clicked %s witness through and returns the runtime conflict unchanged",
    async (operation) => {
      await startService(true, guardSupport);
      const device = await phone();
      const refusal = new RuntimeRequestError({
        code: -32000,
        message: "AgentKib command failed",
        data: { detail: "stale_state" },
      });
      managed.mockRejectedValueOnce(refusal);
      const response = await device.api("managed/project-agent", { ...protectedResume, operation });
      expect(response).toEqual({ status: 409, data: { error: "stale_state" } });
      expect(guardBridge).toHaveBeenCalledWith({
        host: {
          target: "claude-code",
          request: expect.objectContaining({ operation: `lead-${operation}` }),
        },
      });
      expect(leadCalls()).toEqual([
        expect.objectContaining({
          operation: `lead-${operation}`,
          deviceId: device.id,
          sessionId: "claude-session",
          expectedPauseId: resumeGuard.pauseId,
          expectedContext: resumeGuard.context,
          resumeAuthorizationEpoch: expect.any(String),
          resumeAuthorizationExpiresAt: expect.any(Number),
          resumeAuthorizationDispatchUntil: expect.any(Number),
          resumeMayDelegateApprovals: true,
          authorizedWorkspaceIds: ["first", "second"],
        }),
      ]);
    },
  );

  it("lets a downgrade reach the runtime while guarded dispatch is awaiting admission", async () => {
    await startService(true, guardSupport);
    const device = await phone();
    const entered = deferred();
    const resume = deferred();
    const operations: string[] = [];
    const original = managed.getMockImplementation()!;
    managed.mockImplementation(async (input) => {
      const { operation, deviceId } = input as { operation: string; deviceId?: string };
      operations.push(operation);
      if (operation === "lead-resume-if-paused") {
        entered.release();
        await resume.ready;
        if (operations.includes("schedule-invalidate"))
          throw new RuntimeRequestError({
            code: -32000,
            message: "AgentKib command failed",
            data: { detail: "access_changed" },
          });
        return { resumeOutcome: "applied" };
      }
      if (operation === "schedule-invalidate") expect(deviceId).toBe(device.id);
      return original(input);
    });
    const response = device.api("managed/project-agent", protectedResume);
    let downgrade: Promise<unknown> | undefined;
    try {
      await expect(Promise.race([entered.ready, response])).resolves.toBeUndefined();
      downgrade = service.request({ operation: "set-access", id: device.id, access: "read" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(operations).toEqual(["lead-resume-if-paused", "schedule-invalidate"]);
    } finally {
      resume.release();
      await Promise.allSettled([downgrade, response]);
      managed.mockImplementation(original);
    }
    expect(await response).toEqual({ status: 403, data: { error: "permission_denied" } });
  });

  it.each([
    { name: "older bridge", scopeRuntime: guardRuntime },
    { name: "older runtime", sessionRequest: guardBridge },
    { name: "older bridge and runtime" },
  ])("withholds guarded resume with an $name", async ({ scopeRuntime, sessionRequest }) => {
    await startService(true, { scopeRuntime, sessionRequest });
    const device = await phone();
    expect((await device.api("access")).data.projectAgentResumeGuardVersion).toBeUndefined();
    const path = "managed/project-agent";
    expect(await device.api(path, protectedResume)).toMatchObject({
      status: 409,
      data: { error: "capability_unavailable" },
    });
    const command = { ...protectedResume, operation: "lead-resume-if-paused" };
    await expect(service.localClaude(command)).resolves.toEqual({
      error: "capability_unavailable",
    });
    if (!sessionRequest)
      await expect(service.requestSession(command, "claude-code")).rejects.toMatchObject({
        status: 409,
        code: "capability_unavailable",
      });
    for (const request of [
      { ...protectedResume, expectedContext: undefined },
      { ...protectedResume, expectedPauseId: [] },
      { ...protectedResume, resumeAuthorizationEpoch: "forged" },
    ])
      expect(await device.api(path, request)).toEqual({
        status: 400,
        data: { error: "invalid_input" },
      });
    expect(leadCalls()).toEqual([]);
  });

  it("keeps the former wire operation separate and denies guarded writes from read-only devices", async () => {
    await startService(true, guardSupport);
    const read = await phone("read");
    const full = await phone();
    expect(await read.api("managed/project-agent", protectedResume)).toEqual({
      status: 403,
      data: { error: "permission_denied" },
    });
    expect(leadCalls()).toEqual([]);
    currentLead = lead;
    expect(
      await full.api("managed/project-agent", { sessionId: "claude-session", operation: "resume" }),
    ).toMatchObject({ status: 200 });
    expect(leadCalls().map(({ operation }) => operation)).toEqual(["lead-status", "lead-resume"]);
    expect(leadCalls().at(-1)).not.toHaveProperty("expectedPauseId");
  });
  const assignWorkers = (workers: string[]) => ({
    sessionId: "claude-session",
    operation: assignment.assignOperation,
    workers,
  });
  const eligibility = {
    executionSide: "agentkib",
    availability: { available: true },
    toolsReady: null,
  };

  it("advertises assignment to paired readers and probes only their project sessions", async () => {
    await startService();
    const unpaired = await browser();
    expect((await unpaired.api("access")).data.projectAgentAssignmentVersion).toBeUndefined();
    const device = await scopedBrowser();
    expect((await device.api("access")).data.projectAgentAssignmentVersion).toBe(1);
    const candidate = {
      sessionId: "codex-worker",
      reason: null,
      eligibility: {
        executionSide: "agentkib",
        availability: { available: true },
        actions: { send: true },
      },
    };
    managed.mockResolvedValueOnce({
      capable: true,
      remaining: 4,
      reason: codes.delegationPaused,
      eligibility,
      candidates: [candidate, { sessionId: "second-worker", reason: null }],
    });

    expect(await device.api(assignmentPath)).toEqual({
      status: 200,
      data: {
        capable: true,
        remaining: 4,
        reason: codes.delegationPaused,
        eligibility,
        candidates: [{ ...candidate, agent: "codex" }],
      },
    });
    const probe = leadCalls()[0]!;
    expect(probe).toMatchObject({
      operation: assignment.optionsOperation,
      sessionId: "claude-session",
      deviceId: device.id,
      authorizedWorkspaceIds: ["first"],
    });
    expect(new Set(probe.candidateIds as string[])).toEqual(
      new Set(["codex-worker", "devin-session", "antigravity-session", "cursor-session"]),
    );
    expect(await device.api("managed/project-agent", assignWorkers(["codex-worker"]))).toEqual({
      status: 403,
      data: { error: codes.permissionDenied, controlOutcome: outcomes.notDispatched },
    });
    const readToken = await phone("read");
    expect(
      await readToken.api("managed/project-agent", assignWorkers(["codex-worker"])),
    ).toMatchObject({
      status: 403,
      data: { error: codes.permissionDenied },
    });
    expect(leadCalls()).toHaveLength(1);
  });

  it("uses the current access policy and catalog Agent when returning remote candidates", async () => {
    let devinEnabled = true;
    const policy = vi.fn(async (method: string, params: unknown) => {
      expect(method).toBe(RUNTIME_METHODS.agentProviderPolicy);
      expect(params).toEqual({ action: "status" });
      return { providers: [{ agent: "devin", enabled: devinEnabled }] };
    });
    await startService(true, {
      historyRequest: policy,
      disabledSessionProviders: { antigravity: codes.antigravityAcpDisabled },
    });
    const device = await phone();
    const probing = deferred();
    const finish = deferred();
    managed.mockImplementationOnce(async () => {
      probing.release();
      await finish.ready;
      return {
        capable: true,
        remaining: 4,
        eligibility,
        candidates: [
          { sessionId: "devin-session", reason: null },
          { sessionId: "antigravity-session", reason: codes.sessionUnavailable },
          { sessionId: "codex-worker", reason: null, agent: "devin" },
        ],
      };
    });
    const pending = device.api(assignmentPath);
    try {
      await expect(Promise.race([probing.ready, pending])).resolves.toBeUndefined();
      devinEnabled = false;
    } finally {
      finish.release();
    }
    expect(await pending).toEqual({
      status: 200,
      data: {
        capable: true,
        remaining: 4,
        eligibility,
        candidates: [
          {
            sessionId: "antigravity-session",
            reason: codes.sessionUnavailable,
            agent: "antigravity",
          },
          { sessionId: "codex-worker", reason: null, agent: "codex" },
        ],
      },
    });
    expect((await device.api("access")).data.disabledSessionProviders).toEqual({
      antigravity: codes.antigravityAcpDisabled,
      devin: codes.sessionUnavailable,
    });
  });

  it("projects an older indexed Worker assignment onto its authorized catalog ID", async () => {
    await startService();
    indexedWorkerId = "old-codex-worker";
    const device = await phone();
    managed.mockResolvedValueOnce({
      capable: true,
      remaining: 6,
      eligibility,
      candidates: [
        { sessionId: "codex-worker", reason: null },
        { sessionId: indexedWorkerId, reason: codes.sessionIsAWorker, assigned: true },
      ],
    });
    expect(await device.api(assignmentPath)).toEqual({
      status: 200,
      data: {
        capable: true,
        remaining: 6,
        eligibility,
        candidates: [
          {
            sessionId: "codex-worker",
            agent: "codex",
            reason: codes.sessionIsAWorker,
            assigned: true,
          },
        ],
      },
    });
    expect(leadCalls()[0]).toMatchObject({
      candidateIds: expect.arrayContaining(["codex-worker", indexedWorkerId]),
    });
  });

  it("assigns in the paired device's name across authorized worktrees of the same project", async () => {
    await startService();
    registered.push("other");
    const device = await phone();
    const hostNow = 1_796_000_000_002;
    const assigned = {
      ...lead,
      workers: [
        { sessionId: "codex-worker" },
        { sessionId: "second-worker", admissionRetryAt: hostNow + 60_000 },
      ],
    };
    managed
      .mockResolvedValueOnce({ lead: null })
      .mockResolvedValueOnce({ lead: assigned, capable: true, eligibility, hostNow });
    expect(
      await device.api("managed/project-agent", assignWorkers(["codex-worker", "second-worker"])),
    ).toEqual({
      status: 200,
      data: {
        lead: assigned,
        capable: true,
        eligibility,
        hostNow,
        controlOutcome: assignment.assignSuccessOutcome,
      },
    });
    expect(leadCalls()).toEqual([
      { operation: "lead-status", sessionId: "claude-session", deviceId: device.id },
      {
        ...assignWorkers(["codex-worker", "second-worker"]),
        deviceId: device.id,
        authorizedWorkspaceIds: ["first", "other", "second"],
        assignmentProject: {
          leadWorkspaceId: "first",
          projectKey: expect.any(String),
          workers: [
            { sessionId: "codex-worker", workspaceId: "first" },
            { sessionId: "second-worker", workspaceId: "second" },
          ],
        },
        mayDelegateApprovals: true,
      },
    ]);
  });

  it("rejects a batch of eleven eligible Workers before dispatch and accepts a batch of ten", async () => {
    extraWorkerIds = Array.from({ length: 11 }, (_, index) => `batch-worker-${index + 1}`);
    await startService();
    const device = await phone();
    const endpoint = "managed/project-agent";
    expect(await device.api(endpoint, assignWorkers(extraWorkerIds))).toMatchObject({
      status: 400,
      data: { error: codes.invalidInput, controlOutcome: outcomes.notDispatched },
    });
    expect(leadCalls()).toEqual([]);

    const workers = extraWorkerIds.slice(0, 10);
    const assigned = { ...lead, workers: workers.map((sessionId) => ({ sessionId })) };
    managed
      .mockResolvedValueOnce({ lead: null })
      .mockResolvedValueOnce({ lead: assigned, capable: true, eligibility });
    expect(await device.api(endpoint, assignWorkers(workers))).toMatchObject({
      status: 200,
      data: { lead: assigned, controlOutcome: assignment.assignSuccessOutcome },
    });
    expect(leadCalls().at(-1)).toMatchObject({ ...assignWorkers(workers), deviceId: device.id });
  });

  it("rejects injected scopes, wrong methods, and Workers outside the authorized project", async () => {
    await startService();
    registered = ["first", "other"];
    const device = await phone();
    for (const body of [
      { ...assignWorkers(["codex-worker"]), authorizedWorkspaceIds: ["second"] },
      { ...assignWorkers(["codex-worker"]), assignmentProject: { leadWorkspaceId: "other" } },
      { ...assignWorkers(["codex-worker"]), deviceId: "agentkib-local-owner" },
      assignWorkers(["codex-worker", "codex-worker"]),
      { sessionId: "claude-session", operation: assignment.optionsOperation },
    ])
      expect((await device.api("managed/project-agent", body)).status).toBe(400);
    expect(
      (
        await device.api(
          `managed/project-agent?sessionId=claude-session&operation=${assignment.assignOperation}`,
        )
      ).status,
    ).toBe(400);
    expect(
      await device.api("managed/project-agent", assignWorkers(["second-worker"])),
    ).toMatchObject({
      status: 403,
      data: { error: codes.workspaceNotAuthorized },
    });
    expect(
      await device.api("managed/project-agent", assignWorkers(["other-worker"])),
    ).toMatchObject({
      status: 409,
      data: { error: codes.workerOutsideProject },
    });
    expect(leadCalls()).toHaveLength(0);
  });

  it("discards assignment options if the scope changes while probing candidates", async () => {
    await startService();
    const device = await phone();
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    managed.mockImplementationOnce(async () => {
      await blocked;
      return {
        capable: true,
        remaining: 2,
        eligibility,
        candidates: [{ sessionId: "second-worker", reason: null }],
      };
    });
    const result = device.api(assignmentPath);
    try {
      await vi.waitFor(() => expect(leadCalls()).toHaveLength(1));
      registered = ["first"];
    } finally {
      unblock();
    }
    expect(await result).toEqual({ status: 409, data: { error: codes.accessChanged } });
  });

  it("rechecks the write grant before dispatching the selected Workers", async () => {
    await startService();
    const device = await phone();
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    managed.mockImplementationOnce(async () => {
      await blocked;
      return { lead: null };
    });
    const result = device.api("managed/project-agent", assignWorkers(["codex-worker"]));
    try {
      await vi.waitFor(() => expect(leadCalls()).toHaveLength(1));
      await service.request({ operation: "set-access", id: device.id, access: "read" });
    } finally {
      unblock();
    }
    expect(await result).toMatchObject({
      status: 409,
      data: { error: codes.accessChanged, controlOutcome: outcomes.notDispatched },
    });
    expect(leadCalls().map(({ operation }) => operation)).toEqual(["lead-status"]);
  });

  it("keeps one device's in-flight read and assignment valid when another is revoked", async () => {
    await startService();
    const revoked = await phone();
    const retained = await phone();
    const revokedBefore = readGrantEpochs(service, revoked.cookie);
    const retainedBefore = readGrantEpochs(service, retained.cookie);
    const reading = deferred();
    const assigning = deferred();
    const settle = deferred();
    const assigned = { ...lead, workers: [{ sessionId: "codex-worker" }] };
    managed.mockImplementationOnce(async () => {
      reading.release();
      await settle.ready;
      return {
        capable: true,
        remaining: 2,
        eligibility,
        candidates: [{ sessionId: "codex-worker", reason: null }],
      };
    });
    const read = retained.api(assignmentPath);
    let write: ReturnType<typeof retained.api> | undefined;
    try {
      await expect(Promise.race([reading.ready, read])).resolves.toBeUndefined();
      managed.mockResolvedValueOnce({ lead: null }).mockImplementationOnce(async () => {
        assigning.release();
        await settle.ready;
        return { lead: assigned, capable: true, eligibility };
      });
      write = retained.api(
        `managed/project-agent?operation=${assignment.assignOperation}`,
        assignWorkers(["codex-worker"]),
      );
      await expect(Promise.race([assigning.ready, write])).resolves.toBeUndefined();
      await service.request({ operation: "revoke", id: revoked.id });
      expect(readGrantEpochs(service, revoked.cookie)[2]).toBe(revokedBefore[2] + 1);
      expect(readGrantEpochs(service, retained.cookie)).toEqual(retainedBefore);
    } finally {
      settle.release();
      await Promise.allSettled([read, write]);
    }
    await expect(read).resolves.toMatchObject({
      status: 200,
      data: { candidates: [{ sessionId: "codex-worker" }] },
    });
    await expect(write).resolves.toMatchObject({
      status: 200,
      data: { lead: assigned, controlOutcome: assignment.assignSuccessOutcome },
    });
    expect(leadCalls().map(({ operation, deviceId }) => ({ operation, deviceId }))).toEqual(
      [assignment.optionsOperation, "lead-status", assignment.assignOperation].map((operation) => ({
        operation,
        deviceId: retained.id,
      })),
    );
    expect(invalidations()).toEqual([
      {
        operation: "schedule-invalidate",
        deviceId: revoked.id,
        authorizationSource: "device-revoked",
      },
    ]);
  });

  it("preserves the response to a dispatched pause when the device loses its control grant", async () => {
    await startService();
    const device = await phone();
    const entered = deferred();
    const finish = deferred();
    const paused = { ...lead, paused: true, reason: "user-paused" };
    managed.mockImplementationOnce(async () => {
      entered.release();
      await finish.ready;
      return { lead: paused, capable: true };
    });
    const pending = device.api("managed/project-agent", {
      sessionId: "claude-session",
      operation: "pause",
    });
    try {
      await expect(Promise.race([entered.ready, pending])).resolves.toBeUndefined();
      expect(leadCalls()).toEqual([
        { operation: "lead-pause", sessionId: "claude-session", deviceId: device.id },
      ]);
      await service.request({ operation: "set-access", id: device.id, access: "read" });
    } finally {
      finish.release();
    }
    expect(await pending).toEqual({ status: 200, data: { lead: paused, capable: true } });
  });

  it("returns the registered assignment refusal instead of private runtime text", async () => {
    await startService();
    const device = await phone();
    managed.mockResolvedValueOnce({ lead: null }).mockRejectedValueOnce(
      new RuntimeRequestError({
        code: -32000,
        message: "synthetic private text",
        data: {
          detail: codes.workerUnavailable,
          reason: codes.workerTerminalDisconnected,
          controlOutcome: outcomes.notDispatched,
        },
      }),
    );
    expect(await device.api("managed/project-agent", assignWorkers(["codex-worker"]))).toEqual({
      status: 409,
      data: {
        error: codes.workerTerminalDisconnected,
        reason: codes.workerTerminalDisconnected,
        controlOutcome: outcomes.notDispatched,
      },
    });
  });

  it.each(["catalog", "options", "status", "assign"] as const)(
    "withholds a qualification error if access changes during %s",
    async (stage) => {
      await startService();
      const device = await phone();
      const pending = deferred();
      const refusal = async () => {
        await pending.ready;
        throw new RuntimeRequestError({
          code: -32000,
          message: "private runtime detail",
          data: {
            reason: codes.workerTerminalDisconnected,
            controlOutcome: outcomes.notDispatched,
          },
        });
      };
      // The first catalog lookup locates the lead; fail the next call, which builds the candidates.
      if (stage === "catalog") {
        runtime.mockImplementationOnce(runtime.getMockImplementation()!);
        runtime.mockImplementationOnce(refusal);
      } else {
        if (stage === "assign") managed.mockResolvedValueOnce({ lead: null });
        managed.mockImplementationOnce(refusal);
      }
      const read = stage === "catalog" || stage === "options";
      const result = read
        ? device.api(assignmentPath)
        : device.api("managed/project-agent", assignWorkers(["codex-worker"]));
      try {
        await vi.waitFor(() => {
          if (stage === "catalog")
            expect(
              runtime.mock.calls.filter(
                ([input]) => (input as { operation?: string }).operation === "catalog",
              ),
            ).toHaveLength(2);
          else expect(leadCalls()).toHaveLength(stage === "assign" ? 2 : 1);
        });
        if (stage === "options") await service.request({ operation: "revoke", id: device.id });
        else registered = ["second"];
      } finally {
        pending.release();
      }
      const response = await result;
      expect([401, 409]).toContain(response.status);
      expect([codes.accessChanged, codes.accessEnded]).toContain(response.data.error);
      expect(response.data.reason).toBeUndefined();
      expect(JSON.stringify(response.data)).not.toContain(codes.workerTerminalDisconnected);
    },
  );

  it.each(["canonical", "alias"] as const)(
    "rechecks the %s candidate against a fresh catalog before replying",
    async (moved) => {
      await startService();
      indexedWorkerId = "old-codex-worker";
      registered.push("other");
      const device = await scopedBrowser();
      const pending = deferred();
      managed.mockImplementationOnce(async () => {
        await pending.ready;
        return {
          capable: true,
          remaining: 2,
          eligibility,
          candidates: [
            { sessionId: "codex-worker", reason: null },
            { sessionId: indexedWorkerId, reason: codes.sessionIsAWorker, assigned: true },
          ],
        };
      });
      const result = device.api(assignmentPath);
      try {
        await vi.waitFor(() => expect(leadCalls()[0]?.candidateIds).toContain(indexedWorkerId));
        if (moved === "canonical") workerWorkspace = "other";
        else detachedAlias = indexedWorkerId;
      } finally {
        pending.release();
      }
      expect(await result).toEqual({
        status: 200,
        data: {
          capable: true,
          remaining: 2,
          eligibility,
          candidates:
            moved === "canonical"
              ? []
              : [{ sessionId: "codex-worker", agent: "codex", reason: null }],
        },
      });
      expect(runtime).toHaveBeenCalledWith(
        expect.objectContaining({ operation: "catalog", assignmentScopeCheck: true }),
      );
    },
  );

  it.each(["success", "failure"] as const)(
    "rechecks moved candidates after final workspace verification (%s)",
    async (result) => {
      await startService();
      indexedWorkerId = "old-codex-worker";
      registered.push("other");
      const device = await scopedBrowser();
      const workspaceVerificationStarted = deferred();
      const canFinishWorkspaceVerification = deferred();
      const request = runtime.getMockImplementation()!;
      runtime.mockImplementation(async (input) => {
        if ((input as { operation: string }).operation !== "assignment-reply-scope")
          return request(input);
        const workspaces = [...registered];
        workspaceVerificationStarted.release();
        await canFinishWorkspaceVerification.ready;
        const scope = (await request(input)) as { sessions: unknown };
        return { ...scope, workspaces };
      });
      if (result === "success")
        managed.mockResolvedValueOnce({
          capable: true,
          remaining: 2,
          eligibility,
          candidates: [
            { sessionId: "codex-worker", reason: null },
            { sessionId: indexedWorkerId, reason: codes.sessionIsAWorker, assigned: true },
            { sessionId: "devin-session", reason: null },
          ],
        });
      else
        managed.mockRejectedValueOnce(
          new RuntimeRequestError({
            code: -32000,
            message: "synthetic qualification failure",
            data: { reason: codes.workerTerminalDisconnected },
          }),
        );

      const pending = device.api(assignmentPath);
      try {
        await expect(
          Promise.race([workspaceVerificationStarted.ready, pending]),
        ).resolves.toBeUndefined();
        // The workspace grant set stays identical. Only this candidate's ownership changes.
        workerWorkspace = "other";
      } finally {
        canFinishWorkspaceVerification.release();
        runtime.mockImplementation(request);
      }
      expect(await pending).toEqual(
        result === "success"
          ? {
              status: 200,
              data: {
                capable: true,
                remaining: 2,
                eligibility,
                candidates: [{ sessionId: "devin-session", agent: "devin", reason: null }],
              },
            }
          : { status: 409, data: { error: codes.accessChanged } },
      );
    },
  );

  it.each([
    { writing: false, accepted: true },
    { writing: false, accepted: false },
    { writing: true, accepted: true },
    { writing: true, accepted: false },
  ])(
    "withholds a stale final catalog response (writing=$writing, accepted=$accepted)",
    async ({ writing, accepted }) => {
      await startService();
      const device = await phone();
      const copiedCatalog = deferred();
      const pending = deferred();
      const readCatalog = runtime.getMockImplementation()!;
      runtime.mockImplementation(async (input) => {
        const snapshot = await readCatalog(input);
        // The runtime has already copied the old registration and session rows.
        if ((input as { assignmentScopeCheck?: boolean }).assignmentScopeCheck) {
          copiedCatalog.release();
          await pending.ready;
        }
        return snapshot;
      });
      if (writing) managed.mockResolvedValueOnce({ lead: null });
      if (accepted)
        managed.mockResolvedValueOnce(
          writing
            ? { lead: { ...lead, workers: [{ sessionId: "second-worker" }] }, capable: true }
            : {
                capable: true,
                remaining: 2,
                eligibility,
                candidates: [{ sessionId: "second-worker", reason: null }],
              },
        );
      else
        managed.mockRejectedValueOnce(
          new RuntimeRequestError({
            code: -32000,
            message: "synthetic qualification failure",
            data: {
              reason: codes.workerTerminalDisconnected,
              controlOutcome: outcomes.notDispatched,
            },
          }),
        );

      const result = writing
        ? device.api("managed/project-agent", assignWorkers(["second-worker"]))
        : device.api(assignmentPath);
      try {
        await expect(Promise.race([copiedCatalog.ready, result])).resolves.toBeUndefined();
        registered = ["first"];
      } finally {
        pending.release();
        runtime.mockImplementation(readCatalog);
      }
      expect(await result).toEqual({
        status: 409,
        data: {
          error: codes.accessChanged,
          ...(writing && { controlOutcome: accepted ? outcomes.unknown : outcomes.notDispatched }),
        },
      });
    },
  );

  it.each(["missing reply", "access changed"] as const)(
    "requires reconciliation when registration is followed by %s",
    async (failure) => {
      await startService();
      const device = await phone();
      const assigned = { ...lead, workers: [{ sessionId: "codex-worker" }] };
      managed.mockResolvedValueOnce({ lead: null }).mockImplementationOnce(async () => {
        currentLead = assigned;
        if (failure === "missing reply") throw new Error("transport disconnected");
        await service.request({ operation: "set-access", id: device.id, access: "read" });
        return { lead: assigned, capable: true, eligibility };
      });
      const response = await device.api(
        "managed/project-agent?operation=" + assignment.assignOperation,
        assignWorkers(["codex-worker"]),
      );
      expect(response.data.controlOutcome).toBe(outcomes.unknown);
      expect(response.data.lead).toBeUndefined();
      expect(leadCalls().map(({ operation }) => operation)).toEqual([
        "lead-status",
        assignment.assignOperation,
      ]);
      const before = Date.now();
      const readback = await device.api("managed/project-agent?sessionId=claude-session");
      expect(readback).toEqual({
        status: 200,
        data: { lead: assigned, capable: true, hostNow: expect.any(Number) },
      });
      expect(readback.data.hostNow).toBeGreaterThanOrEqual(before);
      expect(readback.data.hostNow).toBeLessThanOrEqual(Date.now());
    },
  );

  it("sets one up in the device's name and accepts legacy settings without forwarding them", async () => {
    await startService();
    const device = await phone();
    expect(await device.api("managed/project-agent?sessionId=claude-session")).toMatchObject({
      status: 200,
      data: { lead: null },
    });
    const scope = { maxAutoTurns: 10, approvals: ["command"], answers: true };
    const designated = await device.api("managed/project-agent", {
      sessionId: "claude-session",
      operation: "designate",
      scope: {
        ...scope,
        workspaceIds: ["nonexistent"],
        policies: ["workspace-write-auto-review"],
        maxLanes: 1,
        allowAutoReview: true,
        maxWorkers: 1,
      },
    });
    expect(designated).toMatchObject({
      status: 200,
      data: { lead: { sessionId: "claude-session" } },
    });
    expect(leadCalls().at(-1)).toEqual({
      operation: "lead-designate",
      sessionId: "claude-session",
      deviceId: device.id,
      scope,
    });
    currentLead = { ...lead, scope: { ...lead.scope, approvals: ["command"] } };
    for (const operation of ["pause", "resume", "release"])
      expect(
        (await device.api("managed/project-agent", { sessionId: "claude-session", operation }))
          .status,
      ).toBe(200);
    expect(leadCalls().map((call) => call.operation)).toEqual([
      "lead-status",
      "lead-designate",
      "lead-pause",
      // Resuming checks what it resumes first.
      "lead-status",
      "lead-resume",
      "lead-release",
    ]);
    expect(leadCalls().every((call) => call.deviceId === device.id)).toBe(true);
    expect(leadCalls().find((call) => call.operation === "lead-resume")).toMatchObject({
      authorizedWorkspaceIds: ["first"],
    });
  });

  it.each(["devin", "antigravity"])(
    "reads and designates a %s Project Agent without Claude Code",
    async (agent) => {
      await startService(false);
      const device = await phone();
      const sessionId = `${agent}-session`;
      const scope = { maxAutoTurns: 10, approvals: ["command"], answers: true };
      const designate = { sessionId, operation: "designate", scope };
      expect([
        await device.api(`managed/project-agent?sessionId=${sessionId}`),
        await device.api("managed/project-agent", designate),
      ]).toMatchObject([
        { status: 200, data: { lead: null, capable: true } },
        { status: 200, data: { lead: { sessionId }, capable: true } },
      ]);

      const restricted = await scopedBrowser(true);
      expect((await restricted.api("managed/project-agent", designate)).status).toBe(403);
      expect(leadCalls()).toEqual([
        {
          operation: "lead-status",
          sessionId,
          deviceId: device.id,
          authorizedWorkspaceIds: ["first", "second"],
        },
        { operation: "lead-designate", sessionId, deviceId: device.id, scope },
      ]);
    },
  );

  it("preserves optional Worker retry deadlines in the paired overview", async () => {
    await startService();
    const device = await phone();
    const request = () => device.api("managed/project-agent?sessionId=claude-session");
    const worker = { sessionId: "codex-worker", status: "unavailable" };
    const hostNow = 1_796_000_000_002;
    const retryAt = hostNow + 60_000;
    currentLead = {
      ...lead,
      workers: [{ ...worker, admissionRetryAt: retryAt }, { sessionId: "second-worker" }],
    };
    managed.mockResolvedValueOnce({ lead: currentLead, capable: true, hostNow });
    const response = await request();
    expect(response.status).toBe(200);
    expect(response.data.hostNow).toBe(hostNow);
    expect(response.data.lead.workers).toEqual([
      { ...worker, admissionRetryAt: retryAt },
      { sessionId: "second-worker" },
    ]);

    const afterPause = hostNow + 3_600_000;
    const paused = {
      ...currentLead,
      paused: true,
      workers: [{ ...worker, admissionRetryAt: afterPause + 60_000 }],
    };
    managed.mockResolvedValueOnce({ lead: paused, capable: true, hostNow: afterPause });
    expect(
      await device.api("managed/project-agent", {
        sessionId: "claude-session",
        operation: "pause",
      }),
    ).toMatchObject({ status: 200, data: { lead: paused, hostNow: afterPause } });

    expect((await request()).data).not.toHaveProperty("hostNow");
    currentLead = { ...lead, workers: [worker] };
    const old = (await request()).data;
    expect(old.lead.workers).toEqual([worker]);
    expect(old.hostNow).toEqual(expect.any(Number));
  });

  it("forwards role eligibility and preserves the existing error with a specific reason", async () => {
    await startService();
    const device = await phone();
    const eligibility = {
      executionSide: "terminal",
      availability: { available: false, reason: "lead-claude-terminal-disconnected" },
      toolsReady: null,
    };
    managed.mockResolvedValueOnce({ lead: null, capable: false, eligibility });
    expect(await device.api("managed/project-agent?sessionId=claude-session")).toMatchObject({
      status: 200,
      data: { lead: null, capable: false, eligibility },
    });
    managed.mockRejectedValueOnce(
      new RuntimeRequestError({
        code: -32000,
        message: "AgentKib command failed",
        data: {
          detail: "lead-requires-managed-claude",
          reason: "lead-claude-terminal-disconnected",
        },
      }),
    );
    expect(
      await device.api("managed/project-agent", {
        sessionId: "claude-session",
        operation: "designate",
        scope: {},
      }),
    ).toMatchObject({
      status: 409,
      data: { error: "lead-requires-managed-claude", reason: "lead-claude-terminal-disconnected" },
    });
  });

  it.each(["native-session-unconfirmed", "unverified-session-identity"])(
    "serves the same paired Codex designation conflict for %s",
    async (reason) => {
      await startService(false);
      const device = await phone();
      const sessionId = "codex-worker";
      managed.mockRejectedValueOnce(
        new RuntimeRequestError({
          code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
          message: "AgentKib command failed",
          data: { detail: "lead-unavailable", reason },
        }),
      );
      expect(
        await device.api("managed/project-agent", { sessionId, operation: "designate", scope: {} }),
      ).toMatchObject({
        status: 409,
        data: { error: "lead-unavailable", reason },
      });
      expect(leadCalls().at(-1)).toMatchObject({
        operation: "lead-designate",
        sessionId,
        deviceId: device.id,
      });
    },
  );

  it("keeps the HTTP failure code and exposes unreadable queue state when removing a Worker", async () => {
    await startService();
    const device = await phone();
    managed.mockRejectedValueOnce(
      new RuntimeRequestError({
        code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
        message: "AgentKib command failed",
        data: { detail: "project-agent-failed", reason: "worker-state-unavailable" },
      }),
    );
    const result = await device.api("managed/project-agent", {
      sessionId: "claude-session",
      operation: "remove-worker",
      worker: "codex-worker",
    });
    expect(result).toMatchObject({
      status: 500,
      data: { error: "project_agent_failed", reason: "worker-state-unavailable" },
    });
  });

  it("keeps the paired stop conflict when a worker live probe fails", async () => {
    await startService();
    const device = await phone();
    managed.mockRejectedValueOnce(
      new RuntimeRequestError({
        code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
        message: "AgentKib command failed",
        data: { detail: "worker-not-running", reason: "worker-probe-failed" },
      }),
    );
    await expect(
      device.api("managed/project-agent", {
        sessionId: "claude-session",
        operation: "stop-worker",
        worker: "codex-worker",
      }),
    ).resolves.toMatchObject({
      status: 409,
      data: { error: "worker-not-running", reason: "worker-probe-failed" },
    });
  });

  it("still requires Claude Code verification for Claude Code Project Agents", async () => {
    await startService(false);
    const device = await phone();
    const unavailable = { status: 503, data: { error: "capability_unavailable" } };
    expect(await device.api("managed/project-agent?sessionId=claude-session")).toMatchObject(
      unavailable,
    );
    expect(
      await device.api("managed/project-agent", {
        sessionId: "claude-session",
        operation: "designate",
        scope: { maxAutoTurns: 10 },
      }),
    ).toMatchObject(unavailable);
    expect(leadCalls()).toEqual([]);
  });

  it("continues an authorized Worker in the caller's name and returns the send receipt", async () => {
    await startService();
    const paired = await phone();
    const requestId = "b617e326-3733-4646-8081-fee66e83e13c";
    const body = {
      operation: "continue-worker",
      sessionId: "claude-session",
      worker: "codex-worker",
      runtimeBootId: "boot",
      turnId: "interrupted-turn",
      requestId,
      locale: "zh-CN",
    };
    const endpoint = "managed/project-agent";
    expect(await (await phone("read")).api(endpoint, body)).toMatchObject({ status: 403 });
    expect(await paired.api(endpoint, { ...body, worker: "unknown" })).toMatchObject({
      status: 403,
    });
    expect(await paired.api(endpoint, { ...body, text: "arbitrary text" })).toMatchObject({
      status: 400,
    });
    expect(leadCalls()).toHaveLength(0);
    const receipt = { accepted: false, controlOutcome: outcomes.unknown, requestId };
    managed.mockResolvedValueOnce(receipt);
    expect(await paired.api(endpoint, body)).toEqual({ status: 200, data: receipt });
    expect(leadCalls()).toEqual([
      {
        ...body,
        operation: "lead-worker-continue",
        deviceId: paired.id,
        authorizedWorkspaceIds: ["first", "second"],
      },
    ]);
  });

  it("changes its settings, and lets one worker go or stops its turn, in the device's name", async () => {
    await startService();
    const device = await phone();
    currentLead = { ...lead, scope: { ...lead.scope, approvals: ["command"] } };
    const call = (body: Record<string, unknown>) =>
      device.api("managed/project-agent", { sessionId: "claude-session", ...body });
    // A change keeps what it does not name, and this device answers for all of it.
    expect(
      await call({
        operation: "update",
        scope: { maxLanes: 3, workspaceIds: ["elsewhere"], maxAutoTurns: 15, stallMinutes: 18 },
      }),
    ).toMatchObject({
      status: 200,
      data: { lead: { scope: { maxLanes: PROJECT_AGENT_MAX_WORKERS } } },
    });
    for (const operation of ["stop-worker", "remove-worker"])
      expect((await call({ operation, worker: "codex-worker" })).status).toBe(200);
    // A session this device cannot reach is no worker it acts on.
    expect((await call({ operation: "stop-worker", worker: "unknown" })).status).toBe(403);
    expect((await call({ operation: "remove-worker" })).status).toBe(400);
    expect(leadCalls()).toEqual([
      { operation: "lead-status", sessionId: "claude-session", deviceId: device.id },
      {
        operation: "lead-update",
        sessionId: "claude-session",
        deviceId: device.id,
        scope: { maxAutoTurns: 15, stallMinutes: 18 },
        authorizedWorkspaceIds: ["first"],
      },
      {
        operation: "lead-worker-stop",
        sessionId: "claude-session",
        deviceId: device.id,
        worker: "codex-worker",
      },
      {
        operation: "lead-worker-remove",
        sessionId: "claude-session",
        deviceId: device.id,
        worker: "codex-worker",
      },
    ]);
  });

  it("lets a fully authorized device update or clear a Worker role in its own name", async () => {
    await startService();
    const device = await phone();
    currentLead = lead;
    const base = { sessionId: "claude-session", operation: "worker-role", worker: "codex-worker" };
    const role = { label: "Validation", description: "Run checks." };
    for (const value of [role, null]) {
      expect(await device.api("managed/project-agent", { ...base, role: value })).toMatchObject({
        status: 200,
      });
      expect(leadCalls().at(-1)).toEqual({
        operation: "lead-worker-role",
        sessionId: "claude-session",
        deviceId: device.id,
        authorizedWorkspaceIds: ["first"],
        worker: "codex-worker",
        role: value,
      });
    }
    expect(await device.api("managed/project-agent", base)).toMatchObject({ status: 400 });
    expect(
      await device.api("managed/project-agent", { ...base, role, updatedBy: "project-agent" }),
    ).toMatchObject({ status: 400 });
    currentLead = { ...lead, scope: { ...lead.scope, workspaceIds: ["first", "elsewhere"] } };
    expect(await device.api("managed/project-agent", { ...base, role })).toMatchObject({
      status: 403,
    });
    expect(leadCalls().at(-1)).toMatchObject({ operation: "lead-status" });
  });

  it("does not let a device take responsibility for workers outside its reach", async () => {
    await startService();
    const device = await phone();
    currentLead = { ...lead, scope: { ...lead.scope, workspaceIds: ["first", "elsewhere"] } };
    for (const operation of ["update", "resume"]) {
      const result = await device.api("managed/project-agent", {
        sessionId: "claude-session",
        operation,
        ...(operation === "update" ? { scope: { workspaceIds: ["first"] } } : {}),
      });
      expect(result).toMatchObject({ status: 403 });
    }
    expect(leadCalls().map((call) => call.operation)).toEqual(["lead-status", "lead-status"]);
  });

  it("preserves device authorization through listener restart and labels application quit", async () => {
    await startService();
    service.setSharedRuntimePrimary(false);
    const device = await phone();
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: false,
      allowedWorkspaceIds: [],
    });
    expect(await device.api("access")).toMatchObject({ status: 200, data: { status: "approved" } });
    expect(invalidations()).toEqual([]);
    await service.dispose();
    expect(invalidations()).toEqual([
      { operation: "schedule-invalidate", deviceId: device.id, quitting: true },
    ]);
  });

  it("invalidates only the paired device whose access was downgraded or revoked", async () => {
    await startService();
    const downgraded = await phone();
    const revoked = await phone();
    const setReadOnly = () =>
      service.request({ operation: "set-access", id: downgraded.id, access: "read" });

    let savedSendGrant: boolean | undefined;
    managed.mockImplementationOnce(async () => {
      const { credentials } = JSON.parse(
        await readFile(join(directory, "web-access.json"), "utf8"),
      );
      savedSendGrant = credentials.find(
        ({ device }: { device: { id: string } }) => device.id === downgraded.id,
      )?.device.send;
      return {};
    });
    await setReadOnly();
    expect(savedSendGrant).toBe(true); // The runtime fences prepared work before the new save.
    await setReadOnly();
    await service.request({ operation: "revoke", id: revoked.id });
    await service.request({ operation: "revoke", id: "agentkib-local-owner" });
    expect(invalidations()).toEqual([
      {
        operation: "schedule-invalidate",
        deviceId: downgraded.id,
        authorizationSource: "access-downgraded",
      },
      {
        operation: "schedule-invalidate",
        deviceId: revoked.id,
        authorizationSource: "device-revoked",
      },
    ]);
  });

  it("lets a device without full access see one, and nothing more", async () => {
    await startService();
    const restricted = await scopedBrowser(true);
    expect((await restricted.api("managed/project-agent?sessionId=claude-session")).status).toBe(
      200,
    );
    for (const operation of [
      "designate",
      "update",
      "pause",
      "resume",
      "release",
      "remove-worker",
      "stop-worker",
      "worker-role",
    ])
      expect(
        (
          await restricted.api("managed/project-agent", {
            sessionId: "claude-session",
            operation,
            ...(operation === "designate" || operation === "update"
              ? { scope: { workspaceIds: ["first"] } }
              : {}),
            ...(operation.endsWith("-worker") ? { worker: "codex-worker" } : {}),
            ...(operation === "worker-role" ? { worker: "codex-worker", role: null } : {}),
          })
        ).status,
      ).toBe(403);
    expect(leadCalls().map((call) => call.operation)).toEqual(["lead-status"]);
    expect(leadCalls()[0]).toMatchObject({ authorizedWorkspaceIds: ["first"] });
    expect(
      (
        await restricted.api("managed/project-agent", {
          sessionId: "claude-session",
          operation: "everything",
        })
      ).status,
    ).toBe(400);
  });

  it("discards Project Agent status if a workspace is unregistered during its read", async () => {
    await startService();
    const device = await phone();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    managed.mockImplementationOnce(async () => {
      await blocked;
      return { lead, capable: true };
    });
    const result = device.api("managed/project-agent?sessionId=claude-session");
    try {
      await vi.waitFor(() => expect(leadCalls()).toHaveLength(1));
      registered = ["first"];
    } finally {
      release();
    }
    expect(await result).toEqual({ status: 409, data: { error: "access_changed" } });
  });
});
