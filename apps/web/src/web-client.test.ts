import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sortSessions } from "@agentkib/session-catalog";
import { isBusyRead, retryBusyRead } from "@agentkib/session-ui";
import {
  applyConversationCatalogPatch,
  ApiError,
  conversationCatalogPatch,
  conversationReconnectDelay,
  decodeApiError,
  isRetryableReadStateUpdateError,
  isTemporaryReadStateError,
  mergeCatalogSessions,
  REMOTE_ERROR_CODES,
  rememberConversationCatalogPatch,
  SseParser,
  WebClient,
  SESSION_MESSAGE_LIMITS,
  type ConversationSessionSummary,
} from "@agentkib/web-client";

const info = {
  protocolVersion: 1,
  conversationProtocolVersion: 2,
  transport: "lan",
  capabilities: { read: true, send: true, approve: true },
};
const access = {
  protocolVersion: 2,
  status: "approved",
  csrfToken: "csrf",
  bearerToken: "secret",
  bootId: "boot",
  experimentalEnabled: true,
};
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([false, true])(
  "dispatches the complete long Chinese text only with host capability (%s)",
  async (advertised) => {
    const hostAccess = advertised
      ? { ...access, messageTextLimitBytes: SESSION_MESSAGE_LIMITS.bytes }
      : access;
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(hostAccess))
      .mockResolvedValueOnce(json({ accepted: true }));
    const client = new WebClient(transport);
    await client.access();
    const text = "长篇报告".repeat(50_000);
    if (advertised) {
      await expect(client.request("send", { text })).resolves.toEqual({ accepted: true });
      const [, request] = transport.mock.calls[1]!;
      expect(JSON.parse(request!.body as string)).toEqual({ text });
    } else {
      await expect(client.request("send", { text })).rejects.toMatchObject({
        code: "invalid_text",
        controlOutcome: "not-dispatched",
      });
      expect(transport).toHaveBeenCalledTimes(1);
    }
  },
);

it("keeps delegation flags on whole-row catalog updates and clears them with the role", () => {
  const workspaceId = "workspace";
  const base = {
    workspace_id: workspaceId,
    agent: "codex",
    availability: "readable",
    archived: false,
    sidechain: false,
  };
  const lead = { ...base, id: "lead" };
  const worker = { ...base, id: "worker" };
  const project = (rows: readonly (typeof lead & { orchestration?: unknown })[]) =>
    conversationCatalogPatch({
      catalogPatch: {
        updates: rows.map((row) => ({ sessionId: row.id, workspaceId, auxiliary: false, row })),
      },
    })!;
  const roles = [
    {
      role: "lead",
      workers: 1,
      paused: false,
      reportsUnavailable: true,
      requiresUser: true,
    },
    { role: "worker", leadId: "lead", name: "worker-1", requiresUser: true },
  ];
  const patch = project([
    { ...lead, orchestration: roles[0] },
    { ...worker, orchestration: roles[1] },
  ]);
  const assigned = applyConversationCatalogPatch<ConversationSessionSummary>(
    [],
    patch,
    (row) => row,
  );
  expect(assigned.map(({ orchestration }) => orchestration)).toEqual(roles);

  const cleared = applyConversationCatalogPatch(assigned, project([worker]), (row) => row);
  expect(cleared.map(({ orchestration }) => orchestration)).toEqual([roles[0], undefined]);
});

describe("catalog activity ordering", () => {
  const row: ConversationSessionSummary = {
    id: "session",
    workspace_id: "workspace",
    agent: "codex",
    availability: "readable",
    archived: false,
    sidechain: false,
    activityVersion: 2,
    title: "Newer read",
    continuation: { status: "outcome-unknown", reason: "control-outcome-unconfirmed" },
  };
  const scope = { sessionId: row.id, workspaceId: row.workspace_id, auxiliary: false };
  const externalTurn = { status: "running" as const, startedAt: null, turnId: "native-turn" };
  const running = { continuation: { status: "running" }, externalTurn };
  const decodePatch = (fields: Record<string, unknown>) =>
    conversationCatalogPatch({ catalogPatch: { updates: [{ ...scope, ...fields }] } });

  it("ignores older activity replayed over a newer read and still applies metadata", () => {
    const patch = decodePatch({ ...running, activityVersion: 1, title: "Renamed" })!;
    expect(applyConversationCatalogPatch([row], patch)).toMatchObject([
      {
        activityVersion: 2,
        continuation: row.continuation,
        externalTurn: undefined,
        title: "Renamed",
      },
    ]);
    const latest = decodePatch({ ...running, activityVersion: 3 })!;
    expect(applyConversationCatalogPatch([row], latest)).toMatchObject([
      { activityVersion: 3, ...running, title: row.title },
    ]);
  });

  const early = "2026-12-14T00:00:00Z";
  const late = "2026-12-13T20:00:00-05:00";
  const raised = decodePatch({ ...running, activityVersion: 29, updatedAt: late })!;
  const delayedRow = { ...row, activityVersion: 28, updated_at: early, title: "Renamed" };

  it("keeps a session raised by a patch when a slow snapshot or replacement arrives", () => {
    const other = { ...row, id: "other", updated_at: "2026-12-14T00:30:00Z" };
    const before = [other, { ...row, updated_at: early }];
    const first = (rows: ConversationSessionSummary[]) => sortSessions(rows)[0]!.id;
    expect(first(before)).toBe(other.id);
    const current = applyConversationCatalogPatch(before, raised);
    expect(first(current)).toBe(row.id);
    for (const rows of [
      mergeCatalogSessions(current, [other, delayedRow]),
      applyConversationCatalogPatch(current, decodePatch({ row: delayedRow })!, (next) => next),
      applyConversationCatalogPatch(
        current,
        decodePatch({
          activityVersion: 28,
          continuation: null,
          externalTurn: null,
          updatedAt: early,
          title: "Renamed",
        })!,
      ),
    ]) {
      expect(first(rows)).toBe(row.id);
      expect(rows[1]).toMatchObject({
        ...running,
        updated_at: late,
        title: "Renamed",
        activityVersion: 29,
      });
    }
  });

  it("keeps time independent of status versions, including timestamp-only updates", () => {
    const current = applyConversationCatalogPatch([row], raised);
    for (const updatedAt of [early, null, "not a timestamp"]) {
      expect(applyConversationCatalogPatch(current, decodePatch({ updatedAt })!)).toBe(current);
    }
    const newerState = {
      activityVersion: 30,
      continuation: { status: "idle" },
      externalTurn: null,
    };
    expect(mergeCatalogSessions(current, [{ ...delayedRow, ...newerState }])).toMatchObject([
      { ...newerState, updated_at: late, title: "Renamed" },
    ]);
    const later = "2026-12-14T02:00:00Z";
    expect(
      applyConversationCatalogPatch(current, decodePatch({ updatedAt: later })!),
    ).toMatchObject([{ updated_at: later }]);
  });

  it("retains the newest activity time while folding patches during a catalog read", () => {
    for (const older of [decodePatch({ row: delayedRow })!, decodePatch({ updatedAt: early })!]) {
      const pending = new Map();
      rememberConversationCatalogPatch(pending, raised);
      rememberConversationCatalogPatch(pending, older);
      const replay = { updates: [...pending.values()] };
      expect(applyConversationCatalogPatch([row], replay, (next) => next)).toMatchObject([
        { ...running, activityVersion: 29, updated_at: late },
      ]);
    }
  });

  it("replays removal and recreation like separate updates, including the workspace gate", () => {
    const before = [{ ...row, ...running, activityVersion: 45, updated_at: late }];
    const replacement = decodePatch({ row: { ...delayedRow, title: "Replacement" } })!;
    const changes = [
      raised,
      decodePatch({ removed: true })!,
      decodePatch({ updatedAt: late })!,
      decodePatch({ row: delayedRow })!,
      replacement,
      decodePatch({ auxiliary: true, updatedAt: late, title: "Old auxiliary" })!,
      decodePatch({ title: "After recreation" })!,
    ];
    const pending = new Map();
    for (const change of changes) rememberConversationCatalogPatch(pending, change);
    const replay = { updates: [...pending.values()] };
    for (const allowed of [true, false]) {
      const apply = (rows: ConversationSessionSummary[], change: typeof raised) =>
        applyConversationCatalogPatch(rows, change, (next, previous) => {
          // Only the second live upsert can see a previous row, never the folded replay.
          if (change === replacement && allowed) expect(previous).toEqual(delayedRow);
          else expect(previous).toBeUndefined();
          return allowed ? next : undefined;
        });
      const sequential = changes.reduce<ConversationSessionSummary[]>(apply, before);
      expect(sequential).toEqual(allowed ? [{ ...delayedRow, title: "After recreation" }] : []);
      expect(apply(before, replay)).toEqual(sequential);
    }
  });

  it("limits field patches to their row class and allows an authoritative class change", () => {
    for (const auxiliary of [true, false]) {
      const current = [
        { ...delayedRow, origin: auxiliary ? ("auxiliary" as const) : ("interactive" as const) },
      ];
      const wrongFields = decodePatch({ auxiliary: !auxiliary, updatedAt: late, title: "Wrong" })!;
      expect(applyConversationCatalogPatch(current, wrongFields)).toBe(current);
      const replacement = {
        ...row,
        origin: auxiliary ? ("interactive" as const) : ("auxiliary" as const),
      };
      const change = decodePatch({ auxiliary: !auxiliary, row: replacement })!;
      expect(applyConversationCatalogPatch(current, change, (next) => next)).toEqual([replacement]);
    }
  });

  it("does not promote a whole-row timestamp to an unscoped field on replay", () => {
    const pending = new Map();
    rememberConversationCatalogPatch(pending, decodePatch({ row: { ...row, updated_at: late } })!);
    rememberConversationCatalogPatch(pending, decodePatch({ row: delayedRow })!);
    const replay = { updates: [...pending.values()] };
    const sessions = [row];
    expect(applyConversationCatalogPatch(sessions, replay, () => undefined)).toBe(sessions);
    expect(applyConversationCatalogPatch(sessions, replay, (next) => next)).toMatchObject([
      { updated_at: late, title: "Renamed" },
    ]);
  });

  it("does not carry an activity time into a different catalog identity or a fresh scope", () => {
    const current = applyConversationCatalogPatch([row], raised);
    for (const next of [
      { ...delayedRow, workspace_id: "another-workspace" },
      { ...delayedRow, agent: "devin" as const },
      { ...delayedRow, origin: "auxiliary" as const },
      { ...delayedRow, id: "another-session" },
    ]) {
      expect(mergeCatalogSessions(current, [next])).toEqual([next]);
    }
    expect(mergeCatalogSessions([], [delayedRow])).toEqual([delayedRow]);
  });

  it("applies later whole-row metadata while retaining the newer activity", () => {
    const older = { ...row, ...running, activityVersion: 1, title: "Renamed", archived: true };
    const structural = decodePatch({ row: older })!;
    const direct = applyConversationCatalogPatch([row], structural, (replacement) => replacement);
    expect(direct).toMatchObject([
      { ...row, title: "Renamed", archived: true, externalTurn: undefined },
    ]);
    expect(mergeCatalogSessions([row], [older])).toMatchObject([
      { ...row, title: "Renamed", archived: true, externalTurn: undefined },
    ]);
    const moved = { ...older, workspace_id: "another-workspace" };
    expect(mergeCatalogSessions([row], [moved])).toEqual([moved]);
  });

  it("coalesces structural and activity updates by sampled version", () => {
    const older = { ...row, ...running, activityVersion: 1, title: "Renamed" };
    const structural = decodePatch({ row: older })!;
    const newer = decodePatch({
      activityVersion: 3,
      continuation: { status: "idle" },
      externalTurn: null,
    })!;
    for (const first of [structural, newer]) {
      const pending = new Map();
      rememberConversationCatalogPatch(pending, first);
      rememberConversationCatalogPatch(pending, first === structural ? newer : structural);
      const delayed = decodePatch({ ...running, activityVersion: 1, archived: true })!;
      rememberConversationCatalogPatch(pending, delayed);
      const replay = { updates: [...pending.values()] };
      expect(
        applyConversationCatalogPatch([row], replay, (replacement) => replacement),
      ).toMatchObject([
        {
          activityVersion: 3,
          continuation: { status: "idle" },
          externalTurn: null,
          archived: true,
          title: "Renamed",
        },
      ]);
    }
  });

  it("preserves arrival order without a stamp and validates versioned observations", () => {
    const { activityVersion: _activityVersion, ...unstamped } = row;
    expect(applyConversationCatalogPatch([unstamped], decodePatch(running)!)).toMatchObject([
      running,
    ]);
    expect(decodePatch({ ...running, activityVersion: -1 })).toBeUndefined();
    expect(decodePatch({ continuation: running.continuation, activityVersion: 3 })).toBeUndefined();
  });
});

