// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { createServer, request } from "node:http";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebControlState, WebAccessService, type WebDevice } from "./service";
import { projectClaudeCapabilities } from "./session-capability-projection";
import { AttachmentStore } from "./attachments";
import { approveLegacyBrowser } from "./legacy-pairing-fixture";
import type { ArtifactListing } from "./artifacts";
import {
  REMOTE_ERROR_CODES,
  sessionProviderCapabilities,
  type SessionReconciliation,
} from "@agentkib/runtime-protocol";
import { LocalRuntimeTrace, localRuntimeTracePaths } from "@agentkib/backend/local-runtime-trace";
import { DESKTOP_ARTIFACT_ORIGIN, desktopArtifactResponse } from "../desktop-artifact-protocol";
import { readRuntimeDiagnostics } from "../runtime-diagnostics-report";
import { RuntimeRequestError } from "../runtime-host";
import { LocalConversationResponse } from "./conversation-transport";
import { WebRequestTraces } from "./request-trace";

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

describe("Claude host control boundary", () => {
  let directory: string;
  let service: WebAccessService;
  let control: ReturnType<typeof createWebControlState>;
  let trace: LocalRuntimeTrace | undefined;
  let port: number;
  let cookie: string;
  let csrf: string;
  let bootId: string;
  let deviceId: string;
  let revision: number;
  let completed: boolean;
  let workspaceRegistered: boolean;
  const workspaceRequest = vi.fn(async () =>
    workspaceRegistered
      ? [{ id: "workspace", name: "Synthetic workspace", path: join(directory, "workspace") }]
      : [],
  );
  const receipts = new Map<string, Record<string, unknown>>();
  const runtime = vi.fn<(value: unknown) => Promise<unknown>>();
  const managed = vi.fn<(value: unknown) => Promise<unknown>>();
  const codexManaged = vi.fn<(value: unknown) => Promise<unknown>>();
  const receipt = vi.fn(
    async ({ requestId }: { requestId: string; deviceId: string }) =>
      receipts.get(requestId) ?? { found: false, requestId },
  );

  async function http(path: string, body?: Record<string, unknown>) {
    return new Promise<{ status: number; body: Record<string, unknown>; cookies?: string[] }>(
      (resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port,
            path: `/api/web/v1${path}`,
            method: body ? "POST" : "GET",
            headers: {
              Connection: "close",
              ...(cookie ? { Cookie: cookie } : {}),
              ...(body
                ? {
                    "Content-Type": "application/json",
                    Origin: `http://127.0.0.1:${port}`,
                    "X-CSRF-Token": csrf,
                    "X-AgentKib-Protocol": "2",
                  }
                : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            res.on("end", () =>
              resolve({
                status: res.statusCode!,
                body: JSON.parse(Buffer.concat(chunks).toString()),
                cookies: res.headers["set-cookie"],
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(body ? JSON.stringify(body) : undefined);
      },
    );
  }
  async function configure(allowedWorkspaceIds = ["workspace"]) {
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: true,
      allowedWorkspaceIds,
    });
  }
  async function pairBrowser(
    grants: Partial<
      Pick<WebDevice, "send" | "approve" | "manage" | "attachments" | "advancedControl">
    >,
  ) {
    const access = await http("/access");
    cookie = access.cookies![0].split(";")[0];
    csrf = String(access.body.csrfToken);
    bootId = String(access.body.bootId);
    return approveLegacyBrowser(service, cookie, grants);
  }
  async function upload(owner = deviceId) {
    const store = new AttachmentStore(join(directory, "attachments"));
    const item = await store.upload(
      (async function* () {
        yield Buffer.from("synthetic attachment");
      })(),
      { deviceId: owner, sessionId: "claude-session" },
      "notes.txt",
      "text/plain",
      () => undefined,
    );
    return { store, item };
  }
  beforeEach(async () => {
    receipts.clear();
    receipt.mockClear();
    runtime.mockReset();
    managed.mockReset();
    codexManaged.mockReset();
    revision = 4;
    completed = false;
    workspaceRegistered = true;
    cookie = csrf = bootId = "";
    directory = await mkdtemp(join(tmpdir(), "agentkib-claude-host-"));
    await mkdir(join(directory, "workspace"));
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    port = (listener.address() as { port: number }).port;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    const claudeRequest = async (value: unknown) => {
      const params = value as Record<string, unknown>;
      if (params.operation === "catalog")
        return {
          sessions: [
            { id: "claude-session", workspace_id: "workspace", agent: "claude-code" },
            { id: "other-claude", workspace_id: "workspace", agent: "claude-code" },
            { id: "codex-session", workspace_id: "workspace", agent: "codex" },
          ],
          workspaces: [],
        };
      if (params.operation === "live")
        return {
          executionMode: "claude-managed",
          workspaceId: "workspace",
          runtimeBootId: "runtime-one",
          revision,
          status: completed ? "idle" : revision === 4 ? "idle" : "running",
          sendEnabled: revision === 4 || completed,
          turnId: "turn",
          stopEnabled: !completed,
        };
      if (params.operation === "capabilities")
        return { features: { attachments: { available: true }, context: { available: false } } };
      if (params.operation === "send") {
        revision = 5;
        return {
          accepted: true,
          completed: false,
          requestId: params.requestId,
          controlOutcome: "accepted",
          runtimeBootId: "runtime-one",
        };
      }
      return {
        accepted: true,
        requestId: params.requestId,
        controlOutcome: "accepted",
      };
    };
    runtime.mockImplementation(claudeRequest);
    managed.mockImplementation(claudeRequest);
    control = createWebControlState();
    service = new WebAccessService({
      dataDir: directory,
      staticDir: directory,
      desktopOrigin: "app://bundle",
      runtimeRequest: runtime,
      claudeManagedRequest: managed,
      managedRequest: codexManaged,
      sharedControl: control,
      receiptRequest: receipt,
      workspaceRequest,
      verifiedClaudeManaged: true,
      traceRequest: (event) => trace?.record(event),
    });
    await service.initialize();
    await configure();
    deviceId = await pairBrowser({
      send: true,
      approve: true,
      manage: true,
      attachments: true,
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await service.dispose();
    await trace?.close();
    trace = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  it.each([
    { operation: "approve", correlated: true },
    { operation: "answer", correlated: true },
    { operation: "approve", correlated: false },
  ])(
    "uses only correlated desktop $operation acknowledgements for paired refusals ($correlated)",
    async ({ operation, correlated }) => {
      const implementation = managed.getMockImplementation()!;
      managed.mockImplementation(async (input) => {
        const params = input as Record<string, unknown>;
        if (params.operation !== operation) return implementation(input);
        revision = 5;
        return {
          accepted: true,
          requestId: params.requestId,
          sessionId: correlated ? params.sessionId : "other-claude",
          runtimeBootId: "runtime-one",
        };
      });
      const decision =
        operation === "approve"
          ? { approvalId: "permission" }
          : { questionId: "question", answers: { q: ["A"] } };
      const input = {
        sessionId: "claude-session",
        expectedRevision: 4,
        turnId: "turn",
        ...decision,
      };
      expect(
        await service.localClaude({
          ...input,
          operation,
          requestId: randomUUID(),
          ...(operation === "approve" && { decision: "allow" }),
        }),
      ).toMatchObject({ accepted: true });
      expect(service.interactionDecisions).toBe(control.interactionDecisions);
      const result = await http(`/${operation}`, {
        ...input,
        bootId,
        requestId: randomUUID(),
        interactionDecisionId: operation === "approve" ? "choice:allow" : "answer",
        interactionRuntimeBootId: "runtime-one",
      });
      expect(result).toMatchObject({
        status: 409,
        body: {
          error: "interaction_expired",
          reason: correlated ? "interaction-handled-elsewhere" : "interaction-state-changed",
          controlOutcome: "not-dispatched",
        },
      });
      expect(
        managed.mock.calls.filter(
          ([params]) => (params as { operation: string }).operation === operation,
        ),
      ).toHaveLength(1);
    },
  );

  it("projects readonly follower settings and workspace browsing without granting native writes", async () => {
    await writeFile(join(directory, "workspace", "readme.md"), "workspace-only fixture");
    const implementation = runtime.getMockImplementation()!;
    const provider = sessionProviderCapabilities("claude-code")!;
    runtime.mockImplementation(async (value) => {
      const params = value as Record<string, unknown>;
      if (params.operation === "live")
        return { ...((await implementation(value)) as object), executionMode: "claude-follower" };
      if (params.operation === "capabilities")
        return {
          executionMode: "claude-follower",
          features: {
            resources: { available: true },
            context: { available: false },
            "settings-state": { available: true },
            settings: { available: false },
          },
        };
      if (params.operation === "settings-state")
        return {
          available: true,
          executionMode: "claude-follower",
          provider,
          revision: 4,
          current: { model: "real-model", permissionMode: "auto", maxContextTokens: 1000000 },
          historicalSettings: { model: "old-model" },
          historicalUsage: {
            available: true,
            state: "stale",
            historical: true,
            usedTokens: 99,
            contextWindow: 1000,
          },
          defaults: {},
          writable: {},
          models: [{ id: "real-model", efforts: [] }],
        };
      if (params.operation === "usage")
        return {
          available: true,
          state: "stale",
          usedTokens: 24,
          reason: "model-context-window-unavailable",
        };
      if (params.operation === "resources")
        return {
          available: true,
          executionMode: "claude-follower",
          revision: 4,
          skills: [],
          plugins: [],
          apps: [],
        };
      return implementation(value);
    });
    const settings = await service.localRequest("/managed/settings?sessionId=claude-session");
    expect(settings).toMatchObject({
      status: 200,
      body: {
        current: { modelId: "real-model", permissionMode: "auto", maxContextTokens: 1000000 },
        historicalSettings: { modelId: "old-model" },
        provider: { composer: provider.composer },
        usage: { usedTokens: 24, state: "stale" },
        writable: {
          model: { available: false },
          permissionMode: { available: false },
          restoreDefaults: { available: false },
        },
      },
    });
    expect((settings.body as any).usage).not.toHaveProperty("contextWindow");
    const resources = await service.localRequest("/managed/resources?sessionId=claude-session");
    expect(resources).toMatchObject({
      status: 200,
      body: {
        resources: expect.arrayContaining([
          expect.objectContaining({ name: "readme.md", kind: "file" }),
        ]),
      },
    });
    const resourceId = (resources.body as { resources: { id: string }[] }).resources[0]!.id;
    const access = await service.localRequest("/access");
    const sent = await service.localRequest("/send", {
      bootId: (access.body as { bootId: string }).bootId,
      sessionId: "claude-session",
      requestId: randomUUID(),
      expectedRevision: 4,
      text: "synthetic guard check",
      resourceIds: [resourceId],
    });
    expect(sent).toMatchObject({
      status: 409,
      body: { error: "context_unavailable", controlOutcome: "not-dispatched" },
    });
    expect(
      runtime.mock.calls.some(([value]) => (value as Record<string, unknown>).operation === "send"),
    ).toBe(false);
    await configure([]);
    expect(await http("/managed/settings?sessionId=claude-session")).toMatchObject({ status: 403 });
    expect(await http("/managed/resources?sessionId=claude-session")).toMatchObject({
      status: 403,
    });
  });

  it("refuses restricted-device Claude control outside the current workspace allowlist", async () => {
    await configure([]);
    bootId = String((await http("/access")).body.bootId);
    trace = new LocalRuntimeTrace(directory);
    const requestId = randomUUID();
    const result = await http("/send", {
      bootId,
      sessionId: "claude-session",
      requestId,
      expectedRevision: 4,
      text: "private test prompt",
    });
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({
      error: REMOTE_ERROR_CODES.providerControlNotAllowed,
      controlOutcome: "not-dispatched",
    });
    expect(
      runtime.mock.calls.some(([value]) => (value as Record<string, unknown>).operation === "send"),
    ).toBe(false);
    await trace.close();
    const contents = await readFile(localRuntimeTracePaths(directory)[0]!, "utf8");
    const dimensions = {
      method: "host.request",
      operation: "send",
      stage: "host-admission",
      outcome: "refused",
      reason: REMOTE_ERROR_CODES.providerControlNotAllowed,
    };
    expect(
      contents
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      expect.objectContaining({
        kind: "control-delivery",
        stage: "host-received",
        operation: "send",
        source: "paired",
      }),
      expect.objectContaining({ ...dimensions, kind: "request", v: 1 }),
    ]);
    for (const value of [requestId, deviceId, cookie, "claude-session", "private test prompt"])
      expect(contents).not.toContain(value);
    const report = await readRuntimeDiagnostics(directory);
    expect(report.trace.requestOutcomes).toEqual([{ ...dimensions, count: 1 }]);
    expect(report.recentFailures).toEqual([{ ...dimensions, at: expect.any(Number) }]);
  });

  it("correlates paired and desktop send arrivals with projected receipt states", async () => {
    trace = new LocalRuntimeTrace(directory);
    const remoteId = randomUUID();
    const localId = randomUUID();
    const input = { sessionId: "claude-session", expectedRevision: 4, text: "private test prompt" };
    expect(await http("/send", { ...input, bootId, requestId: remoteId })).toMatchObject({
      status: 200,
      body: { requestId: remoteId, controlOutcome: "accepted" },
    });

    expect((await http(`/requests/${remoteId}`)).body).toEqual({
      found: false,
      requestId: remoteId,
    });
    for (const status of ["pending", "unknown", "not-dispatched", "accepted"]) {
      receipts.set(remoteId, {
        found: true,
        status,
        requestId: remoteId,
        sessionId: input.sessionId,
        operation: "send",
        ack: { detail: "private receipt detail" },
      });
      const response = await http(`/requests/${remoteId}`);
      expect(response).toMatchObject({ status: 200, body: { status, requestId: remoteId } });
      expect(response.body).not.toHaveProperty("requestFingerprint");
    }

    // A response for a different ID does not classify this request's outcome.
    receipts.set(remoteId, { found: false, requestId: randomUUID() });
    await http(`/requests/${remoteId}`);
    receipts.set(remoteId, {
      found: true,
      requestId: remoteId,
      operation: "send",
      status: "accepted",
      workspaceId: "outside-scope",
    });
    expect((await http(`/requests/${remoteId}`)).status).toBe(403);
    revision = 4;
    expect(
      await service.localClaude({ ...input, operation: "send", requestId: localId }),
    ).toMatchObject({
      requestId: localId,
      controlOutcome: "accepted",
    });
    expect(await service.localClaude({ operation: "receipt", requestId: localId })).toEqual({
      found: false,
      requestId: localId,
    });

    await trace.close();
    const contents = await readFile(localRuntimeTracePaths(directory)[0]!, "utf8");
    const rows = contents
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((row) => row.kind === "control-delivery");
    const fingerprint = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);
    const remote = { kind: "control-delivery", requestFingerprint: fingerprint(remoteId) };
    const local = { kind: "control-delivery", requestFingerprint: fingerprint(localId) };
    expect(rows.map(({ v: _version, at: _time, ...row }) => row)).toEqual([
      { ...remote, stage: "host-received", operation: "send", source: "paired" },
      ...["missing", "pending", "unknown", "not-dispatched", "accepted"].map((state) => ({
        ...remote,
        stage: "receipt",
        state,
      })),
      { ...local, stage: "host-received", operation: "send", source: "desktop" },
      { ...local, stage: "receipt", state: "missing" },
    ]);
    for (const value of [
      remoteId,
      localId,
      deviceId,
      cookie,
      input.sessionId,
      input.text,
      "private receipt detail",
    ])
      expect(contents).not.toContain(value);
  });

  it("traces a runtime failure after forwarding a send as unknown without its raw detail", async () => {
    trace = new LocalRuntimeTrace(directory);
    const implementation = runtime.getMockImplementation()!;
    const privateError = "cannot open /private/synthetic-file";
    runtime.mockImplementation(async (value) => {
      if ((value as { operation: string }).operation === "send")
        throw new RuntimeRequestError({
          code: -32000,
          message: "AgentKib command failed",
          data: { detail: privateError },
        });
      return implementation(value);
    });
    expect(
      await http("/send", {
        bootId,
        sessionId: "claude-session",
        requestId: randomUUID(),
        expectedRevision: 4,
        text: "test a lost reply",
      }),
    ).toMatchObject({
      status: 500,
      body: { error: REMOTE_ERROR_CODES.requestFailed, controlOutcome: "unknown" },
    });
    await trace.close();
    const report = await readRuntimeDiagnostics(directory);
    expect(report.trace.genericReasonRequests).toBe(1);
    expect(report.trace.requestOutcomes).toEqual([
      {
        method: "host.request",
        operation: "send",
        stage: "host-dispatch",
        outcome: "unknown",
        reason: REMOTE_ERROR_CODES.requestFailed,
        count: 1,
      },
    ]);
    expect(JSON.stringify(report)).not.toContain(privateError);
  });

  it("records a finished empty response once when close follows before the trace microtask", async () => {
    const record = vi.fn();
    const traces = new WebRequestTraces(record);
    const response = new LocalConversationResponse();
    traces.observe("OPTIONS", "/api/web/v1/catalog", response, {
      request: false,
      dispatched: false,
      priorUncertain: false,
    });
    response.writeHead(204);
    response.end();
    response.destroy();
    await Promise.resolve();
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation: "catalog",
        stage: "host-response",
        outcome: "completed",
      }),
    );
  });
  it("routes Claude release with both revision and Runtime identity without touching Codex", async () => {
    const requestId = randomUUID();
    const result = await http("/managed/release", {
      agent: "claude-code",
      bootId,
      sessionId: "claude-session",
      requestId,
      expectedRevision: 4,
    });
    expect(result.status).toBe(200);
    expect(managed).toHaveBeenCalledWith({
      operation: "release",
      sessionId: "claude-session",
      requestId,
      deviceId,
      expectedRevision: 4,
      runtimeBootId: "runtime-one",
    });
    expect(codexManaged).not.toHaveBeenCalled();
    await service.localClaude({
      operation: "release",
      sessionId: "claude-session",
      requestId: randomUUID(),
      expectedRevision: 4,
      deviceId: "spoofed",
    });
    expect(managed).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operation: "release",
        runtimeBootId: "runtime-one",
        expectedRevision: 4,
        deviceId: "agentkib-local-owner",
      }),
    );
  });
  it("rejects the removed Claude adoption route without dispatch", async () => {
    const requestId = randomUUID();
    expect(
      await http("/managed/adopt", {
        agent: "claude-code",
        bootId,
        sessionId: "claude-session",
        requestId,
        deviceId: "spoofed",
      }),
    ).toMatchObject({ status: 404 });
    expect(managed).not.toHaveBeenCalled();
    expect(codexManaged).not.toHaveBeenCalled();
  });
  it("also rejects adoption through the trusted desktop route without dispatch", async () => {
    const requestId = randomUUID();
    const desktop = await service.localRequest("/access");
    expect(
      await service.localRequest("/managed/adopt", {
        agent: "claude-code",
        bootId: (desktop.body as { bootId: string }).bootId,
        sessionId: "claude-session",
        requestId,
      }),
    ).toMatchObject({ status: 404 });
    expect(managed).not.toHaveBeenCalled();
    expect(codexManaged).not.toHaveBeenCalled();
  });
  it.each(["release", "reconcile"])(
    "checks workspace authorization before Claude %s preflight reads live state",
    async (operation) => {
      await configure([]);
      bootId = String((await http("/access")).body.bootId);
      runtime.mockClear();
      expect(
        await http(`/managed/${operation}`, {
          agent: "claude-code",
          bootId,
          sessionId: "claude-session",
          requestId: randomUUID(),
          expectedRevision: 4,
          ...(operation === "reconcile" ? { endOwnedProcess: true } : {}),
        }),
      ).toMatchObject({
        status: 403,
        body: {
          error: REMOTE_ERROR_CODES.workspaceNotAuthorized,
          controlOutcome: "not-dispatched",
        },
      });
      expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "live" }));
      expect(managed).not.toHaveBeenCalledWith(expect.objectContaining({ operation }));
    },
  );
  it("keeps Claude release behind manage permission", async () => {
    cookie = "";
    const access = await http("/access");
    cookie = access.cookies![0].split(";")[0];
    csrf = String(access.body.csrfToken);
    await approveLegacyBrowser(service, cookie, { send: true, manage: false });
    expect(
      await http("/managed/release", {
        agent: "claude-code",
        bootId,
        sessionId: "claude-session",
        requestId: randomUUID(),
      }),
    ).toMatchObject({ status: 403 });
    expect(managed).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "release" }));
  });
  it.each(["resume", "queue-resume", "goal-resume"])(
    "resumes Claude %s as the trusted desktop identity",
    async (operation) => {
      const implementation = runtime.getMockImplementation()!;
      runtime.mockImplementation(async (value) =>
        (value as Record<string, unknown>).operation === "capabilities"
          ? {
              executionMode: "claude-managed",
              features: { [operation]: { available: true } },
            }
          : implementation(value),
      );
      const requestId = randomUUID();
      const desktop = await service.localRequest("/access");
      expect(
        await service.localRequest("/managed/action", {
          operation,
          bootId: (desktop.body as { bootId: string }).bootId,
          sessionId: "claude-session",
          requestId,
          expectedRevision: 4,
        }),
      ).toMatchObject({ status: 200 });
      expect(runtime).toHaveBeenCalledWith(
        expect.objectContaining({
          operation,
          sessionId: "claude-session",
          deviceId: "desktop-local",
        }),
      );
    },
  );
  it("projects queue row availability without leaking the submitting device ID", async () => {
    cookie = "";
    const access = await http("/access");
    cookie = access.cookies![0].split(";")[0];
    deviceId = await approveLegacyBrowser(service, cookie, {
      send: true,
      advancedControl: true,
    });
    const original = runtime.getMockImplementation()!;
    runtime.mockImplementation(async (value) =>
      (value as Record<string, unknown>).operation === "queue-list"
        ? {
            data: [
              {
                id: "mine",
                status: "pending",
                actions: { steer: { available: true } },
                queueSteerDeviceId: deviceId,
              },
              {
                id: "elsewhere",
                status: "pending",
                hasAttachments: true,
                actions: { update: { available: false }, steer: { available: true } },
                queueSteerDeviceId: "submitter-device-budget",
              },
            ],
          }
        : original(value),
    );
    const response = await http("/managed/queue?sessionId=claude-session");
    expect(response).toMatchObject({
      status: 200,
      body: {
        data: [
          { id: "mine", actions: { steer: { available: true } } },
          {
            id: "elsewhere",
            actions: { update: { available: false }, steer: { available: false } },
            hasAttachments: true,
          },
        ],
      },
    });
    expect(JSON.stringify(response.body)).not.toContain("submitter-device-budget");
  });

  describe("opening a connected terminal's native model picker", () => {
    const operation = "open-model-picker";
    const sessionId = "claude-session";
    let mode: string;
    let status: string;
    let feature: { available: boolean } | undefined;
    let ackRuntime: string;
    const dispatched = () =>
      runtime.mock.calls
        .map(([params]) => params as Record<string, unknown>)
        .filter((params) => params.operation === operation);
    const body = (fields: Record<string, unknown> = {}) => ({
      operation,
      sessionId,
      bootId,
      requestId: randomUUID(),
      expectedRevision: revision,
      ...fields,
    });
    beforeEach(() => {
      mode = "claude-follower";
      status = "idle";
      feature = { available: true };
      ackRuntime = "runtime-one";
      const implementation = runtime.getMockImplementation()!;
      const request = async (value: unknown) => {
        const params = value as Record<string, unknown>;
        if (params.operation === "capabilities")
          return { executionMode: mode, features: feature ? { [operation]: feature } : {} };
        if (params.operation === "live")
          return { ...((await implementation(value)) as object), executionMode: mode, status };
        if (params.operation !== operation) return implementation(value);
        const requestId = String(params.requestId);
        const ack = {
          accepted: true,
          controlOutcome: "accepted",
          requestId,
          sessionId,
          runtimeBootId: ackRuntime,
        };
        receipts.set(requestId, {
          found: true,
          requestId,
          sessionId,
          workspaceId: "workspace",
          operation,
          executionMode: mode,
          expectedRevision: revision,
          runtimeBootId: "runtime-one",
          status: "accepted",
          publicInputHash: params.publicInputHash,
          ack,
        });
        return ack;
      };
      runtime.mockImplementation(request);
      managed.mockImplementation(request);
    });
    it("uses only the settings grant and the connected session for desktop, Web and replay", async () => {
      const capsPath = "/managed/capabilities?agent=claude-code&sessionId=claude-session";
      expect(await http(capsPath)).toMatchObject({
        body: { features: { [operation]: { available: false } } },
      });
      expect(await http("/managed/action", body())).toMatchObject({ status: 403 });
      expect(dispatched()).toHaveLength(0);
      const desktop = await service.localRequest("/access");
      const local = body({ bootId: (desktop.body as { bootId: string }).bootId });
      expect(await service.localRequest("/managed/action", local)).toMatchObject({
        status: 200,
        body: { requestId: local.requestId },
      });
      expect(dispatched()[0]).toEqual({
        operation,
        sessionId,
        deviceId: "desktop-local",
        requestId: local.requestId,
        expectedRevision: revision,
        publicInputHash: expect.any(String),
        runtimeBootId: "runtime-one",
        experimentalEnabled: true,
      });
      cookie = "";
      const access = await http("/access");
      cookie = access.cookies![0].split(";")[0];
      csrf = String(access.body.csrfToken);
      await approveLegacyBrowser(service, cookie, { settings: true, advancedControl: true });
      expect(await http(capsPath)).toMatchObject({
        body: { features: { [operation]: { available: true } } },
      });
      const browser = body();
      for (let i = 0; i < 2; i++)
        expect(await http("/managed/action", browser)).toMatchObject({
          status: 200,
          body: { requestId: browser.requestId },
        });
      expect(dispatched()).toHaveLength(2);
      expect(
        runtime.mock.calls.flat().map((params) => (params as Record<string, unknown>).operation),
      ).not.toEqual(expect.arrayContaining(["create"]));
      expect(managed).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "settings" }));
      expect(codexManaged).not.toHaveBeenCalled();
      await configure([]);
      expect(await http("/managed/action", browser)).toMatchObject({ status: 403 });
      expect(dispatched()).toHaveLength(2);
    });
    it("refuses missing capabilities, a busy terminal, another executor, stale state and unexpected input", async () => {
      const access = await service.localRequest("/access");
      bootId = (access.body as { bootId: string }).bootId;
      const open = (fields?: Record<string, unknown>) =>
        service.localRequest("/managed/action", body(fields));
      feature = undefined;
      expect(await open()).toMatchObject({ status: 409 });
      feature = { available: true };
      status = "running";
      expect(await open()).toMatchObject({ status: 409 });
      status = "idle";
      mode = "claude-managed";
      expect(await open()).toMatchObject({ status: 409 });
      mode = "claude-follower";
      expect(await open({ expectedRevision: revision - 1 })).toMatchObject({ status: 409 });
      expect(await open({ model: "other" })).toMatchObject({ status: 400 });
      expect(dispatched()).toHaveLength(0);
    });
    it("keeps a mismatched acknowledgement uncertain, including on replay", async () => {
      const access = await service.localRequest("/access");
      const input = body({ bootId: (access.body as { bootId: string }).bootId });
      ackRuntime = "previous-runtime";
      for (let i = 0; i < 2; i++)
        expect(await service.localRequest("/managed/action", input)).toMatchObject({
          status: 502,
          body: { error: "outcome_unknown" },
        });
      expect(await service.localRequest(`/requests/${input.requestId}`)).toMatchObject({
        status: 503,
        body: { error: "receipt_unavailable" },
      });
      expect(dispatched()).toHaveLength(1);
    });
  });
  describe("a Claude next-turn settings request", () => {
    // The list CLI 2.1.311 reports at initialize, as the backend's settings-state carries it.
    const models = [
      { id: "default", resolvedModel: "claude-opus-5-5", efforts: ["low", "high", "max"] },
      { id: "opus", resolvedModel: "claude-opus-5-5", efforts: ["low", "high", "max"] },
      { id: "haiku", resolvedModel: "claude-haiku-5-5", efforts: [] },
    ];
    beforeEach(() => {
      const implementation = runtime.getMockImplementation()!;
      runtime.mockImplementation(async (value) => {
        const operation = (value as Record<string, unknown>).operation;
        if (operation === "capabilities")
          return { executionMode: "claude-managed", features: { settings: { available: true } } };
        if (operation === "settings-state")
          return {
            available: true,
            executionMode: "claude-managed",
            revision: 4,
            current: { model: "opus" },
            selected: { model: null, effort: null, permissionMode: null },
            models,
            writable: { model: { available: true }, effort: { available: true } },
          };
        return implementation(value);
      });
    });
    async function settings(fields: Record<string, unknown>) {
      const desktop = await service.localRequest("/access");
      return service.localRequest("/managed/action", {
        operation: "settings",
        bootId: (desktop.body as { bootId: string }).bootId,
        sessionId: "claude-session",
        requestId: randomUUID(),
        expectedRevision: 4,
        ...fields,
      });
    }
    const forwarded = () =>
      runtime.mock.calls
        .map(([value]) => value as Record<string, unknown>)
        .filter((value) => value.operation === "settings");

    it.each([
      ["OPUS", "opus"],
      ["Claude-Haiku-5-5", "haiku"],
      // A full ID two aliases resolve to means the named one, not the moving default.
      ["claude-opus-5-5", "opus"],
      ["default", "default"],
    ])("forwards /model %s as the listed %s", async (typed, model) => {
      expect(
        await settings({ model: typed, effort: model === "haiku" ? undefined : "high" }),
      ).toMatchObject({ status: 200 });
      expect(forwarded()).toEqual([expect.objectContaining({ model })]);
    });

    it("validates an effort-only request for the selected alias against a concrete catalog ID", async () => {
      const implementation = runtime.getMockImplementation()!;
      runtime.mockImplementation(async (value) => {
        const result = await implementation(value);
        return (value as Record<string, unknown>).operation === "settings-state"
          ? {
              ...(result as Record<string, unknown>),
              selected: { model: "fable" },
              models: [{ id: "claude-fable-5-2", efforts: ["max"] }],
            }
          : result;
      });
      expect(await settings({ effort: "max" })).toMatchObject({ status: 200 });
      expect(forwarded()).toEqual([expect.objectContaining({ effort: "max" })]);
      expect(forwarded()[0]).not.toHaveProperty("model");
    });

    it.each([
      [{ model: "no-such-model" }, "unsupported_model"],
      [{ model: "best" }, "unsupported_model"],
      [{ model: "HAIKU", effort: "high" }, "unsupported_effort"],
      [{ effort: "xhigh" }, "unsupported_effort"],
      [{ serviceTierId: null }, "invalid_input"],
    ])("refuses %j before the backend as %s", async (fields, error) => {
      expect(await settings(fields)).toMatchObject({
        status: 400,
        body: { error, controlOutcome: "not-dispatched" },
      });
      expect(forwarded()).toEqual([]);
    });
  });
  it.each([
    "claude-owner-busy",
    "claude-background-session-running",
    "claude-owner-check-unavailable",
    "owner-opened-elsewhere",
    "claude-cli-unavailable",
  ])("preserves %s when Claude send is blocked before dispatch", async (reason) => {
    const implementation = runtime.getMockImplementation()!;
    runtime.mockImplementation(async (value) => {
      const result = await implementation(value);
      return (value as Record<string, unknown>).operation === "live"
        ? { ...(result as Record<string, unknown>), sendEnabled: false, ownershipReason: reason }
        : result;
    });
    expect(
      await http("/send", {
        bootId,
        sessionId: "claude-session",
        requestId: randomUUID(),
        expectedRevision: 4,
        text: "hello",
      }),
    ).toMatchObject({ status: 409, body: { error: reason, controlOutcome: "not-dispatched" } });
    expect(runtime).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "send" }));
  });
  it.each(["claude-owner-busy", "owner-opened-elsewhere", "claude-owner-check-unavailable"])(
    "preserves a correlated definitive %s result after the Claude send race",
    async (reason) => {
      const implementation = runtime.getMockImplementation()!;
      runtime.mockImplementation(async (value) => {
        const params = value as Record<string, unknown>;
        return params.operation === "send"
          ? {
              accepted: false,
              completed: false,
              requestId: params.requestId,
              runtimeBootId: "runtime-one",
              controlOutcome: "not-dispatched",
              reason,
            }
          : implementation(value);
      });
      expect(
        await http("/send", {
          bootId,
          sessionId: "claude-session",
          requestId: randomUUID(),
          expectedRevision: 4,
          text: "hello",
        }),
      ).toMatchObject({ status: 409, body: { error: reason, controlOutcome: "not-dispatched" } });
    },
  );
  it.each(["claude-owner-busy", "owner-opened-elsewhere", "claude-owner-check-unavailable"])(
    "preserves a definitive %s release rejection",
    async (reason) => {
      managed.mockImplementation(async (value) => {
        const params = value as Record<string, unknown>;
        return {
          accepted: false,
          completed: false,
          requestId: params.requestId,
          controlOutcome: "not-dispatched",
          reason,
        };
      });
      expect(
        await http("/managed/release", {
          agent: "claude-code",
          bootId,
          sessionId: "claude-session",
          requestId: randomUUID(),
          expectedRevision: 4,
        }),
      ).toMatchObject({ status: 409, body: { error: reason, controlOutcome: "not-dispatched" } });
    },
  );
  it.each(["capabilities", "inspect"])(
    "exposes scoped Claude %s through the desktop conversation bridge",
    async (operation) => {
      expect(
        await service.localRequest(
          `/managed/${operation}?agent=claude-code&sessionId=claude-session`,
        ),
      ).toMatchObject({ status: 200 });
      expect(managed).toHaveBeenCalledWith({
        operation,
        sessionId: "claude-session",
        experimentalEnabled: true,
      });
      expect(codexManaged).not.toHaveBeenCalled();
      workspaceRegistered = false;
      managed.mockClear();
      expect(
        await service.localRequest(
          `/managed/${operation}?agent=claude-code&sessionId=claude-session`,
        ),
      ).toMatchObject({ status: 403 });
      expect(managed).not.toHaveBeenCalled();
    },
  );
  it("shares local Claude admission and completion notifications with desktop and Remote controls", async () => {
    const implementation = managed.getMockImplementation()!;
    let finish!: (value: unknown) => void;
    managed.mockImplementation(async (value) => {
      if ((value as Record<string, unknown>).operation === "send")
        return new Promise((resolve) => {
          finish = resolve;
        });
      return implementation(value);
    });
    const changed = vi.fn();
    service.onControlChanged(changed);
    const requestId = randomUUID();
    const first = service.localClaude({
      operation: "send",
      sessionId: "claude-session",
      requestId,
      expectedRevision: 4,
      text: "first",
    });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    const desktop = await service.localRequest("/access");
    for (const send of [
      () =>
        http("/send", {
          bootId,
          sessionId: "claude-session",
          requestId: randomUUID(),
          expectedRevision: 4,
          text: "remote",
        }),
      () =>
        service.localRequest("/send", {
          bootId: (desktop.body as { bootId: string }).bootId,
          sessionId: "claude-session",
          requestId: randomUUID(),
          expectedRevision: 4,
          text: "desktop",
        }),
    ]) {
      expect(await send()).toMatchObject({
        status: 409,
        body: { error: "operation_busy", controlOutcome: "not-dispatched" },
      });
    }
    expect(
      managed.mock.calls.filter(
        ([value]) => (value as Record<string, unknown>).operation === "send",
      ),
    ).toHaveLength(1);
    finish({ accepted: true, requestId, controlOutcome: "accepted", runtimeBootId: "runtime-one" });
    expect(await first).toMatchObject({ accepted: true });
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith("claude-session"));
    expect((await http("/live?sessionId=claude-session")).body).toMatchObject({
      sendEnabled: true,
    });
  });
  it("rejects local Claude while Remote owns admission and preserves a lost local outcome until its receipt", async () => {
    const implementation = runtime.getMockImplementation()!;
    let reject!: (error: Error) => void;
    runtime.mockImplementation(async (value) => {
      if ((value as Record<string, unknown>).operation === "send")
        return new Promise((_resolve, fail) => {
          reject = fail;
        });
      return implementation(value);
    });
    const requestId = randomUUID();
    const remote = http("/send", {
      bootId,
      sessionId: "claude-session",
      requestId,
      expectedRevision: 4,
      text: "remote",
    });
    await vi.waitFor(() => expect(reject).toBeTypeOf("function"));
    expect(
      await service.localClaude({
        operation: "send",
        sessionId: "claude-session",
        requestId: randomUUID(),
        expectedRevision: 4,
        text: "local",
      }),
    ).toMatchObject({ accepted: false, error: "operation_busy", controlOutcome: "not-dispatched" });
    reject(new Error("receipt lost"));
    expect(await remote).toMatchObject({ status: 500, body: { controlOutcome: "unknown" } });
    const sendReceipt = {
      found: true,
      requestId,
      sessionId: "claude-session",
      operation: "send",
      status: "accepted",
    };
    receipts.set(requestId, { ...sendReceipt, operation: "stop" });
    expect((await http(`/requests/${requestId}`)).status).toBe(200);
    expect(control.receiptObservation.get(requestId)).toMatchObject({
      operation: "send",
      deviceId,
    });
    expect((await service.localRequest("/live?sessionId=claude-session")).body).toMatchObject({
      status: "idle",
      sendEnabled: true,
    });
    receipts.set(requestId, sendReceipt);
    await http(`/requests/${requestId}`);
    expect(control.receiptObservation.get(requestId)).toBeUndefined();
    const localId = randomUUID();
    const managedImplementation = managed.getMockImplementation()!;
    let rejectLocal!: (error: Error) => void;
    managed.mockImplementation(async (value) => {
      if ((value as Record<string, unknown>).operation === "send")
        return new Promise((_resolve, fail) => {
          rejectLocal = fail;
        });
      return managedImplementation(value);
    });
    const local = service.localClaude({
      operation: "send",
      sessionId: "claude-session",
      requestId: localId,
      expectedRevision: 4,
      text: "local",
    });
    const failed = expect(local).rejects.toThrow("receipt lost");
    await vi.waitFor(() =>
      expect(
        managed.mock.calls.filter(
          ([value]) => (value as Record<string, unknown>).operation === "send",
        ),
      ).toHaveLength(1),
    );
    rejectLocal(new Error("receipt lost"));
    await failed;
    managed.mockImplementation(managedImplementation);
    expect(control.receiptObservation.get(localId)).toMatchObject({ operation: "send" });
    expect(
      await service.localClaude({
        operation: "send",
        sessionId: "claude-session",
        requestId: localId,
        expectedRevision: 4,
        text: "local",
      }),
    ).toMatchObject({ controlOutcome: "unknown" });
    expect(
      await service.localClaude({ operation: "live", sessionId: "claude-session" }),
    ).toMatchObject({ status: "idle", sendEnabled: true });
    managed.mockImplementationOnce(async (value) => ({
      requestId: (value as Record<string, unknown>).requestId,
      accepted: false,
      controlOutcome: "not-dispatched",
    }));
    expect(
      await service.localClaude({
        operation: "reconcile",
        sessionId: "claude-session",
        requestId: randomUUID(),
      }),
    ).toMatchObject({ controlOutcome: "not-dispatched" });
    expect(control.receiptObservation.get(localId)).toMatchObject({ operation: "send" });
    receipts.set(localId, {
      found: true,
      requestId: localId,
      sessionId: "claude-session",
      operation: "send",
      status: "accepted",
    });
    await service.localClaude({ operation: "receipt", requestId: localId });
    expect(control.receiptObservation.get(localId)).toBeUndefined();
    expect(
      managed.mock.calls.filter(
        ([value]) => (value as Record<string, unknown>).operation === "send",
      ),
    ).toHaveLength(1);
  });
  it("reports a missing staged file without changing the send receipt disposition", async () => {
    const { store, item } = await upload();
    await rm(join(directory, "attachments", item.id));
    const result = await http("/send", {
      bootId,
      sessionId: "claude-session",
      requestId: randomUUID(),
      expectedRevision: 4,
      text: "",
      attachmentIds: [item.id],
    });
    expect(result).toMatchObject({
      status: 500,
      body: {
        error: REMOTE_ERROR_CODES.requestFailed,
        reason: REMOTE_ERROR_CODES.attachmentChanged,
        controlOutcome: "not-dispatched",
      },
    });
    expect(await store.pendingRequests("claude-session")).toEqual([]);
    expect(
      runtime.mock.calls.some(([value]) => (value as Record<string, unknown>).operation === "send"),
    ).toBe(false);
  });

  it("refuses to delete an attachment referenced by an accepted queued message", async () => {
    cookie = "";
    deviceId = await pairBrowser({ send: true, advancedControl: true, attachments: true });
    const { store, item } = await upload();
    const sessionId = "claude-session";
    const requestId = randomUUID();
    revision = 5;
    const original = runtime.getMockImplementation()!;
    const queued = async (value: unknown) => {
      const reply = await original(value);
      const { operation } = value as { operation?: string };
      return operation === "capabilities"
        ? {
            executionMode: "claude-managed",
            features: { attachments: { available: true }, "queue-add": { available: true } },
          }
        : reply;
    };
    runtime.mockImplementation(queued);
    managed.mockImplementation(queued);

    expect(
      await http("/managed/action", {
        agent: "claude-code",
        operation: "queue-add",
        bootId,
        sessionId,
        requestId,
        expectedRevision: revision,
        text: "read this after the current turn",
        attachmentIds: [item.id],
      }),
    ).toMatchObject({ status: 200, body: { accepted: true, requestId } });
    expect(
      await http("/attachments/delete", {
        sessionId,
        attachmentId: item.id,
        version: item.version,
      }),
    ).toMatchObject({ status: 409, body: { error: REMOTE_ERROR_CODES.attachmentInUse } });
    expect(await store.list(deviceId, sessionId)).toEqual([{ ...item, sent: true }]);
    await expect(readFile(join(directory, "attachments", item.id), "utf8")).resolves.toBe(
      "synthetic attachment",
    );
  });

  it("reports a corrupt attachment index on deletion without returning its contents", async () => {
    const { item } = await upload();
    await writeFile(join(directory, "attachments", "index.json"), "private invalid index");
    const result = await http("/attachments/delete", {
      sessionId: "claude-session",
      attachmentId: item.id,
      version: item.version,
    });
    expect(result).toMatchObject({
      status: 500,
      body: {
        error: REMOTE_ERROR_CODES.requestFailed,
        reason: REMOTE_ERROR_CODES.attachmentIndexInvalid,
      },
    });
    expect(JSON.stringify(result.body)).not.toContain("private");
  });

  it("removes a new pin when the host rejects before Runtime dispatch", async () => {
    const { store, item } = await upload();
    const result = await http("/send", {
      bootId,
      sessionId: "claude-session",
      requestId: randomUUID(),
      expectedRevision: 4,
      text: "",
      attachmentIds: [item.id],
      resourceIds: ["not-supported"],
    });
    expect(result.status).toBe(403);
    expect(result.body.controlOutcome).toBe("not-dispatched");
    expect(await store.pendingRequests("claude-session")).toEqual([]);
    await expect(
      store.remove(deviceId, "claude-session", item.id, item.version),
    ).resolves.toBeUndefined();
    expect(
      runtime.mock.calls.some(([value]) => (value as Record<string, unknown>).operation === "send"),
    ).toBe(false);
  });
  it("retains uncertain pins across a new store and idle snapshots without matching completion", async () => {
    const { store, item } = await upload();
    const requestId = randomUUID();
    await http("/send", {
      bootId,
      sessionId: "claude-session",
      requestId,
      expectedRevision: 4,
      text: "",
      attachmentIds: [item.id],
    });
    completed = true;
    await http("/live?sessionId=claude-session");
    expect(await store.pendingRequests("claude-session")).toEqual([{ deviceId, requestId }]);
    await expect(store.remove(deviceId, "claude-session", item.id, item.version)).rejects.toThrow(
      "attachment_in_use",
    );
    receipts.set(requestId, {
      found: true,
      requestId,
      sessionId: "claude-session",
      status: "accepted",
      completionObserved: true,
    });
    await http("/live?sessionId=claude-session");
    expect(await store.pendingRequests("claude-session")).toEqual([]);
  });
  it("forwards a repeated text request to Runtime fingerprint replay after live revision advances", async () => {
    const requestId = randomUUID();
    const input = {
      operation: "send",
      sessionId: "claude-session",
      requestId,
      expectedRevision: 4,
      text: "same text",
    };
    expect(await service.localClaude(input)).toMatchObject({ accepted: true });
    receipts.set(requestId, {
      found: true,
      requestId,
      sessionId: "claude-session",
      executionMode: "claude-managed",
      status: "accepted",
    });
    expect(await service.localClaude(input)).toMatchObject({ accepted: true });
    expect(
      managed.mock.calls.filter(
        ([value]) => (value as Record<string, unknown>).operation === "send",
      ),
    ).toHaveLength(2);
  });
  it("lets Web retry retrieve the same text receipt after a successful send", async () => {
    const requestId = randomUUID();
    const input = {
      bootId,
      sessionId: "claude-session",
      requestId,
      expectedRevision: 4,
      text: "same text",
    };
    expect((await http("/send", input)).status).toBe(200);
    receipts.set(requestId, {
      found: true,
      requestId,
      sessionId: "claude-session",
      executionMode: "claude-managed",
      status: "accepted",
    });
    expect((await http("/send", input)).status).toBe(200);
  });
  it("returns the original attachment receipt after completion and attachment deletion", async () => {
    const { store, item } = await upload("agentkib-local-owner");
    const requestId = randomUUID();
    const input = {
      operation: "send",
      sessionId: "claude-session",
      requestId,
      expectedRevision: 4,
      text: "read",
      attachmentIds: [item.id],
    };
    expect(await service.localClaude(input)).toMatchObject({ accepted: true });
    receipts.set(requestId, {
      found: true,
      requestId,
      sessionId: "claude-session",
      executionMode: "claude-managed",
      operation: "send",
      expectedRevision: 4,
      ack: { accepted: true, requestId, sessionId: "claude-session", controlOutcome: "accepted" },
      status: "accepted",
      completionObserved: true,
    });
    completed = true;
    await service.localClaude({ operation: "live", sessionId: "claude-session" });
    await store.remove("agentkib-local-owner", "claude-session", item.id, item.version);
    expect(await service.localClaude(input)).toMatchObject({ accepted: true });
    expect(await service.localClaude({ ...input, text: "different" })).toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
    });
    expect(
      managed.mock.calls.filter(
        ([value]) => (value as Record<string, unknown>).operation === "send",
      ),
    ).toHaveLength(1);
  });
  it("replays Web attachment receipts after deletion but rejects changed content", async () => {
    const { store, item } = await upload();
    const requestId = randomUUID();
    const input = {
      bootId,
      sessionId: "claude-session",
      requestId,
      expectedRevision: 4,
      text: "read",
      attachmentIds: [item.id],
    };
    expect((await http("/send", input)).status).toBe(200);
    receipts.set(requestId, {
      found: true,
      requestId,
      sessionId: "claude-session",
      executionMode: "claude-managed",
      operation: "send",
      expectedRevision: 4,
      status: "accepted",
      completionObserved: true,
      ack: { accepted: true, requestId, sessionId: "claude-session", controlOutcome: "accepted" },
    });
    completed = true;
    await http("/live?sessionId=claude-session");
    await store.remove(deviceId, "claude-session", item.id, item.version);
    expect((await http("/send", input)).status).toBe(200);
    expect(await http("/send", { ...input, text: "different" })).toMatchObject({
      status: 409,
      body: { controlOutcome: "unknown" },
    });
    expect(
      runtime.mock.calls.filter(
        ([value]) => (value as Record<string, unknown>).operation === "send",
      ),
    ).toHaveLength(1);
  });
  it.each(["Web", "owner"])(
    "keeps unknown %s attachment replay conflicts pinned without another dispatch",
    async (client) => {
      const owner = client === "owner" ? "agentkib-local-owner" : deviceId;
      const { store, item } = await upload(owner);
      const requestId = randomUUID();
      const input = {
        operation: "send",
        bootId,
        sessionId: "claude-session",
        requestId,
        expectedRevision: 4,
        text: "read",
        attachmentIds: [item.id],
      };
      if (client === "owner")
        expect(await service.localClaude(input)).toMatchObject({ accepted: true });
      else expect((await http("/send", input)).status).toBe(200);
      receipts.set(requestId, {
        found: true,
        requestId,
        sessionId: "claude-session",
        executionMode: "claude-managed",
        operation: "send",
        expectedRevision: 4,
        status: "unknown",
        completionObserved: false,
      });
      for (const changed of [
        { ...input, text: "changed" },
        { ...input, attachmentIds: [randomUUID()] },
      ]) {
        const result =
          client === "owner"
            ? await service.localClaude(changed)
            : (await http("/send", changed)).body;
        expect(result).toMatchObject({ controlOutcome: "unknown" });
        await expect(store.remove(owner, "claude-session", item.id, item.version)).rejects.toThrow(
          "attachment_in_use",
        );
      }
      expect(
        (client === "owner" ? managed : runtime).mock.calls.filter(
          ([value]) => (value as Record<string, unknown>).operation === "send",
        ),
      ).toHaveLength(1);
    },
  );
  it("returns definitive non-dispatch only after matching the stored attachment semantics", async () => {
    const { store, item } = await upload();
    const requestId = randomUUID();
    await store.inputForAgent(deviceId, "claude-session", [item.id], "read", "claude", requestId);
    receipts.set(requestId, {
      found: true,
      requestId,
      sessionId: "claude-session",
      executionMode: "claude-managed",
      operation: "send",
      expectedRevision: 4,
      status: "not-dispatched",
      ack: { accepted: false, completed: false, requestId, controlOutcome: "not-dispatched" },
    });
    expect(
      await http("/send", {
        bootId,
        sessionId: "claude-session",
        requestId,
        expectedRevision: 4,
        text: "read",
        attachmentIds: [item.id],
      }),
    ).toMatchObject({ status: 409, body: { controlOutcome: "not-dispatched" } });
    expect(
      runtime.mock.calls.filter(
        ([value]) => (value as Record<string, unknown>).operation === "send",
      ),
    ).toHaveLength(0);
  });
  it.each(["release", "reconcile"])(
    "keeps an existing managed %s unknown when preflight fails",
    async (operation) => {
      const requestId = randomUUID();
      receipts.set(requestId, {
        found: true,
        requestId,
        status: "unknown",
        executionMode: "claude-managed",
      });
      runtime.mockRejectedValue(new Error("runtime_unavailable"));
      expect(
        await http(`/managed/${operation}`, {
          agent: "claude-code",
          bootId,
          sessionId: "claude-session",
          requestId,
          expectedRevision: 4,
        }),
      ).toMatchObject({ body: { controlOutcome: "unknown" } });
      expect(receipt).toHaveBeenCalledWith({ requestId, deviceId });
      expect(managed).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])(
    "reports a release refused before dispatch only if the scoped receipt is absent (claimed=%s)",
    async (claimed) => {
      const requestId = randomUUID();
      managed.mockImplementationOnce(async () => {
        if (claimed) receipts.set(requestId, { found: true, requestId, status: "unknown" });
        throw new RuntimeRequestError({
          code: -32000,
          message: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
        });
      });
      const result = await http("/managed/release", {
        agent: "claude-code",
        bootId,
        sessionId: "claude-session",
        requestId,
        expectedRevision: 4,
      });
      if (claimed) expect(result.body).toMatchObject({ controlOutcome: "unknown" });
      else
        expect(result).toMatchObject({
          status: 409,
          body: {
            error: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
            controlOutcome: "not-dispatched",
          },
        });
      expect(receipt).toHaveBeenLastCalledWith({ requestId, deviceId });
    },
  );
  it.each([
    { operation: "send", automatic: false },
    { operation: "stop", automatic: false },
    { operation: "send", automatic: true },
    { operation: "stop", automatic: true },
  ] as const)(
    "keeps $operation usable and tracks exact proof after reconcile times out (automatic=$automatic)",
    async ({ operation, automatic }) => {
      const sessionId = "claude-session";
      const requestId = randomUUID();
      const reconcileId = randomUUID();
      const controlField = operation === "send" ? "sendEnabled" : "stopEnabled";
      if (operation === "stop") revision = 5;

      const originalRuntime = runtime.getMockImplementation()!;
      runtime.mockImplementation(async (value) => {
        const params = value as Record<string, unknown>;
        if (params.operation !== operation) return originalRuntime(value);
        return {
          accepted: false,
          completed: false,
          controlOutcome: "unknown",
          runtimeBootId: "runtime-one",
          requestId: params.requestId,
          sessionId,
        };
      });
      const action = {
        bootId,
        requestId,
        sessionId,
        expectedRevision: revision,
        ...(operation === "send" ? { text: "Original input" } : { turnId: "turn" }),
      };
      expect(await http(`/${operation}`, action)).toMatchObject({
        status: 502,
        body: { controlOutcome: "unknown" },
      });
      const live = async () => (await http(`/live?sessionId=${sessionId}`)).body;
      expect((await live())[controlField]).toBe(true);
      expect(control.receiptObservation.get(requestId)).toMatchObject({ operation, deviceId });

      const ack = {
        accepted: false,
        completed: false,
        controlOutcome: "unknown",
        recovery: "orphaned-claude-command",
        requestId,
        sessionId,
      };
      const retired = {
        found: true,
        requestId,
        sessionId,
        workspaceId: "workspace",
        operation,
        executionMode: "claude-managed",
        status: "unknown",
        completionObserved: false,
        ack,
      };
      const started = signal();
      const release = signal();
      const lateRead = signal();
      const settled = signal();
      const unsubscribe = service.onControlChanged((changed) => {
        if (changed === sessionId && !control.receiptObservation.get(requestId)) settled.resolve();
      });
      managed.mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        completed = true;
        receipts.set(requestId, automatic ? retired : { ...retired, ack: null });
        return {
          accepted: true,
          completed: true,
          controlOutcome: "accepted",
          reconciled: true,
          requestId: reconcileId,
          sessionId,
        };
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const response = http("/managed/reconcile", {
          agent: "claude-code",
          bootId,
          requestId: reconcileId,
          sessionId,
        });
        await started.promise;
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await response).toMatchObject({ status: 504, body: { controlOutcome: "unknown" } });
        receipt.mockClear();
        const readReceipt = receipt.getMockImplementation()!;
        receipt.mockImplementationOnce(async (scope) => {
          const value = await readReceipt(scope);
          lateRead.resolve();
          return value;
        });
        release.resolve();
        await vi.advanceTimersByTimeAsync(1_000);
        await lateRead.promise;
      } finally {
        vi.useRealTimers();
        release.resolve();
      }
      expect(receipt).toHaveBeenCalledTimes(1);
      expect(receipt).toHaveBeenLastCalledWith({ requestId, deviceId });
      if (operation === "stop") {
        // A subsequent native turn can be stopped even though the old result stays unknown.
        completed = false;
        revision = 6;
      }
      if (automatic) {
        await settled.promise;
        unsubscribe();
        // A fresh browser sees usable controls without knowing the failed request ID.
        cookie = "";
        expect(await pairBrowser({ send: true })).not.toBe(deviceId);
        expect((await live())[controlField]).toBe(true);
        expect(receipt).toHaveBeenCalledTimes(1);
        expect(
          runtime.mock.calls.filter(
            ([value]) => (value as Record<string, unknown>).operation === operation,
          ),
        ).toHaveLength(1);
        expect(managed).toHaveBeenCalledTimes(1);
        return;
      }
      expect(control.receiptObservation.get(requestId)).toBeDefined();

      const receiptPath = `/requests/${requestId}`;
      for (const mismatch of [
        { requestId: randomUUID() },
        { sessionId: "other-claude" },
        { operation: operation === "send" ? "stop" : "send" },
        { executionMode: "claude-follower" },
        { ack: { ...ack, recovery: undefined } },
        { ack: { ...ack, requestId: randomUUID() } },
      ]) {
        receipts.set(requestId, { ...retired, ...mismatch });
        expect((await http(receiptPath)).status).toBe(200);
        expect(control.receiptObservation.get(requestId)).toBeDefined();
      }
      receipts.set(requestId, retired);
      const originalAccess = { cookie, csrf, bootId };
      cookie = "";
      const anotherDevice = await pairBrowser({ send: true });
      expect(anotherDevice).not.toBe(deviceId);
      expect((await http(receiptPath)).status).toBe(200);
      expect(receipt).toHaveBeenLastCalledWith({ requestId, deviceId: anotherDevice });
      ({ cookie, csrf, bootId } = originalAccess);
      expect(control.receiptObservation.get(requestId)).toBeDefined();

      expect(await http(receiptPath)).toMatchObject({ status: 200, body: retired });
      expect(receipt).toHaveBeenLastCalledWith({ requestId, deviceId });
      expect(control.receiptObservation.get(requestId)).toBeUndefined();
      unsubscribe();
      expect((await live())[controlField]).toBe(true);
      expect(
        runtime.mock.calls.filter(
          ([value]) => value && (value as Record<string, unknown>).operation === operation,
        ),
      ).toHaveLength(1);
      expect(managed).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["/send", "/managed/release"])(
    "keeps %s unknown when its device-scoped receipt lookup fails",
    async (path) => {
      receipt.mockRejectedValueOnce(new Error("receipt_unavailable"));
      expect(
        await http(path, {
          agent: "claude-code",
          bootId,
          sessionId: "claude-session",
          requestId: randomUUID(),
          expectedRevision: 4,
          text: "hello",
        }),
      ).toMatchObject({ body: { controlOutcome: "unknown" } });
      expect(managed).not.toHaveBeenCalled();
      expect(
        runtime.mock.calls.filter(
          ([value]) => (value as Record<string, unknown>).operation === "send",
        ),
      ).toHaveLength(0);
    },
  );
  it.each([
    "claude-command-clear",
    "claude-command-background",
    "claude-command-goal",
    "claude-command-rename",
    "claude-command-settings",
    "claude-command-owner-only",
    REMOTE_ERROR_CODES.claudeTerminalHandoverModelUnconfirmed,
    REMOTE_ERROR_CODES.claudeTerminalHandoverPermissionUnconfirmed,
    REMOTE_ERROR_CODES.claudeTerminalHandoverUnavailable,
    REMOTE_ERROR_CODES.claudeTerminalHandoverWorkspaceUnavailable,
    REMOTE_ERROR_CODES.claudeTerminalReportOwnerUnavailable,
    REMOTE_ERROR_CODES.claudeTerminalReportUnconfirmed,
  ])("passes the Claude refusal %s on to the browser", async (reason) => {
    const implementation = runtime.getMockImplementation()!;
    runtime.mockImplementation(async (value) => {
      const params = value as Record<string, unknown>;
      // The Claude backend reports a refusal in `error`.
      return params.operation === "send"
        ? {
            accepted: false,
            completed: false,
            requestId: params.requestId,
            runtimeBootId: "runtime-one",
            controlOutcome: "not-dispatched",
            error: reason,
          }
        : implementation(value);
    });
    expect(
      await http("/send", {
        bootId,
        sessionId: "claude-session",
        requestId: randomUUID(),
        expectedRevision: 4,
        text: "/config permissionMode=auto",
      }),
    ).toMatchObject({ status: 409, body: { error: reason, controlOutcome: "not-dispatched" } });
  });
  it("gives the command catalog only to a device that can send", async () => {
    const commands = [
      { name: "config", builtin: true, aliases: ["settings"] },
      { name: "probe-skill", description: "A probe skill (project)" },
    ];
    managed.mockResolvedValue({
      sessionId: "claude-session",
      executionMode: "claude-managed",
      commands,
      features: { send: { available: true } },
    });
    const sending = await http("/managed/capabilities?agent=claude-code&sessionId=claude-session");
    expect(sending).toMatchObject({ status: 200, body: { commands } });
    cookie = "";
    const access = await http("/access");
    cookie = access.cookies![0].split(";")[0];
    csrf = String(access.body.csrfToken);
    await approveLegacyBrowser(service, cookie, { send: false, approve: true });
    const reading = await http("/managed/capabilities?agent=claude-code&sessionId=claude-session");
    expect(reading.status).toBe(200);
    expect(reading.body).not.toHaveProperty("commands");
  });
  it("offers Claude deletion to a device that may organize sessions, and only to it", async () => {
    managed.mockResolvedValue({
      sessionId: "claude-session",
      executionMode: "claude-managed",
      features: { delete: { available: true }, rename: { available: true } },
    });
    const capabilities = async () =>
      (await http("/managed/capabilities?agent=claude-code&sessionId=claude-session")).body
        .features as Record<string, unknown>;
    expect(await capabilities()).toEqual({
      delete: { available: false, reason: "permission_denied" },
      rename: { available: false, reason: "permission_denied" },
    });
    cookie = "";
    const access = await http("/access");
    cookie = access.cookies![0].split(";")[0];
    csrf = String(access.body.csrfToken);
    await approveLegacyBrowser(service, cookie, { send: true, organize: true });
    expect(await capabilities()).toEqual({
      delete: { available: true },
      rename: { available: true },
    });
  });

  it("shares the Claude reconciliation observation without sharing recovery permissions", async () => {
    const readRuntime = runtime.getMockImplementation()!;
    let reconciliation: SessionReconciliation | null = null;
    runtime.mockImplementation(async (value) => {
      const snapshot = await readRuntime(value);
      if ((value as { operation: string }).operation !== "live") return snapshot;
      return {
        ...(snapshot as Record<string, unknown>),
        sessionId: "claude-session",
        status: "outcome-unknown",
        sendEnabled: false,
        reconciliation,
      };
    });
    const endProcess = { available: true };
    const fork = { available: true };
    managed.mockResolvedValue({
      sessionId: "claude-session",
      executionMode: "claude-managed",
      features: { "end-process": endProcess, "recovery-fork": fork },
    });

    const livePath = "/live?sessionId=claude-session";
    const capsPath = "/managed/capabilities?agent=claude-code&sessionId=claude-session";
    const observations: (SessionReconciliation | null)[] = [
      { phase: "reconciling" },
      { phase: "unconfirmed" },
      null,
    ];
    for (const observation of observations) {
      reconciliation = observation;
      const expected = {
        status: 200,
        body: { status: "outcome-unknown", sendEnabled: false, reconciliation: observation },
      };
      expect(await service.localRequest(livePath)).toMatchObject(expected);
      expect(await http(livePath)).toMatchObject(expected);
    }

    expect(await service.localRequest(capsPath)).toMatchObject({
      status: 200,
      body: { features: { "end-process": endProcess, "recovery-fork": fork } },
    });
    // The paired device can manage sessions but has no organize grant.
    expect(await http(capsPath)).toMatchObject({
      status: 200,
      body: {
        features: {
          "end-process": endProcess,
          "recovery-fork": { available: false, reason: REMOTE_ERROR_CODES.permissionDenied },
        },
      },
    });
  });

  it("shares the writer restart hint without granting recovery actions", async () => {
    const restart = { available: true };
    const endProcess = { available: false };
    const capabilities = (features: Record<string, { available: boolean }>) => ({
      sessionId: "claude-session",
      executionMode: "claude-managed",
      features,
    });
    managed.mockResolvedValue(
      capabilities({ "writer-cleanup-restart": restart, "end-process": endProcess }),
    );
    const route = "/managed/capabilities?agent=claude-code&sessionId=claude-session";
    expect(await service.localRequest(route)).toMatchObject({
      status: 200,
      body: { features: { "writer-cleanup-restart": restart, "end-process": endProcess } },
    });

    cookie = "";
    await pairBrowser({ send: false, manage: false });
    expect(await http(route)).toMatchObject({
      status: 200,
      body: {
        features: {
          "writer-cleanup-restart": restart,
          "end-process": { available: false, reason: REMOTE_ERROR_CODES.permissionDenied },
        },
      },
    });

    managed.mockResolvedValue(capabilities({}));
    expect((await http(route)).body.features).not.toHaveProperty("writer-cleanup-restart");
  });

  it.each(["missing-send", "allowed", "changed-writer", "changed-route", "claimed"] as const)(
    "admits pending deletion from a locked Claude queue (%s)",
    async (scenario) => {
      const send = scenario === "allowed" || scenario === "changed-route" || scenario === "claimed";
      cookie = "";
      await pairBrowser({ send, advancedControl: true });
      const sessionId = "claude-session";
      const live = {
        sessionId,
        workspaceId: "workspace",
        runtimeBootId: "runtime-one",
        executionMode: "claude-managed",
        status: "outcome-unknown",
        sendEnabled: false,
        revision,
      };
      const features = {
        "queue-list": { available: true },
        "queue-delete": { available: true },
      };
      const original = runtime.getMockImplementation()!;
      const requestId = randomUUID();
      const queuedSubmissionId = "pending-only";
      const request = async (value: unknown) => {
        const params = value as { operation?: string; publicInputHash?: string };
        if (params.operation === "live") return live;
        if (params.operation === "capabilities")
          return {
            ...live,
            features,
            ...(scenario === "changed-writer" && { executionMode: "claude-follower" }),
          };
        if (params.operation === "queue-list") {
          return { data: [{ id: queuedSubmissionId, status: "pending" }] };
        }
        if (
          params.operation === "queue-delete" &&
          (scenario === "claimed" || scenario === "changed-route")
        ) {
          const ack = {
            accepted: false,
            completed: false,
            controlOutcome: "not-dispatched",
            requestId,
            sessionId,
            runtimeBootId: live.runtimeBootId,
            error: "control-preflight-rejected",
            reason:
              scenario === "claimed"
                ? REMOTE_ERROR_CODES.queueItemUnavailableDetail
                : REMOTE_ERROR_CODES.staleClaudeRevision,
          };
          receipts.set(requestId, {
            found: true,
            requestId,
            sessionId,
            runtimeBootId: live.runtimeBootId,
            executionMode: live.executionMode,
            status: "not-dispatched",
            operation: "queue-delete",
            publicInputHash: params.publicInputHash,
            ack,
          });
          return ack;
        }
        return original(value);
      };
      runtime.mockImplementation(request);
      managed.mockImplementation(request);
      if (scenario !== "changed-writer")
        expect(
          await http(`/managed/capabilities?agent=claude-code&sessionId=${sessionId}`),
        ).toMatchObject({
          status: 200,
          body: {
            features: { "queue-list": { available: true }, "queue-delete": { available: send } },
          },
        });
      const action = {
        agent: "claude-code",
        operation: "queue-delete",
        sessionId,
        requestId,
        queuedSubmissionId,
        bootId,
        expectedRevision: revision,
      };
      const result = await http("/managed/action", action);
      if (scenario === "changed-writer" || scenario === "changed-route" || scenario === "claimed") {
        expect(result.status).toBe(409);
        expect(result.body).toEqual({
          error: scenario === "claimed" ? REMOTE_ERROR_CODES.queueItemUnavailable : "stale_state",
          controlOutcome: "not-dispatched",
        });
      } else expect(result.status).toBe(send ? 200 : 403);
      const dispatched = expect.objectContaining({ operation: "queue-delete", queuedSubmissionId });
      if (send) {
        expect(runtime).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: "queue-delete",
            queuedSubmissionId,
            expectedClaudeQueueMode: "claude-managed",
          }),
        );
        if (scenario === "claimed" || scenario === "changed-route") {
          expect(await http("/managed/action", action)).toEqual(result);
          expect(
            runtime.mock.calls.filter(([value]) => dispatched.asymmetricMatch(value)),
          ).toHaveLength(1);
        }
      } else expect(runtime).not.toHaveBeenCalledWith(dispatched);
    },
  );

  it("projects Claude capabilities through actual device roles and LAN transport restrictions", async () => {
    const features = Object.fromEntries(
      ["send", "approve", "release", "reconcile", "files", "attachments"].map((name) => [
        name,
        { available: true },
      ]),
    );
    managed.mockResolvedValue({
      sessionId: "claude-session",
      executionMode: "claude-managed",
      features,
    });
    cookie = "";
    const access = await http("/access");
    cookie = access.cookies![0].split(";")[0];
    csrf = String(access.body.csrfToken);
    await approveLegacyBrowser(service, cookie, {
      send: false,
      approve: false,
      manage: false,
      attachments: false,
      files: false,
    });
    const result = await http("/managed/capabilities?agent=claude-code&sessionId=claude-session");
    expect(result.status).toBe(200);
    expect(result.body.features).toEqual(
      Object.fromEntries(
        Object.keys(features).map((name) => [
          name,
          { available: false, reason: "permission_denied" },
        ]),
      ),
    );
    const caps = projectClaudeCapabilities(
      { features },
      {
        id: "lan-phone",
        name: "Phone",
        createdAt: 0,
        send: true,
        approve: true,
        manage: true,
        files: true,
        attachments: true,
      },
      { lan: true, controlsEnabled: true, fullAccess: false },
      true,
    );
    expect(caps.features.attachments).toEqual({ available: false, reason: "same_origin_required" });
    expect(caps.features.files).toEqual({ available: false, reason: "same_origin_required" });
  });
  it("scopes desktop file IDs to a registered Claude session and rejects traversal and symlinks", async () => {
    await writeFile(join(directory, "workspace", "notes.txt"), "synthetic text");
    await writeFile(join(directory, "outside.txt"), "outside must remain private");
    await symlink(join(directory, "outside.txt"), join(directory, "workspace", "outside.txt"));
    const listing = (await service.localClaude({
      operation: "files",
      sessionId: "claude-session",
    })) as ArtifactListing;
    expect(listing.entries.map((item) => item.name)).toEqual(["notes.txt"]);
    const item = listing.entries[0];
    expect(
      await service.localClaude({
        operation: "file-text",
        sessionId: "claude-session",
        artifactId: item.id,
        revision: item.revision,
      }),
    ).toMatchObject({ text: "synthetic text", revision: item.revision });
    await expect(
      service.localClaude({
        operation: "file-text",
        sessionId: "other-claude",
        artifactId: item.id,
        revision: item.revision,
      }),
    ).rejects.toThrow();
    for (const sessionId of ["unknown", "codex-session"])
      await expect(service.localClaude({ operation: "files", sessionId })).rejects.toThrow(
        "workspace_not_authorized",
      );
    await expect(
      service.localClaude({
        operation: "files",
        sessionId: "claude-session",
        directoryId: "../../",
      }),
    ).rejects.toThrow();
    await expect(
      service.localClaude({
        operation: "file-text",
        sessionId: "claude-session",
        artifactId: join(directory, "outside.txt"),
        revision: item.revision,
      }),
    ).rejects.toThrow();
    workspaceRegistered = false;
    await expect(
      service.localClaude({
        operation: "file-text",
        sessionId: "claude-session",
        artifactId: item.id,
        revision: item.revision,
      }),
    ).rejects.toThrow("workspace_not_authorized");
  });
  it("serves HTML through the isolated desktop protocol and revokes its ticket when the workspace disappears", async () => {
    await writeFile(
      join(directory, "workspace", "index.html"),
      "<html><script>document.body.dataset.synthetic='yes'</script><p>synthetic preview</p></html>",
    );
    const listing = (await service.localClaude({
      operation: "files",
      sessionId: "claude-session",
    })) as ArtifactListing;
    const item = listing.entries[0];
    const issue = (download = false) =>
      service.localClaude({
        operation: "file-preview",
        sessionId: "claude-session",
        artifactId: item.id,
        revision: item.revision,
        download,
      }) as Promise<{ url: string; revision: string }>;
    const ticket = await issue();
    expect(ticket.url.startsWith(`${DESKTOP_ARTIFACT_ORIGIN}/p/`)).toBe(true);
    expect(service.canDownloadDesktopArtifact(ticket.url)).toBe(false);
    const download = await issue(true);
    const downloadUrl = new URL(download.url);
    expect(downloadUrl.origin).toBe(service.desktopArtifactOrigin());
    expect(downloadUrl.hostname).toBe("127.0.0.1");
    expect(downloadUrl.protocol).toBe("http:");
    expect(downloadUrl.port).not.toBe(String(port));
    expect(downloadUrl.port).not.toBe(String(service.relayTargets().preview.port));
    expect(service.canDownloadDesktopArtifact(download.url)).toBe(true);
    const file = await fetch(downloadUrl, { headers: { Origin: "app://bundle" } });
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(await file.text()).toContain("synthetic preview");
    // HTML tickets describe a frozen bundle; its hash differs from the listing's file revision.
    expect(ticket.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(ticket.revision).not.toBe(item.revision);
    const readPreview = () =>
      desktopArtifactResponse(
        new Request(ticket.url, { headers: { Origin: "app://bundle" } }),
        service.desktopArtifactOrigin(),
      );
    const preview = await readPreview();
    expect(preview.status).toBe(200);
    expect(preview.headers.get("content-security-policy")).toContain("sandbox allow-scripts;");
    expect(preview.headers.get("content-security-policy")).not.toContain("allow-same-origin");
    expect(preview.headers.get("content-security-policy")).toContain("app://bundle");
    expect(preview.headers.get("set-cookie")).toBeNull();
    expect(await preview.text()).toContain("synthetic preview");
    await expect(
      service.localClaude({
        operation: "file-preview",
        sessionId: "claude-session",
        artifactId: item.id,
      }),
    ).rejects.toThrow();
    await writeFile(
      join(directory, "workspace", "index.html"),
      "<html>different content after listing</html>",
    );
    await expect(
      service.localClaude({
        operation: "file-preview",
        sessionId: "claude-session",
        artifactId: item.id,
        revision: item.revision,
      }),
    ).rejects.toThrow("artifact_changed");
    // An already issued ticket is the original frozen bundle, not a live pointer to the new file.
    expect(await (await readPreview()).text()).toContain("synthetic preview");
    workspaceRegistered = false;
    const revoked = await readPreview();
    expect(revoked.ok).toBe(false);
    expect(await revoked.text()).not.toContain("synthetic preview");
  });
});