describe("WebClient transport boundaries", () => {
  it("honors Retry-After on a startup access read and returns the current pairing", async () => {
    vi.useFakeTimers();
    const ready = { ...access, bootId: "new-boot", device: { id: "paired-device", name: "Web" } };
    const transport = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { error: REMOTE_ERROR_CODES.runtimeUnavailable },
          { status: 503, headers: { "Retry-After": "1" } },
        ),
      )
      .mockResolvedValueOnce(json(ready));
    const pending = new WebClient(transport).access();

    await vi.advanceTimersByTimeAsync(999);
    expect(transport).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({
      status: "approved",
      bootId: ready.bootId,
      device: ready.device,
    });
    expect(transport).toHaveBeenCalledTimes(2);
    for (const [url, options] of transport.mock.calls) {
      expect(url).toBe("/api/web/v1/access");
      expect(options).toMatchObject({ method: "GET", credentials: "same-origin" });
    }
  });

  it("uses bounded startup backoff without a Retry-After header", async () => {
    vi.useFakeTimers();
    const code = REMOTE_ERROR_CODES.runtimeUnavailable;
    const transport = vi.fn().mockImplementation(() => json({ error: code }, 503));
    const failed = expect(new WebClient(transport).access()).rejects.toMatchObject({
      status: 503,
      code,
    });

    for (const [attempt, delay] of [250, 500, 1000, 2000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(transport).toHaveBeenCalledTimes(attempt + 1);
      await vi.advanceTimersByTimeAsync(1);
    }
    await failed;
    expect(transport).toHaveBeenCalledTimes(5);
  });

  it("returns a runtime failure immediately during an established pairing's access check", async () => {
    vi.useFakeTimers();
    const code = REMOTE_ERROR_CODES.runtimeUnavailable;
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockImplementation(() => json({ error: code }, 503));
    const client = new WebClient(transport);
    await client.access();

    const failed = expect(client.access()).rejects.toMatchObject({ status: 503, code });
    await vi.runAllTimersAsync();
    await failed;
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("stops startup retries when Retry-After exceeds the wait budget", async () => {
    vi.useFakeTimers();
    const code = REMOTE_ERROR_CODES.runtimeUnavailable;
    const transport = vi
      .fn()
      .mockImplementation(() =>
        Response.json({ error: code }, { status: 503, headers: { "Retry-After": "7" } }),
      );
    const failed = expect(new WebClient(transport).access()).rejects.toMatchObject({
      status: 503,
      code,
      retryAfterMs: 7000,
    });

    await vi.advanceTimersByTimeAsync(7000);
    await failed;
    expect(transport).toHaveBeenCalledOnce();
  });

  it("cancels access backoff before another request is sent", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json({ error: REMOTE_ERROR_CODES.runtimeUnavailable }, 503));
    const failed = expect(new WebClient(transport).access(abort.signal)).rejects.toMatchObject({
      name: "AbortError",
    });

    await vi.advanceTimersByTimeAsync(100);
    abort.abort();
    await failed;
    await vi.advanceTimersByTimeAsync(1000);
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each([
    [401, REMOTE_ERROR_CODES.accessEnded],
    [403, REMOTE_ERROR_CODES.accessEnded],
    [500, REMOTE_ERROR_CODES.runtimeUnavailable],
    [500, REMOTE_ERROR_CODES.requestFailed],
    [503, REMOTE_ERROR_CODES.requestFailed],
  ])("does not retry access when the host returns %s %s", async (status, code) => {
    const transport = vi.fn().mockImplementation(() => json({ error: code }, status));
    await expect(new WebClient(transport).access()).rejects.toMatchObject({ status, code });
    expect(transport).toHaveBeenCalledOnce();
  });

  it("returns ended access when pairing is revoked during the startup wait", async () => {
    vi.useFakeTimers();
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json({ error: REMOTE_ERROR_CODES.runtimeUnavailable }, 503))
      .mockResolvedValueOnce(json({ ...access, status: "ended" }));
    const pending = new WebClient(transport).access();

    await vi.advanceTimersByTimeAsync(250);
    await expect(pending).resolves.toMatchObject({ status: "ended" });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("does not retry a startup failure on other reads or writes", async () => {
    const code = REMOTE_ERROR_CODES.runtimeUnavailable;
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockImplementation(() => json({ error: code }, 503));
    const client = new WebClient(transport);
    await client.access();

    await expect(client.catalog()).rejects.toMatchObject({ status: 503, code });
    await expect(client.request("logout", {})).rejects.toMatchObject({ status: 503, code });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("backs off a saturated catalog read and keeps the retry bounded", async () => {
    vi.useFakeTimers();
    const transport = vi
      .fn()
      .mockImplementationOnce(() => json({ error: "queue-full" }, 409))
      .mockImplementationOnce(() => json({ error: "queue-full" }, 409))
      .mockImplementationOnce(() => json({ sessions: [], indexEnabled: true }));
    const client = new WebClient(transport);
    const pending = retryBusyRead(() => client.catalog());

    await vi.advanceTimersByTimeAsync(149);
    expect(transport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(299);
    expect(transport).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ sessions: [], indexEnabled: true });
    expect(transport).toHaveBeenCalledTimes(3);

    transport.mockImplementation(() => json({ error: "queue-full" }, 409));
    const exhausted = expect(retryBusyRead(() => client.catalog())).rejects.toMatchObject({
      code: "queue-full",
    });
    await vi.advanceTimersByTimeAsync(450);
    await exhausted;
    expect(transport).toHaveBeenCalledTimes(6);
  });

  it("recognizes the exact desktop admission error and preserves authorization failures", () => {
    expect(isBusyRead(new Error("queue-full"))).toBe(true);
    expect(isBusyRead(new Error("Error: queue-full"))).toBe(true);
    expect(isBusyRead(new Error("scan failed: queue-full"))).toBe(false);
    expect(isBusyRead(new ApiError(401, "queue-full"))).toBe(false);
    expect(isBusyRead(new ApiError(403, "queue-full"))).toBe(false);
  });

  it.each([
    [
      { error: "request_failed", reason: "TRANSCRIPT_UNREADABLE" },
      500,
      "request_failed",
      "TRANSCRIPT_UNREADABLE",
    ],
    [{ error: "stale_cursor" }, 409, "stale_cursor", undefined],
    [
      { error: "outcome_unknown", reason: "runtime_read_timeout" },
      504,
      "outcome_unknown",
      "runtime_read_timeout",
    ],
    [{ error: "request_failed", reason: "runtime_read_timeout" }, 500, "request_failed", undefined],
    [
      { error: "outcome_unknown", reason: "runtime_read_timeout" },
      403,
      "outcome_unknown",
      undefined,
    ],
    [
      { error: "outcome_unknown", reason: "TRANSCRIPT_UNREADABLE" },
      504,
      "outcome_unknown",
      undefined,
    ],
    [
      { error: "/private/path/log.jsonl", reason: "/private/path/log.jsonl" },
      409,
      "request_failed",
      undefined,
    ],
    [
      { error: "request_failed", reason: "associated-terminal-has-token" },
      409,
      "request_failed",
      undefined,
    ],
    [{ error: "unregistered", reason: "TRANSCRIPT_UNREADABLE" }, 409, "request_failed", undefined],
    [{ error: "request_failed", reason: "worker-unavailable" }, 409, "request_failed", undefined],
  ])(
    "preserves fixed history reasons and discards unregistered text (%j)",
    async (body, status, code, reason) => {
      const client = new WebClient(vi.fn().mockResolvedValue(json(body, status)));
      await expect(client.events("session")).rejects.toMatchObject({
        status,
        code,
        reason,
        message: code,
      });
    },
  );

  it("preserves the specific Project Agent designation refusal through WebClient", async () => {
    const error = REMOTE_ERROR_CODES.leadRequiresManagedClaude;
    const reason = REMOTE_ERROR_CODES.leadClaudeTerminalDisconnected;
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(json({ error, reason }, 409));
    const client = new WebClient(transport);
    await client.access();

    await expect(
      client.manageProjectAgent({ sessionId: "lead", operation: "designate" }),
    ).rejects.toMatchObject({ status: 409, code: error, reason });
  });

  it("uses the paired Project Agent endpoint to list and assign Workers", async () => {
    const options = {
      capable: true,
      remaining: 2,
      eligibility: {
        executionSide: "agentkib",
        availability: { available: true },
        toolsReady: null,
      },
      candidates: [{ sessionId: "worker", reason: null }],
    };
    const assigned = {
      lead: { sessionId: "lead with space", workers: [{ sessionId: "worker" }] },
      capable: true,
      controlOutcome: "accepted",
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json({ ...access, projectAgentAssignmentVersion: 1 }))
      .mockResolvedValueOnce(json(options))
      .mockResolvedValueOnce(json(assigned));
    const client = new WebClient(transport);
    await expect(client.access()).resolves.toMatchObject({ projectAgentAssignmentVersion: 1 });
    await expect(client.projectAgentAssignmentOptions("lead with space")).resolves.toEqual(options);
    const body = {
      sessionId: "lead with space",
      operation: "lead-assign-workers" as const,
      workers: ["worker"],
    };
    await expect(client.assignProjectAgentWorkers(body)).resolves.toEqual(assigned);

    const [readPath, read] = transport.mock.calls[1]!;
    expect(readPath.split("?")[0]).toContain("/managed/project-agent");
    expect(new URLSearchParams(readPath.split("?")[1]).get("sessionId")).toBe(body.sessionId);
    expect(new URLSearchParams(readPath.split("?")[1]).get("operation")).toBe(
      "lead-assignment-options",
    );
    expect(read.body).toBeUndefined();
    const [writePath, write] = transport.mock.calls[2]!;
    expect(writePath.split("?")[0]).toContain("/managed/project-agent");
    expect(new URLSearchParams(writePath.split("?")[1]).get("operation")).toBe(body.operation);
    expect(write.headers["X-AgentKib-Protocol"]).toBe("2");
    expect(JSON.parse(write.body)).toEqual(body);
  });

  it("reads Project Agent team template settings via WebClient.readTeam as a read-only GET query", async () => {
    const teamSettings = {
      team: { revision: 1, teamRevision: 1, templateId: null, tier: null, positions: [] },
      templates: [],
      suggestions: [],
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(json(teamSettings));
    const client = new WebClient(transport);
    await client.access();
    await expect(client.readTeam("lead with space")).resolves.toEqual(teamSettings);

    const [path, init] = transport.mock.calls[1]!;
    expect(path.split("?")[0]).toContain("/managed/project-agent");
    const params = new URLSearchParams(path.split("?")[1]);
    expect(params.get("sessionId")).toBe("lead with space");
    expect(params.get("operation")).toBe("lead-team-template");
    expect(init.body).toBeUndefined();
  });

  it.each([
    [403, REMOTE_ERROR_CODES.permissionDenied, "not-dispatched"],
    [409, REMOTE_ERROR_CODES.accessChanged, "unknown"],
    [502, REMOTE_ERROR_CODES.requestFailed, undefined],
  ] as const)(
    "preserves or infers the assignment outcome for status %i",
    async (status, error, outcome) => {
      const client = new WebClient(
        vi
          .fn()
          .mockResolvedValueOnce(json(access))
          .mockResolvedValueOnce(json({ error, controlOutcome: outcome }, status)),
      );
      await client.access();
      await expect(
        client.assignProjectAgentWorkers({
          operation: "lead-assign-workers",
          sessionId: "lead",
          workers: ["worker"],
        }),
      ).rejects.toMatchObject({ status, code: error, controlOutcome: outcome ?? "unknown" });
    },
  );

  it.each([
    () => Promise.reject(new TypeError("failed network")),
    () => Promise.resolve(json({ lead: null })),
  ])("does not retry an assignment without a confirmed result", async (attempt) => {
    const transport = vi.fn().mockResolvedValueOnce(json(access)).mockImplementationOnce(attempt);
    const client = new WebClient(transport);
    await client.access();
    await expect(
      client.assignProjectAgentWorkers({
        operation: "lead-assign-workers",
        sessionId: "lead",
        workers: ["worker"],
      }),
    ).rejects.toMatchObject({ code: REMOTE_ERROR_CODES.outcomeUnknown, controlOutcome: "unknown" });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("decodes a registered Worker assignment refusal with the shared decoder", () => {
    const error = REMOTE_ERROR_CODES.workerUnavailable;
    const reason = REMOTE_ERROR_CODES.workerTerminalDisconnected;
    expect(decodeApiError(409, { error, reason })).toMatchObject({
      status: 409,
      code: error,
      reason,
    });
  });

  it.each([
    [400, REMOTE_ERROR_CODES.invalidInput, undefined],
    [409, REMOTE_ERROR_CODES.workerUnavailable, REMOTE_ERROR_CODES.workerTerminalDisconnected],
  ])("preserves the Worker role edit refusal with status %i", async (status, error, reason) => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(json({ error, reason }, status));
    const client = new WebClient(transport);
    await client.access();
    const edit = {
      sessionId: "lead",
      worker: "worker",
      operation: "worker-role" as const,
      role: { label: "Example", description: "Worker role editing" },
    };
    const refused = client.manageProjectAgent(edit);
    await expect(refused).rejects.toBeInstanceOf(ApiError);
    await expect(refused).rejects.toMatchObject({ status, code: error, reason });
    expect(JSON.parse(transport.mock.calls[1][1].body)).toEqual(edit);
  });

  it("keeps legacy status and code while exposing a registered read-timeout reason", async () => {
    const transport = vi
      .fn()
      .mockResolvedValue(json({ error: "outcome_unknown", reason: "runtime_read_timeout" }, 504));
    const client = new WebClient(transport);
    await expect(client.request("live?sessionId=session")).rejects.toMatchObject({
      status: 504,
      code: "outcome_unknown",
      reason: "runtime_read_timeout",
      controlOutcome: undefined,
    });
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each([
    [new Response("<h1>Private proxy response</h1>", { status: 502 }), undefined],
    [
      json({ error: "Private response", reason: "Private reason", controlOutcome: "unknown" }, 502),
      "unknown",
    ],
  ])("uses a fixed fallback for an unrecognized error response", async (response, outcome) => {
    const client = new WebClient(vi.fn().mockResolvedValue(response));
    await expect(client.request("live?sessionId=session")).rejects.toMatchObject({
      status: 502,
      code: "request_failed",
      reason: undefined,
      controlOutcome: outcome,
    });
  });

  it("uses the legacy acknowledgement body and an optional explicit mark on the same route", async () => {
    const readState = { status: "read", version: "next" };
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json({ ...access, readStateVersion: 1, readStateMarkVersion: 1 }))
      .mockResolvedValueOnce(json({ readState }))
      .mockResolvedValueOnce(json({ readState: { ...readState, status: "unread" } }));
    const client = new WebClient(transport);
    expect(await client.access()).toMatchObject({ readStateMarkVersion: 1 });
    expect(await client.acknowledgeReadState("s", "first", "result")).toEqual({
      readState,
      acknowledged: true,
    });
    expect(await client.markReadState("s", "next", null, "unread")).toEqual({
      readState: { ...readState, status: "unread" },
      acknowledged: true,
    });
    for (const [index, body] of [
      { sessionId: "s", expectedVersion: "first", seenResultId: "result" },
      { sessionId: "s", expectedVersion: "next", seenResultId: null, mark: "unread" },
    ].entries()) {
      expect(transport.mock.calls[index + 1]).toEqual([
        "/api/web/v1/read-state",
        expect.objectContaining({ method: "POST", body: JSON.stringify(body) }),
      ]);
    }
  });

  it.each([
    [409, "read_state_conflict", true],
    [409, "access_changed", undefined],
    [503, "read_state_unavailable", undefined],
  ])(
    "distinguishes explicit read-state conflicts from uncertain writes (%s %s)",
    async (status, error, conflict) => {
      const readState = { status: "unread", version: "next" };
      const transport = vi
        .fn()
        .mockResolvedValueOnce(json(access))
        .mockResolvedValueOnce(json({ error }, status))
        .mockResolvedValueOnce(json({ readState }));
      const client = new WebClient(transport);
      await client.access();
      expect(await client.acknowledgeReadState("s", "first", "result")).toEqual({
        readState,
        acknowledged: false,
        ...(conflict ? { conflict } : {}),
      });
      expect(
        transport.mock.calls.slice(1).map(([path, options]) => [path, options.method]),
      ).toEqual([
        ["/api/web/v1/read-state", "POST"],
        ["/api/web/v1/read-state?sessionId=s", "GET"],
      ]);
    },
  );

  it.each([
    [429, REMOTE_ERROR_CODES.rateLimited],
    [409, REMOTE_ERROR_CODES.operationBusy],
  ])("keeps a definite read-state refusal classified (%s %s)", async (status, code) => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(json({ error: code }, status));
    const client = new WebClient(transport);
    await client.access();

    const refused = client.acknowledgeReadState("s", "first", "result");
    await expect(refused).rejects.toMatchObject({ status, code });
    await refused.catch((error: unknown) =>
      expect(isRetryableReadStateUpdateError(error)).toBe(true),
    );
    expect(transport.mock.calls.slice(1).map(([, options]) => options.method)).toEqual(["POST"]);
  });

  it.each([
    [504, REMOTE_ERROR_CODES.outcomeUnknown, false],
    [503, REMOTE_ERROR_CODES.readStateUnavailable, false],
    [409, REMOTE_ERROR_CODES.readStateConflict, true],
  ])(
    "retains the original write outcome when reading back is limited (%s %s)",
    async (status, code, conflict) => {
      const transport = vi
        .fn()
        .mockResolvedValueOnce(json(access))
        .mockResolvedValueOnce(json({ error: code }, status))
        .mockResolvedValueOnce(json({ error: REMOTE_ERROR_CODES.rateLimited }, 429));
      const client = new WebClient(transport);
      await client.access();

      const receipt = client.acknowledgeReadState("s", "first", "result");
      await expect(receipt).rejects.toMatchObject({
        name: "ReadStateReconciliationError",
        conflict,
        cause: { status: 429, code: REMOTE_ERROR_CODES.rateLimited },
      });
      await receipt.catch((error: Error) => {
        expect(isRetryableReadStateUpdateError(error)).toBe(false);
        expect(isTemporaryReadStateError(error.cause)).toBe(true);
      });
      expect(transport.mock.calls.slice(1).map(([, options]) => options.method)).toEqual([
        "POST",
        "GET",
      ]);
    },
  );

  it("starts a fresh receipt read only after the same session's pending read settles", async () => {
    let finishProbe!: (response: Response) => void;
    const pendingProbe = new Promise<Response>((resolve) => {
      finishProbe = resolve;
    });
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockReturnValueOnce(pendingProbe)
      .mockResolvedValueOnce(json({ error: REMOTE_ERROR_CODES.outcomeUnknown }, 504))
      .mockResolvedValueOnce(json({ readState: { status: "read", version: "new" } }));
    const client = new WebClient(transport);
    await client.access();

    const read = client.readState;
    const probe = read("s");
    const reconciling = new Promise<void>((resolve) => {
      vi.spyOn(client, "readState").mockImplementation((...args) => {
        const response = read(...args);
        resolve();
        return response;
      });
    });
    const receipt = client.acknowledgeReadState("s", "old", "result");
    await reconciling;
    expect(transport.mock.calls.slice(1).map(([, options]) => options.method)).toEqual([
      "GET",
      "POST",
    ]);
    finishProbe(json({ readState: { status: "unread", version: "old" } }));
    expect(await probe).toMatchObject({ readState: { status: "unread" } });
    expect(await receipt).toMatchObject({
      acknowledged: false,
      readState: { status: "read", version: "new" },
    });
    expect(transport.mock.calls.at(-1)?.[1].method).toBe("GET");
  });

  it("decodes registered read-state details through the shared transport error", async () => {
    const error = REMOTE_ERROR_CODES.readStateConflict;
    const reason = REMOTE_ERROR_CODES.readStateConflictDetail;
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json({ ...access, readStateVersion: 1, readStateMarkVersion: 1 }))
      .mockResolvedValueOnce(json({ error, reason }, 409));
    const client = new WebClient(transport);
    await client.access();

    const refused = client.request("read-state", {
      sessionId: "s",
      expectedVersion: "first",
      seenResultId: "result",
      mark: "read",
    });
    await expect(refused).rejects.toBeInstanceOf(ApiError);
    await expect(refused).rejects.toMatchObject({ status: 409, code: error, reason });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("opts into a task summary without changing catalog reads on old hosts", async () => {
    const legacyCatalog = { indexEnabled: true, sessions: [] };
    const snapshot = { version: "scoped-version", groups: {}, coverage: { complete: true } };
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(legacyCatalog))
      .mockResolvedValueOnce(json(legacyCatalog))
      .mockResolvedValueOnce(json({ taskSummary: snapshot }));
    const client = new WebClient(transport);
    const signal = new AbortController().signal;
    await expect(client.catalog(signal)).resolves.toEqual(legacyCatalog);
    await expect(client.taskSummary(signal)).resolves.toBeUndefined();
    await expect(client.taskSummary(signal)).resolves.toEqual(snapshot);
    expect(transport.mock.calls.map(([path]) => path)).toEqual([
      "/api/web/v1/catalog",
      "/api/web/v1/catalog?taskSummary=1",
      "/api/web/v1/catalog?taskSummary=1",
    ]);
    expect(transport.mock.calls[2][1]).toMatchObject({ method: "GET", signal });
  });
  it("reads only the selected session image using its opaque ID and cancellation", async () => {
    const image = { mimeType: "image/png", base64: "aW1hZ2U=" };
    const transport = vi.fn().mockResolvedValue(json(image));
    const client = new WebClient(transport);
    const abort = new AbortController();
    await expect(
      client.sessionImage("session &other=foreign", "opaque/image?other=1", abort.signal),
    ).resolves.toEqual(image);
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      "/api/web/v1/session-images?sessionId=session+%26other%3Dforeign&imageId=opaque%2Fimage%3Fother%3D1",
      expect.objectContaining({
        method: "GET",
        credentials: "same-origin",
        signal: abort.signal,
        cache: "no-store",
      }),
    );
    expect(transport.mock.calls[0][1].body).toBeUndefined();
  });

  it("requests the native model picker only on the existing Claude session", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockResolvedValue(json({ accepted: true }));
    const client = new WebClient(transport);
    const body = {
      requestId: "request",
      sessionId: "terminal-session",
      bootId: "boot",
      expectedRevision: 2,
    };
    for (const agent of ["codex", "devin", "deepseek-harness"] as const)
      await expect(client.sessionAction("open-model-picker", body, agent)).rejects.toMatchObject({
        code: "operation_unavailable",
      });
    expect(transport).not.toHaveBeenCalled();
    await client.access();
    await client.sessionAction("open-model-picker", body, "claude-code");
    expect(transport).toHaveBeenLastCalledWith(
      "/api/web/v1/managed/action",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ ...body, operation: "open-model-picker", agent: "claude-code" }),
      }),
    );
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("uses the narrow Codex queue delete route on LAN", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(info))
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(json({ accepted: true }));
    const origin = "http://192.168.1.10:1422";
    const client = new WebClient(transport, origin);
    await client.access();
    const action = {
      requestId: "request",
      sessionId: "session",
      expectedRevision: 2,
      bootId: "boot",
      queuedSubmissionId: "waiting",
    };
    await expect(client.sessionAction("queue-delete", action, "codex")).resolves.toEqual({
      accepted: true,
    });
    expect(transport).toHaveBeenLastCalledWith(
      `${origin}/api/web/v1/codex/queue-delete`,
      expect.objectContaining({ method: "POST", body: JSON.stringify(action) }),
    );
  });

  it("does not contact an unpaired LAN host for a session image", async () => {
    const transport = vi.fn();
    const client = new WebClient(transport, "http://192.168.1.10:1422");
    await expect(client.sessionImage("session", "image")).rejects.toMatchObject({
      code: "access_ended",
    });
    expect(transport).not.toHaveBeenCalled();
  });
  it("reads a host resume command with the selected identity and cancellation without dispatching", async () => {
    const command = {
      available: true,
      command: "CODEX_HOME='/host/codex' codex resume '00000000-0000-4000-8000-000000000001'",
      shell: "posix",
      runOn: "host",
    };
    const transport = vi.fn().mockResolvedValue(json(command));
    const client = new WebClient(transport);
    const abort = new AbortController();
    await expect(
      client.codexResumeCommand("session &other=foreign", abort.signal),
    ).resolves.toEqual(command);
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      "/api/web/v1/managed/resume-command?sessionId=session+%26other%3Dforeign",
      expect.objectContaining({ method: "GET", signal: abort.signal, cache: "no-store" }),
    );
    expect(transport.mock.calls[0][1].body).toBeUndefined();
  });

  it("reads a managed resume command from /managed/resume-command with cancellation", async () => {
    const command = {
      available: true,
      command:
        "cd -- '/fixture/project' && DEVIN_SESSIONS_DIR='/fixture/sessions' '/fixture/bin/devin' --resume 'brisk-otter'",
      shell: "posix",
      runOn: "host",
    };
    const transport = vi.fn().mockResolvedValue(json(command));
    const client = new WebClient(transport);
    const abort = new AbortController();
    await expect(
      client.managedResumeCommand("devin-session &other=foreign", abort.signal),
    ).resolves.toEqual(command);
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      "/api/web/v1/managed/resume-command?sessionId=devin-session+%26other%3Dforeign",
      expect.objectContaining({ method: "GET", signal: abort.signal, cache: "no-store" }),
    );
    expect(transport.mock.calls[0][1].body).toBeUndefined();
  });

  it("rejects command reads from an unpaired LAN device before contacting its host", async () => {
    const transport = vi.fn();
    const client = new WebClient(transport, "http://192.168.1.10:1422");
    await expect(client.codexResumeCommand("session")).rejects.toMatchObject({
      code: "access_ended",
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it("posts history search text without placing it in a URL", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockResolvedValue(json({ hits: [] }));
    const client = new WebClient(transport);
    await client.access();
    await client.historySearch({ query: "private query", kinds: ["tool-output"] });
    expect(transport).toHaveBeenLastCalledWith(
      "/api/web/v1/history/search",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ query: "private query", kinds: ["tool-output"] }),
      }),
    );
    expect(transport.mock.calls.every(([url]) => !String(url).includes("private"))).toBe(true);
  });

  it("explicit connection types preserve transport boundaries and legacy construction", async () => {
    const sameOrigin = vi.fn().mockResolvedValue(json(access));
    const local = new WebClient(sameOrigin, { type: "same-origin" });
    await local.access();
    expect(local.origin).toBe("");
    expect(sameOrigin).toHaveBeenCalledWith(
      "/api/web/v1/access",
      expect.objectContaining({ credentials: "same-origin" }),
    );
    const lan = vi.fn().mockResolvedValueOnce(json(info)).mockResolvedValueOnce(json(access));
    const remote = new WebClient(lan, { type: "lan-http", origin: "http://192.168.1.10:1422" });
    await remote.access();
    expect(remote.connection.type).toBe("lan-http");
    expect(lan).toHaveBeenCalledWith(
      "http://192.168.1.10:1422/api/web/v1/access",
      expect.objectContaining({ credentials: "omit" }),
    );
    expect(new WebClient(undefined, remote.origin).connection).toEqual(remote.connection);
    expect(new WebClient().connection).toEqual({ type: "same-origin" });
    expect(
      () => new WebClient(undefined, { type: "lan-http", origin: "https://public.example" }),
    ).toThrow("invalid_lan_address");
  });

  it("bounds same-origin reads and mutations to 25 seconds and queries a receipt without replay", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const transport = vi.fn().mockResolvedValue(json({ found: false, requestId: "request" }));
    const client = new WebClient(transport);
    await client.receipt("request");
    expect(timeout).toHaveBeenCalledWith(25000);
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      "/api/web/v1/requests/request",
      expect.objectContaining({ method: "GET", signal: expect.any(AbortSignal) }),
    );
  });

  it("uses same-origin cookies and CSRF and sends a mutation only once", async () => {
    const transport = vi.fn().mockResolvedValue(json({ accepted: true }));
    const client = new WebClient(transport);
    transport.mockResolvedValueOnce(json(access));
    await client.access();
    transport.mockClear();

    await client.request("send", { text: "hello" });

    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledWith(
      "/api/web/v1/send",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": "csrf",
          "X-AgentKib-Protocol": "2",
        },
      }),
    );
  });

  it("keeps hosted bearer credentials out of Access and never sends cookies", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(info))
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(json({ accepted: true }));
    const client = new WebClient(transport, "http://192.168.1.10:1422");

    await expect(client.catalog()).rejects.toMatchObject({ code: "access_ended" });
    expect(transport).not.toHaveBeenCalled();
    await expect(client.access()).resolves.not.toHaveProperty("bearerToken");
    await client.request("send", { text: "hello" });

    expect(transport.mock.calls[2][1]).toMatchObject({
      credentials: "omit",
      redirect: "error",
      headers: {
        Authorization: "Bearer secret",
        "Content-Type": "application/json",
        "X-CSRF-Token": "csrf",
      },
    });
  });

  it("does not access or control an incompatible hosted backend", async () => {
    const transport = vi.fn().mockResolvedValue(json({ ...info, protocolVersion: 99 }));
    const client = new WebClient(transport, "http://10.0.0.1:1422");

    await expect(client.access()).rejects.toMatchObject({ code: "incompatible_protocol" });
    await expect(client.request("send", {})).rejects.toBeInstanceOf(ApiError);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([{ protocolVersion: 1, conversationProtocolVersion: 2 }, { protocolVersion: 2 }])(
    "negotiates current and transitional realtime hosts: %j",
    async (versions) => {
      const transport = vi
        .fn()
        .mockResolvedValueOnce(
          json({ ...info, conversationProtocolVersion: undefined, ...versions }),
        )
        .mockResolvedValueOnce(json(access))
        .mockResolvedValueOnce(json({ accepted: true }));
      const client = new WebClient(transport, "http://192.168.1.10:1422");
      await client.access();
      await client.request("send", { text: "hello" });
      expect(transport.mock.calls[2][1].headers["X-AgentKib-Protocol"]).toBe("2");
    },
  );

  it("pairs with legacy LAN hosts using their allowed headers while keeping writes disabled", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json({ ...info, conversationProtocolVersion: undefined }))
      .mockResolvedValueOnce(json({ ...access, protocolVersion: undefined, status: "unpaired" }))
      .mockResolvedValueOnce(json({ pending: { id: "pairing" } }))
      .mockResolvedValueOnce(json({ ...access, protocolVersion: undefined }))
      .mockResolvedValueOnce(json({ events: [], warnings: [] }))
      .mockResolvedValueOnce(json({ found: false, requestId: "pending" }));
    const client = new WebClient(transport, "http://192.168.1.10:1422");
    await client.access();
    await client.request("pair", { code: "12345678", name: "Phone" });
    expect(transport.mock.calls[2][1].headers).toEqual({
      Authorization: "Bearer secret",
      "Content-Type": "application/json",
      "X-CSRF-Token": "csrf",
    });
    await client.access();
    await expect(client.events("s")).resolves.toMatchObject({ events: [] });
    await expect(client.receipt("pending")).resolves.toMatchObject({ found: false });
    await expect(client.request("send", { text: "draft" })).rejects.toMatchObject({
      code: "incompatible_protocol",
      controlOutcome: "not-dispatched",
    });
    const error = vi.fn();
    client.stream("s", { event: vi.fn(), open: vi.fn(), error });
    await Promise.resolve();
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ code: "incompatible_protocol" }));
    expect(transport).toHaveBeenCalledTimes(6);
  });

  it("keeps legacy history and request receipts readable without falling back to snapshot controls", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json({ ...access, protocolVersion: undefined }))
      .mockResolvedValueOnce(json({ events: [], warnings: [] }))
      .mockResolvedValueOnce(json({ found: false, requestId: "pending" }));
    const client = new WebClient(transport);
    await client.access();
    await expect(client.events("s")).resolves.toMatchObject({ events: [] });
    await expect(client.receipt("pending")).resolves.toMatchObject({ found: false });
    await expect(client.request("send", { text: "draft" })).rejects.toMatchObject({
      code: "incompatible_protocol",
      controlOutcome: "not-dispatched",
    });
    const error = vi.fn();
    client.stream("s", { event: vi.fn(), open: vi.fn(), error });
    await Promise.resolve();
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ code: "incompatible_protocol" }));
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it.each(["not-dispatched", "unknown", undefined, "invalid"])(
    "preserves only recognized mutation outcome %s",
    async (controlOutcome) => {
      const transport = vi
        .fn()
        .mockResolvedValueOnce(json(access))
        .mockResolvedValue(json({ code: "permission_denied", controlOutcome }, 403));
      const client = new WebClient(transport);
      await client.access();

      await expect(client.request("send", {})).rejects.toMatchObject({
        code: "permission_denied",
        controlOutcome: controlOutcome === "invalid" ? undefined : controlOutcome,
      });
    },
  );
});

describe("ordinary API rate limiting", () => {
  it.each([
    ["7", 7000],
    ["Thu, 01 Jan 1970 00:00:15 GMT", 5000],
    ["-2", undefined],
    ["1.5", undefined],
    ["99999999999999999999999", undefined],
  ])(
    "returns the Retry-After header as milliseconds without replaying the write (%s)",
    async (header, expected) => {
      vi.spyOn(Date, "now").mockReturnValue(10000);
      const transport = vi
        .fn()
        .mockResolvedValueOnce(json(access))
        .mockResolvedValueOnce(
          Response.json(
            { error: "rate_limited", controlOutcome: "unknown" },
            {
              status: 429,
              headers: { "Retry-After": header },
            },
          ),
        );
      const client = new WebClient(transport);
      await client.access();
      await expect(client.request("send", {})).rejects.toMatchObject({
        status: 429,
        code: "rate_limited",
        controlOutcome: "unknown",
        retryAfterMs: expected,
      });
      expect(transport).toHaveBeenCalledTimes(2);
    },
  );
});

describe("hosted SSE", () => {
  beforeEach(() => vi.spyOn(Math, "random").mockReturnValue(0));

  it.each([
    ["read timeout", { error: "outcome_unknown", reason: "runtime_read_timeout" }, true],
    ["unclassified timeout", { error: "outcome_unknown" }, false],
    [
      "unknown control outcome",
      { error: "outcome_unknown", reason: "runtime_read_timeout", controlOutcome: "unknown" },
      false,
    ],
  ] as const)(
    "reconnects on a handshake 504 only for a proved read timeout (%s)",
    async (_, body, retry) => {
      vi.useFakeTimers();
      const transport = vi
        .fn()
        .mockResolvedValueOnce(json(access))
        .mockImplementationOnce(() => Promise.resolve(json(body, 504)))
        .mockImplementationOnce(() =>
          Promise.resolve(
            new Response("event: session-ready\ndata: {}\n\n", {
              headers: { "Content-Type": "text/event-stream" },
            }),
          ),
        );
      const client = new WebClient(transport);
      await client.access();
      const handlers = { event: vi.fn(), open: vi.fn(), error: vi.fn() };
      const close = client.stream("s", handlers);
      try {
        await vi.advanceTimersByTimeAsync(1999);
        expect(transport).toHaveBeenCalledTimes(2);
        expect(handlers.error).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ status: 504, code: body.error }),
          ...(retry ? [] : ["stopped"]),
        );
        await vi.advanceTimersByTimeAsync(1);
        expect(transport).toHaveBeenCalledTimes(retry ? 3 : 2);
        expect(handlers.open).toHaveBeenCalledTimes(retry ? 1 : 0);
      } finally {
        close();
      }
    },
  );

  it.each([
    ["still approved", () => json(access)],
    ["explicitly ended", () => json({ ...access, status: "ended" })],
    ["structured revocation", () => json({ error: REMOTE_ERROR_CODES.accessEnded }, 401)],
    ["unproved denial", () => new Response(null, { status: 401 })],
  ] as const)("checks detail access after a proxy 401 (%s)", async (outcome, reply) => {
    vi.useFakeTimers();
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(new Response("proxy", { status: 401 }))
      .mockImplementationOnce(() => Promise.resolve(reply()))
      .mockResolvedValueOnce(
        new Response("event: session-ready\ndata: {}\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        }),
      );
    const client = new WebClient(transport);
    await client.access();
    const handlers = { event: vi.fn(), open: vi.fn(), error: vi.fn() };
    const close = client.stream("s", handlers);
    try {
      await vi.advanceTimersByTimeAsync(1999);
      expect(transport).toHaveBeenCalledTimes(3);
      expect(transport).toHaveBeenLastCalledWith(
        "/api/web/v1/access",
        expect.objectContaining({ method: "GET" }),
      );
      await vi.advanceTimersByTimeAsync(1);
      if (outcome === "still approved") {
        expect(transport).toHaveBeenCalledTimes(4);
        expect(handlers.event).toHaveBeenCalledWith("session-ready", "{}", undefined);
        expect(handlers.event).not.toHaveBeenCalledWith("access-ended", "");
      } else if (outcome === "unproved denial") {
        expect(handlers.event).not.toHaveBeenCalled();
        expect(handlers.error).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ status: 401, code: REMOTE_ERROR_CODES.streamUnavailable }),
          "stopped",
        );
      } else {
        expect(handlers.event).toHaveBeenCalledExactlyOnceWith("access-ended", "");
        expect(handlers.error).not.toHaveBeenCalled();
        expect(transport).toHaveBeenCalledTimes(3);
      }
    } finally {
      close();
    }
  });

  it("retains the last applied cursor when an established stream reports a read timeout", async () => {
    vi.useFakeTimers();
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(
        new Response(
          "id: applied\nevent: session-event\ndata: {}\n\n" +
            "id: rejected\nevent: session-event\ndata: {}\n\n" +
            'event: unavailable\ndata: {"reason":"runtime_read_timeout"}\n\n',
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      )
      .mockResolvedValueOnce(json({ error: REMOTE_ERROR_CODES.accessEnded }, 401));
    const client = new WebClient(transport);
    await client.access();
    const event = vi.fn((_type: string, _body: string, cursor?: string) =>
      cursor === "applied" ? cursor : false,
    );
    const error = vi.fn();
    const close = client.stream("s", { event, open: vi.fn(), error });
    try {
      await vi.advanceTimersByTimeAsync(2000);
      expect(event).toHaveBeenCalledWith("unavailable", '{"reason":"runtime_read_timeout"}');
      expect(error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: "runtime_read_timeout" }),
      );
      expect(transport).toHaveBeenLastCalledWith(
        "/api/web/v1/stream?protocolVersion=2&sessionId=s&afterCursor=applied",
        expect.any(Object),
      );
    } finally {
      close();
    }
  });

  it("bounds detail authorization rechecks within the original reconnect budget", async () => {
    vi.useFakeTimers();
    const transport = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/access") ? json(access) : new Response(null, { status: 401 }),
    );
    const client = new WebClient(transport);
    await client.access();
    const handlers = { event: vi.fn(), open: vi.fn(), error: vi.fn() };
    const close = client.stream("s", handlers);
    try {
      await vi.advanceTimersByTimeAsync(300_000);
      expect(
        transport.mock.calls.filter(([input]) => String(input).includes("/stream?")),
      ).toHaveLength(7);
      expect(
        transport.mock.calls.filter(([input]) => String(input).endsWith("/access")),
      ).toHaveLength(8);
      expect(handlers.open).not.toHaveBeenCalled();
      expect(handlers.event).not.toHaveBeenCalled();
      expect(handlers.error).toHaveBeenCalledTimes(7);
      expect(handlers.error).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 401, code: REMOTE_ERROR_CODES.streamUnavailable }),
        "stopped",
      );
    } finally {
      close();
    }
  });

  it("aborts the authorization check when its detail stream closes", async () => {
    vi.useFakeTimers();
    let probeSignal: AbortSignal | null | undefined;
    let finishProbe!: (response: Response) => void;
    const probe = new Promise<Response>((resolve) => (finishProbe = resolve));
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockImplementationOnce(async () => new Response(null, { status: 401 }))
      .mockImplementationOnce((_path: string, options: RequestInit) => {
        probeSignal = options.signal;
        return probe;
      });
    const client = new WebClient(transport);
    await client.access();
    const handlers = { event: vi.fn(), open: vi.fn(), error: vi.fn() };
    const close = client.stream("s", handlers);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(probeSignal?.aborted).toBe(false);
      close();
      expect(probeSignal?.aborted).toBe(true);
      finishProbe(json({ ...access, status: "ended" }));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(transport).toHaveBeenCalledTimes(3);
      expect(handlers.event).not.toHaveBeenCalled();
      expect(handlers.open).not.toHaveBeenCalled();
      expect(handlers.error).not.toHaveBeenCalled();
    } finally {
      close();
    }
  });

  it.each(["rate_limited", "stream_limit"])(
    "keeps %s and honors the server's Retry-After before reconnecting",
    async (code) => {
      vi.useFakeTimers();
      const transport = vi
        .fn()
        .mockResolvedValueOnce(json(access))
        .mockImplementation(() =>
          Promise.resolve(
            Response.json({ error: code }, { status: 429, headers: { "Retry-After": "8" } }),
          ),
        );
      const client = new WebClient(transport);
      await client.access();
      const error = vi.fn();
      const close = client.stream("s", { event: vi.fn(), open: vi.fn(), error });
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(error).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            status: 429,
            code,
            retryAfterMs: 8000,
          }),
        );
        await vi.advanceTimersByTimeAsync(7999);
        expect(transport).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(transport).toHaveBeenCalledTimes(3);
      } finally {
        close();
      }
    },
  );

  it.each([
    new Response(null, { status: 401 }),
    new Response("<h1>Sign in to proxy</h1>", {
      status: 401,
      headers: { "Content-Type": "text/html" },
    }),
    new Response('{"error":', {
      status: 401,
      headers: { "Content-Type": "application/json" },
    }),
    json({}, 401),
  ])(
    "leaves access verification for a stopped directory handshake to its controller",
    async (reply) => {
      vi.useFakeTimers();
      const transport = vi.fn().mockResolvedValueOnce(json(access)).mockResolvedValueOnce(reply);
      const client = new WebClient(transport);
      await client.access();
      const handlers = { event: vi.fn(), open: vi.fn(), error: vi.fn() };
      const close = client.stream("", handlers);
      try {
        await vi.advanceTimersByTimeAsync(30_000);
        expect(handlers.event).not.toHaveBeenCalled();
        expect(handlers.open).not.toHaveBeenCalled();
        expect(handlers.error).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ status: 401, code: REMOTE_ERROR_CODES.streamUnavailable }),
          "stopped",
        );
        expect(transport).toHaveBeenCalledTimes(2);
      } finally {
        close();
      }
    },
  );

  it("does not treat an unterminated authorization response as proof", async () => {
    vi.useFakeTimers();
    const responseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":"access_ended"}'));
      },
    });
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(
        new Response(responseBody, {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }),
      );
    const client = new WebClient(transport);
    await client.access();
    const handlers = { event: vi.fn(), open: vi.fn(), error: vi.fn() };
    const close = client.stream("", handlers);
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(handlers.event).not.toHaveBeenCalled();
      expect(handlers.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ status: 401, code: REMOTE_ERROR_CODES.streamUnavailable }),
        "stopped",
      );
    } finally {
      close();
    }
  });

  it("preserves the legacy access-ended frame without retrying the stream", async () => {
    vi.useFakeTimers();
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(
        new Response("event: access-ended\ndata: {}\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        }),
      );
    const client = new WebClient(transport);
    await client.access();
    const handlers = { event: vi.fn(), open: vi.fn(), error: vi.fn() };
    const close = client.stream("s", handlers);
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(handlers.event).toHaveBeenCalledExactlyOnceWith("access-ended", "{}", undefined);
      expect(handlers.error).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      close();
    }
  });

  it.each(["continued access", "device revoked"])(
    "reconnects from the applied cursor after an access change (%s)",
    async (accessOnReconnect) => {
      vi.useFakeTimers();
      const reason = REMOTE_ERROR_CODES.accessChanged;
      const terminal = `event: unavailable\ndata: ${JSON.stringify({ reason })}\n\n`;
      const sse = (body: string) =>
        new Response(body, { headers: { "Content-Type": "text/event-stream" } });
      const transport = vi
        .fn()
        .mockResolvedValueOnce(json(access))
        .mockResolvedValueOnce(
          sse(
            "id: applied\nevent: session-event\ndata: {}\n\n" +
              "id: rejected\nevent: session-event\ndata: {}\n\n" +
              terminal,
          ),
        )
        .mockImplementation(() =>
          Promise.resolve(
            accessOnReconnect === "device revoked"
              ? json({ error: REMOTE_ERROR_CODES.accessEnded }, 401)
              : sse(terminal),
          ),
        );
      const client = new WebClient(transport);
      await client.access();
      const error = vi.fn();
      const event = vi.fn((_type: string, _data: string, cursor?: string) =>
        cursor === "applied" ? cursor : false,
      );
      const close = client.stream("s", { event, open: vi.fn(), error });
      try {
        await vi.advanceTimersByTimeAsync(1999);
        expect(event).toHaveBeenLastCalledWith("unavailable", JSON.stringify({ reason }));
        expect(error).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ status: 0, code: reason }),
        );
        expect(transport).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(transport).toHaveBeenLastCalledWith(
          "/api/web/v1/stream?protocolVersion=2&sessionId=s&afterCursor=applied",
          expect.any(Object),
        );

        await vi.advanceTimersByTimeAsync(300_000);
        if (accessOnReconnect === "device revoked") {
          expect(event).toHaveBeenLastCalledWith("access-ended", "");
          expect(error).toHaveBeenCalledTimes(1);
          expect(transport).toHaveBeenCalledTimes(3);
        } else {
          expect(event).not.toHaveBeenCalledWith("access-ended", "");
          expect(error).toHaveBeenCalledTimes(7);
          expect(error).toHaveBeenLastCalledWith(
            expect.objectContaining({ status: 0, code: reason }),
            "stopped",
          );
          expect(transport).toHaveBeenCalledTimes(8);
        }
      } finally {
        close();
      }
    },
  );

  it("bounds reconnect attempts when the host stays unavailable", async () => {
    vi.useFakeTimers();
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockImplementation(() => Promise.resolve(json({ error: "runtime_unavailable" }, 500)));
    const client = new WebClient(transport);
    await client.access();
    const error = vi.fn();
    const close = client.stream("s", { event: vi.fn(), open: vi.fn(), error });
    try {
      await vi.advanceTimersByTimeAsync(300_000);
      expect(transport).toHaveBeenCalledTimes(8);
      expect(error).toHaveBeenCalledTimes(7);
      expect(error).toHaveBeenLastCalledWith(
        expect.objectContaining({ code: "runtime_unavailable" }),
        "stopped",
      );
    } finally {
      close();
    }
  });

  it("reports a successful non-SSE response as invalid without replaying a request", async () => {
    vi.useFakeTimers();
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(
        new Response("<html>private proxy path</html>", {
          headers: { "Content-Type": "text/html" },
        }),
      );
    const client = new WebClient(transport);
    await client.access();
    const error = vi.fn();
    const close = client.stream("s", { event: vi.fn(), open: vi.fn(), error });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: "stream_invalid_response" }),
        "stopped",
      );
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      close();
    }
  });

  it.each([
    [403, "workspace_not_authorized"],
    [403, "access_changed"],
    [401, "account_login_required"],
  ])("keeps scoped denial %s/%s separate from device revocation", async (status, code) => {
    vi.useFakeTimers();
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(Response.json({ error: code }, { status }))
      .mockResolvedValueOnce(Response.json({ error: code }, { status }));
    const client = new WebClient(transport);
    await client.access();
    const error = vi.fn();
    const event = vi.fn();
    const close = client.stream("s", { event, open: vi.fn(), error });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ status, code }),
        "stopped",
      );
      expect(event).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledTimes(status === 401 ? 3 : 2);
    } finally {
      close();
    }
  });

  it.each([
    ["runtime_unavailable", "runtime_unavailable"],
    ["raw /private/control", "stream_unavailable"],
  ])(
    "projects the terminal event as a fixed reason and never advances the cursor",
    async (wireReason, code) => {
      vi.useFakeTimers();
      const terminal = `id: terminal\nevent: unavailable\ndata: ${JSON.stringify({ reason: wireReason })}\n\n`;
      const transport = vi
        .fn()
        .mockResolvedValueOnce(json(access))
        .mockImplementation(() =>
          Promise.resolve(
            new Response(terminal, { headers: { "Content-Type": "text/event-stream" } }),
          ),
        );
      const client = new WebClient(transport);
      await client.access();
      const error = vi.fn();
      const event = vi.fn().mockReturnValue("terminal");
      const close = client.stream("s", { event, open: vi.fn(), error });
      try {
        await vi.advanceTimersByTimeAsync(2000);
        expect(event).toHaveBeenCalledWith("unavailable", JSON.stringify({ reason: code }));
        expect(error).toHaveBeenCalledWith(expect.objectContaining({ code }));
        expect(transport.mock.calls[2][0]).not.toContain("afterCursor");
      } finally {
        close();
      }
    },
  );

  it("jitters the retry delay even at the ceiling", () => {
    vi.mocked(Math.random).mockReturnValueOnce(0).mockReturnValueOnce(0.9);
    expect(conversationReconnectDelay(0, 500, 10_000)).toBe(500);
    expect(conversationReconnectDelay(0, 500, 10_000)).toBe(590);
    vi.mocked(Math.random).mockReturnValueOnce(0).mockReturnValueOnce(0.9);
    expect(conversationReconnectDelay(32, 500, 10_000)).toBe(8333);
    expect(conversationReconnectDelay(32, 500, 10_000)).toBe(9833);
  });

  it("requests task summaries only on opted-in global streams", async () => {
    const transport = vi.fn().mockResolvedValue(json({ ...access, taskSummaryVersion: 1 }));
    const client = new WebClient(transport);
    expect((await client.access()).taskSummaryVersion).toBe(1);
    const handlers = { event: vi.fn(), open: vi.fn(), error: vi.fn() };
    client.stream("", handlers)();
    client.stream("", handlers, { taskSummary: true })();
    client.stream("", handlers, { catalogPatch: true })();
    client.stream("", handlers, { catalogPatch: 2 })();
    client.stream("session", handlers, { taskSummary: true })();
    expect(transport.mock.calls.slice(1).map(([path]) => path)).toEqual([
      "/api/web/v1/stream?protocolVersion=2",
      "/api/web/v1/stream?protocolVersion=2&taskSummary=1",
      "/api/web/v1/stream?protocolVersion=2&catalogPatch=1",
      "/api/web/v1/stream?protocolVersion=2&catalogPatch=2",
      "/api/web/v1/stream?protocolVersion=2&sessionId=session",
    ]);
  });

  it.each([false, true])(
    "advertises Claude updates only for opted-in details (%s)",
    async (claudeUpdates) => {
      const transport = vi
        .fn()
        .mockResolvedValueOnce(json(access))
        .mockResolvedValue(json({ events: [] }));
      const client = new WebClient(transport, undefined, undefined, { claudeUpdates });
      await client.access();
      await expect(client.events("session", "older")).resolves.toEqual({ events: [] });
      const handlers = { event: vi.fn(), open: vi.fn(), error: vi.fn() };
      client.stream("session", handlers)();
      client.stream("", handlers)();
      const optIn = claudeUpdates ? "&claudeUpdates=1" : "";
      expect(transport.mock.calls.slice(1).map(([path]) => path)).toEqual([
        `/api/web/v1/events?sessionId=session&limit=50&cursor=older${optIn}`,
        `/api/web/v1/stream?protocolVersion=2&sessionId=session${optIn}`,
        "/api/web/v1/stream?protocolVersion=2",
      ]);
    },
  );

  it("parses CRLF, multiline data and arbitrary network chunks", () => {
    const emit = vi.fn();
    const parser = new SseParser(emit);
    for (const chunk of ["event: snap", "shot\r\ndata: {\r\n", "data: }\r\n\r", "\n"])
      parser.push(chunk);
    expect(emit).toHaveBeenCalledExactlyOnceWith("snapshot", "{\n}");
  });

  it("decodes split UTF-8 records and retries only the stream", async () => {
    vi.useFakeTimers();
    const bytes = new TextEncoder().encode(
      'event: session-event\r\nid: cursor-7\r\ndata: {"status":"空闲"}\r\n\r\n',
    );
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < bytes.length; index += 3)
          controller.enqueue(bytes.slice(index, index + 3));
        controller.close();
      },
    });
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(info))
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(
        new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
      )
      .mockResolvedValueOnce(json({ error: REMOTE_ERROR_CODES.accessEnded }, 401));
    const client = new WebClient(transport, "http://10.0.0.1:1422");
    await client.access();
    const event = vi.fn().mockReturnValue("cursor-7");
    const open = vi.fn();
    const error = vi.fn();

    const close = client.stream("session", { event, open, error });
    await vi.advanceTimersByTimeAsync(0);
    expect(event).toHaveBeenCalledWith("session-event", '{"status":"空闲"}', "cursor-7");
    expect(open).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(event).toHaveBeenCalledWith("access-ended", "");
    expect(transport).toHaveBeenCalledTimes(4);
    expect(transport.mock.calls[3][0]).toContain("protocolVersion=2");
    expect(transport.mock.calls[3][0]).toContain("afterCursor=cursor-7");

    close();
    await vi.advanceTimersByTimeAsync(4000);
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it("reconnects LAN from the last applied cursor after a rejected frame", async () => {
    vi.useFakeTimers();
    const bytes = new TextEncoder().encode(
      "event: session-event\nid: good\ndata: {}\n\nevent: session-event\nid: gap\ndata: {}\n\n",
    );
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(info))
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      )
      .mockResolvedValueOnce(json({ error: REMOTE_ERROR_CODES.accessEnded }, 401));
    const client = new WebClient(transport, "http://10.0.0.1:1422");
    await client.access();
    const close = client.stream("s", {
      event: vi.fn().mockReturnValueOnce("good").mockReturnValue(false),
      open: vi.fn(),
      error: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(transport.mock.calls[3][0]).toContain("afterCursor=good");
    close();
  });

  it("probes the existing LAN stream on wake before replacing a silent connection", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const browser = new EventTarget();
    vi.stubGlobal("window", browser);
    vi.stubGlobal("document", new EventTarget());
    let inbound!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (controller) => (inbound = controller) });
    const transport = vi
      .fn()
      .mockResolvedValueOnce(json(info))
      .mockResolvedValueOnce(json(access))
      .mockResolvedValueOnce(
        new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
      )
      .mockResolvedValueOnce(json({ error: REMOTE_ERROR_CODES.accessEnded }, 401));
    const client = new WebClient(transport, "http://10.0.0.1:1422");
    await client.access();
    const error = vi.fn();
    const close = client.stream("session", { event: vi.fn(), open: vi.fn(), error });
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      inbound.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
      await vi.advanceTimersByTimeAsync(30_000);
      browser.dispatchEvent(new Event("focus"));
      expect(error).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(15_000);
      browser.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(2000);
      expect(error).toHaveBeenCalledOnce();
      expect(transport).toHaveBeenCalledTimes(4);
    } finally {
      close();
    }
  });

  it("backs off short same-origin SSE attempts and resumes from the applied cursor", async () => {
    vi.useFakeTimers();
    const streams: Array<{ url: string; controller: ReadableStreamDefaultController<Uint8Array> }> =
      [];
    const encoder = new TextEncoder();
    const transport = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.endsWith("/access")) return json(access);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streams.push({ url, controller });
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    });
    const client = new WebClient(transport);
    await client.access();
    const event = vi.fn().mockReturnValueOnce("applied").mockReturnValue(false);
    const error = vi.fn();
    const close = client.stream("s", { event, open: vi.fn(), error });
    const frame = (type: string, cursor?: string) =>
      encoder.encode(`${cursor ? `id: ${cursor}\n` : ""}event: ${type}\ndata: {}\n\n`);
    try {
      streams[0].controller.enqueue(frame("session-event", "applied"));
      streams[0].controller.enqueue(frame("session-event", "rejected"));
      streams[0].controller.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(error).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(2000);
      expect(streams[1].url).toContain("afterCursor=applied");
      streams[1].controller.enqueue(frame("session-ready"));
      streams[1].controller.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(event).toHaveBeenLastCalledWith("session-ready", "{}", undefined);
      await vi.advanceTimersByTimeAsync(3999);
      expect(streams).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(streams[2].url).toContain("afterCursor=applied");
    } finally {
      close();
    }
    await vi.advanceTimersByTimeAsync(8000);
    expect(streams).toHaveLength(3);
  });
});

describe("attachment upload transport", () => {
  it("preserves a specific attachment refusal and the legacy response fields", async () => {
    const transport = vi.fn().mockResolvedValueOnce(json(access));
    const client = new WebClient(transport);
    await client.access();
    transport.mockResolvedValueOnce(
      json(
        {
          error: REMOTE_ERROR_CODES.requestFailed,
          reason: REMOTE_ERROR_CODES.attachmentChanged,
          controlOutcome: "not-dispatched",
        },
        500,
      ),
    );
    await expect(client.request("send", { attachmentIds: ["staged-file"] })).rejects.toMatchObject({
      status: 500,
      code: REMOTE_ERROR_CODES.requestFailed,
      reason: REMOTE_ERROR_CODES.attachmentChanged,
      controlOutcome: "not-dispatched",
    });
  });

  it.each([
    [
      400,
      { error: REMOTE_ERROR_CODES.invalidAttachmentName },
      REMOTE_ERROR_CODES.invalidAttachmentName,
      undefined,
    ],
    [
      413,
      { code: REMOTE_ERROR_CODES.attachmentTooLarge },
      REMOTE_ERROR_CODES.attachmentTooLarge,
      undefined,
    ],
    [
      507,
      { error: REMOTE_ERROR_CODES.attachmentStorageFull },
      REMOTE_ERROR_CODES.attachmentStorageFull,
      undefined,
    ],
    [
      500,
      {
        error: REMOTE_ERROR_CODES.requestFailed,
        reason: REMOTE_ERROR_CODES.attachmentIndexInvalid,
      },
      REMOTE_ERROR_CODES.requestFailed,
      REMOTE_ERROR_CODES.attachmentIndexInvalid,
    ],
    [
      201,
      { id: "staged-file" },
      REMOTE_ERROR_CODES.uploadFailed,
      REMOTE_ERROR_CODES.invalidAttachmentResponse,
    ],
    [502, { error: "/private/staged-file" }, REMOTE_ERROR_CODES.uploadFailed, undefined],
  ])("keeps registered upload reasons for HTTP %i", async (status, body, code, reason) => {
    class FailedUpload {
      status = status;
      responseText = JSON.stringify(body);
      upload = {};
      onload?: () => void;
      open() {}
      setRequestHeader() {}
      send() {
        this.onload?.();
      }
    }
    vi.stubGlobal("XMLHttpRequest", FailedUpload);
    const client = new WebClient(vi.fn().mockResolvedValue(json(access)));
    await client.access();
    await expect(
      client.uploadAttachment("session", new File(["file"], "file.txt"), vi.fn()),
    ).rejects.toMatchObject({ status, code, reason });
  });

  it("uploads binary with CSRF, reports progress and returns only the attachment handle", async () => {
    let xhr!: FakeUpload;
    class FakeUpload {
      timeout = 0;
      withCredentials = false;
      status = 201;
      responseText = JSON.stringify({
        id: "a",
        name: "a.png",
        mime: "image/png",
        size: 3,
        version: "v",
      });
      upload: {
        onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void;
      } = {};
      onload?: () => void;
      onerror?: () => void;
      ontimeout?: () => void;
      onabort?: () => void;
      open = vi.fn();
      setRequestHeader = vi.fn();
      send = vi.fn();
      abort = vi.fn(() => this.onabort?.());
      constructor() {
        xhr = this;
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeUpload);
    const transport = vi.fn().mockResolvedValue(json(access));
    const client = new WebClient(transport);
    transport.mockResolvedValueOnce(json(access));
    await client.access();
    transport.mockClear();
    const progress = vi.fn();
    const file = new File(["abc"], "a.png", { type: "image/png" });
    const pending = client.uploadAttachment("session", file, progress);
    expect(xhr.withCredentials).toBe(true);
    expect(xhr.setRequestHeader).toHaveBeenCalledWith("X-CSRF-Token", "csrf");
    expect(xhr.send).toHaveBeenCalledExactlyOnceWith(file);
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 2, total: 4 });
    expect(progress).toHaveBeenCalledWith(50);
    xhr.onload?.();
    await expect(pending).resolves.toMatchObject({ id: "a", version: "v" });
    vi.unstubAllGlobals();
  });
  it("fails closed for an unpaired LAN client before creating a transfer", async () => {
    const constructor = vi.fn();
    vi.stubGlobal("XMLHttpRequest", constructor);
    const client = new WebClient(undefined, {
      type: "lan-http",
      origin: "http://192.168.1.10:1422",
    });
    await expect(
      client.uploadAttachment("session", new File(["a"], "a.txt"), vi.fn()),
    ).rejects.toMatchObject({ code: "access_ended" });
    expect(constructor).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

it("preserves native goal intent and explicit null budget over the existing one-shot mutation transport", async () => {
  const transport = vi.fn().mockResolvedValue(json({ accepted: true }));
  const client = new WebClient(transport);
  transport.mockResolvedValueOnce(json(access));
  await client.access();
  transport.mockClear();
  const body = {
    bootId: "boot",
    requestId: "goal-update",
    sessionId: "s",
    expectedRevision: 2,
    objective: "Revise goal",
    intent: "update" as const,
    tokenBudget: null,
  };
  await client.codexAction("goal-set", body);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(transport).toHaveBeenCalledWith(
    "/api/web/v1/codex/goal-set",
    expect.objectContaining({ method: "POST", body: JSON.stringify(body) }),
  );
});

it("routes Claude managed reads and one-shot writes without changing the Codex default", async () => {
  const transport = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    json({ available: true }),
  );
  const client = new WebClient(transport);
  await client.managedOptions();
  await client.managedOptions("claude-code");
  await client.sessionCapabilities("session", "claude-code");
  await client.managedInspect("session", "claude-code");
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    "/api/web/v1/managed/options",
    "/api/web/v1/managed/options?agent=claude-code",
    "/api/web/v1/managed/capabilities?sessionId=session&agent=claude-code",
    "/api/web/v1/managed/inspect?sessionId=session&agent=claude-code",
  ]);
  transport.mockResolvedValueOnce(json(access));
  await client.access();
  transport.mockClear().mockRejectedValue(new Error("disconnected"));
  await expect(
    client.managedAction("release", {
      agent: "claude-code",
      sessionId: "session",
      bootId: "boot",
      requestId: "request",
      expectedRevision: 2,
    }),
  ).rejects.toThrow("disconnected");
  expect(transport).toHaveBeenCalledTimes(1);
  expect(transport).toHaveBeenCalledWith(
    "/api/web/v1/managed/release",
    expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ "X-AgentKib-Protocol": "2" }),
    }),
  );
});

it("negotiates pushPolicyVersion=2 on access only when explicitly requested", async () => {
  const transport = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    json({ ...access, pushPolicyVersion: 2 }),
  );
  const client = new WebClient(transport);
  await client.access();
  await client.access(undefined, { pushPolicyVersion: 2 });
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    "/api/web/v1/access",
    "/api/web/v1/access?pushPolicyVersion=2",
  ]);
});
