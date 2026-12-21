// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { REMOTE_ERROR_CODES, RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { assertClaudeHostRevision } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { ClaudeSendClaims } from "../../../packages/backend/src/agents/claude/claude-send-claims";
import { ClaudeSendHistory } from "../../../packages/backend/src/agents/claude/claude-send-history";
import {
  catalogReadTraceEnabled,
  finishCatalogReadStage,
  observeCatalogReadTrace,
  recordCatalogInvalidation,
  recordCatalogRead,
  startCatalogReadStage,
  type CatalogInvalidationMode,
  type CatalogInvalidationReason,
  type CatalogReadCaller,
  type CatalogReadTraceEvent,
} from "../../../packages/backend/src/catalog-read-trace";
import { controlDeliveryTrace } from "../../../packages/backend/src/control-delivery-trace";
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import {
  LOCAL_RUNTIME_TRACE_FILE_BYTES,
  LOCAL_RUNTIME_TRACE_HOST_METHOD,
  LOCAL_RUNTIME_TRACE_WORKER_METHOD,
  LocalRuntimeTrace,
  localRuntimeTracePaths,
  parseLocalRuntimeTraceRow,
  type LocalRuntimeTraceEvent,
} from "../../../packages/backend/src/local-runtime-trace";

vi.mock("node:fs/promises", async (importActual) => {
  const actual = await importActual<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

const roots: string[] = [];
it("retains only the safe session snapshot diagnostics", () => {
  const row = {
    v: 1,
    at: 1234,
    kind: "session-snapshot-read",
    session: "0123456789abcdef",
    phase: "failed",
    durationMs: 10_000,
    consecutiveFailures: 2,
    reason: REMOTE_ERROR_CODES.deadlineExceeded,
  };
  expect(
    parseLocalRuntimeTraceRow({ ...row, message: "private", file: "/private/rollout" }),
  ).toEqual(row);
  expect(parseLocalRuntimeTraceRow({ ...row, session: "raw-id" })).toBeUndefined();
});

it("keeps only enumerated Antigravity admission evidence and a masked request key", () => {
  const event = {
    v: 1,
    at: 1234,
    kind: "antigravity-worker-admission",
    stage: "writer-evidence",
    result: "process-table-unverified",
    check: "eligibility",
    durationMs: 6,
    requestFingerprint: "0123456789abcdef",
  };
  expect(
    parseLocalRuntimeTraceRow({
      ...event,
      requestId: "private-id",
      path: "/private/profile",
      command: "private-prompt",
      pid: 9090,
      reason: "private-account",
    }),
  ).toEqual(event);
  expect(parseLocalRuntimeTraceRow({ ...event, result: "some native command" })).toBeUndefined();
  expect(
    parseLocalRuntimeTraceRow({ ...event, requestFingerprint: "/private/path" }),
  ).not.toHaveProperty("requestFingerprint");
});

it("keeps only the bounded Antigravity dispatch refusal category", () => {
  const row = {
    v: 1,
    at: 1234,
    kind: "antigravity-worker-admission",
    stage: "dispatch-refusal",
    result: "slot-retirement-unconfirmed",
    durationMs: 12,
  };
  expect(
    parseLocalRuntimeTraceRow({
      ...row,
      sessionId: "private-session",
      message: "private native error",
      path: "/private/auth-root",
    }),
  ).toEqual(row);
  expect(parseLocalRuntimeTraceRow({ ...row, result: "private native error" })).toBeUndefined();
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "agentkib-runtime-trace-"));
  roots.push(root);
  return { root, files: localRuntimeTracePaths(root), trace: new LocalRuntimeTrace(root) };
}
afterEach(async () => {
  vi.useRealTimers();
  vi.mocked(open).mockClear();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function rows(contents: string) {
  return contents
    .trim()
    .split("\n")
    .map((line) => parseLocalRuntimeTraceRow(JSON.parse(line)));
}

it("writes and reads only closed approval lifecycle phases and timestamps", async () => {
  const { files, trace } = await fixture();
  const phases = [
    "requested",
    "decision-written",
    "cancelled",
    "timed-out",
    "disconnected",
    "closed",
  ];
  const privateFields = {
    requestId: "fixture-secret-request",
    sessionId: "fixture-secret-session",
    path: "/fixture/private/path",
    option: "fixture-secret-option",
    tool: "fixture-secret-tool",
    content: "fixture-secret-content",
    error: "fixture-secret-native-error",
  };
  for (const phase of [...phases, privateFields.error, null, { phase: "requested" }])
    trace.record({
      kind: "antigravity-approval",
      phase,
      ...privateFields,
    } as LocalRuntimeTraceEvent);
  await trace.close();

  const raw = await readFile(files[0]!, "utf8");
  expect(rows(raw)).toEqual(
    phases.map((phase) => ({ v: 1, at: expect.any(Number), kind: "antigravity-approval", phase })),
  );
  expect(raw).not.toMatch(/fixture-secret|fixture\/private/);
  const row = { v: 1, at: 10, kind: "antigravity-approval" };
  expect(parseLocalRuntimeTraceRow({ ...row, phase: "cancelled", ...privateFields })).toEqual({
    ...row,
    phase: "cancelled",
  });
  expect(parseLocalRuntimeTraceRow({ ...row, phase: privateFields.content })).toBeUndefined();
});

it("keeps only allowlisted Claude host queue refusal dimensions", () => {
  const event = {
    v: 1,
    at: 1,
    kind: "control-delivery",
    stage: "host-queue-admission",
    operation: "queue-add",
    requestFingerprint: "a".repeat(16),
    check: "scope-unavailable",
  };
  expect(
    parseLocalRuntimeTraceRow({
      ...event,
      sessionId: "private-session",
      expectedRevision: 12,
      expectedQueueAppendScope: "b".repeat(64),
      text: "private-input",
    }),
  ).toEqual(event);
  expect(parseLocalRuntimeTraceRow({ ...event, check: "private-input" })).toBeUndefined();
  expect(parseLocalRuntimeTraceRow({ ...event, operation: "send" })).toBeUndefined();
});

it("projects only approved fields and Boolean facts from a schedule or worker decision", () => {
  const lock = {
    currentWriter: false,
    localExiting: true,
    processAlive: true,
    devinProcess: true,
    processStartedBeforeLock: true,
  };
  const common = { v: 1, at: 10, reason: "session-unavailable", durationMs: 20 };
  const schedule = {
    ...common,
    kind: "schedule-result",
    agent: "devin",
    itemKind: "queue",
    itemFingerprint: "ab".repeat(8),
    requestFingerprint: "cd".repeat(8),
    attempt: 2,
    stage: "pre-send",
    result: "transient",
    paused: false,
    lock,
  };
  const worker = {
    ...common,
    kind: "request",
    method: LOCAL_RUNTIME_TRACE_WORKER_METHOD,
    operation: "worker_send",
    stage: "worker-control",
    decisionStage: "eligibility",
    outcome: "refused",
    requestFingerprint: "cd".repeat(8),
    lock,
  };
  for (const row of [schedule, worker]) {
    expect(
      parseLocalRuntimeTraceRow({
        ...row,
        session: "deadbeef".repeat(2),
        path: "/private/path",
        text: "private prompt",
        lock: { ...lock, pid: 123, nativeId: "private-id" },
      }),
    ).toEqual(row);
    expect(
      parseLocalRuntimeTraceRow({
        ...row,
        lock: { ...lock, processAlive: 123 },
        requestFingerprint: randomUUID(),
      }),
    ).not.toHaveProperty("lock");
  }
  expect(parseLocalRuntimeTraceRow({ ...schedule, stage: "native" })).not.toHaveProperty("lock");
  expect(parseLocalRuntimeTraceRow({ ...schedule, itemFingerprint: randomUUID() })).toBeUndefined();
  expect(parseLocalRuntimeTraceRow({ ...schedule, stage: "/private/path" })).toBeUndefined();
});

it("keeps only registered Provider Agents in a schedule decision", () => {
  const row = {
    v: 1,
    at: 10,
    kind: "schedule-result",
    agent: "claude-code",
    itemKind: "queue",
    itemFingerprint: "ab".repeat(8),
    attempt: 1,
    stage: "eligibility",
    result: "accepted",
    durationMs: 20,
  };
  expect(parseLocalRuntimeTraceRow(row)).toEqual(row);
  for (const agent of ["claude", "x", "__proto__"])
    expect(parseLocalRuntimeTraceRow({ ...row, agent })).toBeUndefined();
});

it("retains only a fixed Devin usage failure stage and a numeric CLI version", () => {
  const row = {
    v: 1,
    at: 1,
    kind: "devin-usage-probe",
    stage: "quota-fetch-timeout",
    cliVersion: "3000.16.11",
  };
  expect(
    parseLocalRuntimeTraceRow({
      ...row,
      panel: "private terminal output",
      account: "private account",
      path: "private path",
    }),
  ).toEqual(row);
  expect(parseLocalRuntimeTraceRow({ ...row, stage: "private terminal error" })).toBeUndefined();
  expect(
    parseLocalRuntimeTraceRow({ ...row, cliVersion: "3000.16.11 private build output" }),
  ).not.toHaveProperty("cliVersion");
});

it("correlates a runtime refusal with its precise Claude admission check", async () => {
  const { root, files } = await fixture();
  const diagnostics = startLocalRuntimeDiagnostics(root);
  const requestId = randomUUID();
  const fingerprint = createHash("sha256").update(requestId).digest("hex").slice(0, 16);
  const request = {
    operation: "send",
    requestId,
    sessionId: "private-session",
    deviceId: "private-device",
    text: "private-input",
    expectedRevision: 10,
  };
  const history = new ClaudeSendHistory();
  history.observe(request.sessionId, {
    revision: 20,
    boot: "private-boot",
    binding: "private-binding",
    managed: true,
    source: "private-native-session",
    workspace: "private-workspace",
    settings: "private-settings",
    turn: null,
  });
  const reason = REMOTE_ERROR_CODES.sendAdmissionRevisionUnavailable;
  try {
    const finish = diagnostics.activity.begin(RUNTIME_METHODS.sessionRequest, {
      host: { request },
    });
    expect(() => history.assertReady(request.sessionId, request, { revision: 20 })).toThrow(reason);
    finish?.({ result: { accepted: false, controlOutcome: "not-dispatched", reason } });
    expect(() => history.assertReady(request.sessionId, request, { revision: 21 })).toThrow(reason);
    expect(() =>
      new ClaudeSendClaims(root, 1).pending(request.sessionId, {
        ...request,
        sendClaimSequence: 1,
      }),
    ).toThrow(reason);
    expect(() =>
      assertClaudeHostRevision({ ...request, operation: "queue-add" }, "private-workspace", {
        revision: 11,
      }),
    ).toThrow(REMOTE_ERROR_CODES.staleClaudeRevision);
    expect(() =>
      assertClaudeHostRevision(
        { ...request, operation: "queue-add", expectedQueueAppendScope: "a".repeat(64) },
        "private-workspace",
        { revision: 10, queueAppendScope: "b".repeat(64) },
      ),
    ).toThrow(REMOTE_ERROR_CODES.staleClaudeRevision);
  } finally {
    await diagnostics.close();
  }
  const content = await readFile(files[0]!, "utf8");
  for (const secret of [
    requestId,
    request.text,
    request.sessionId,
    request.deviceId,
    "private-boot",
  ])
    expect(content).not.toContain(secret);
  const event = { kind: "control-delivery", requestFingerprint: fingerprint, operation: "send" };
  expect(rows(content).filter((row) => row?.kind === "control-delivery")).toEqual(
    [
      { ...event, stage: "claude-admission", check: "expected-revision-unobserved" },
      { ...event, stage: "runtime-refused", reason },
      { ...event, stage: "claude-admission", check: "latest-observation-mismatch" },
      { ...event, stage: "claude-admission", check: "claim-predecessor-missing" },
      {
        ...event,
        operation: "queue-add",
        stage: "claude-admission",
        check: "exact-revision-mismatch",
      },
      {
        ...event,
        operation: "queue-add",
        stage: "claude-admission",
        check: "queue-scope-mismatch",
      },
    ].map((row) => ({ v: 1, at: expect.any(Number), ...row })),
  );
});

it("only persists approved control metadata for a random request ID", () => {
  const detail = { stage: "bridge", operation: "send", state: "not-dispatched" } as const;
  const requestId = randomUUID();
  const event = controlDeliveryTrace(requestId, detail);
  expect(event?.requestFingerprint).toMatch(/^[0-9a-f]{16}$/);
  expect(controlDeliveryTrace(requestId.toUpperCase(), detail)).toEqual(event);
  expect(controlDeliveryTrace("private", detail)).toBeUndefined();
  const row = { v: 1, at: 1, ...event };
  expect(parseLocalRuntimeTraceRow({ ...row, expectedRevision: 10, leaseId: "private" })).toEqual(
    row,
  );
  expect(parseLocalRuntimeTraceRow({ ...row, requestFingerprint: requestId })).toBeUndefined();
  expect(parseLocalRuntimeTraceRow({ ...row, operation: "private" })).toBeUndefined();
  expect(parseLocalRuntimeTraceRow({ ...row, state: "private" })).toBeUndefined();
});

it("keeps verified paired transport labels while accepting older trace rows", () => {
  const arrival = {
    v: 1,
    at: 1,
    kind: "control-delivery",
    requestFingerprint: "0123456789abcdef",
    stage: "host-received",
    operation: "send",
    source: "paired",
  };
  const receipt = {
    v: 1,
    at: 2,
    kind: "control-delivery",
    requestFingerprint: arrival.requestFingerprint,
    stage: "receipt",
    state: "missing",
  };
  const lan = { ...arrival, source: "lan" };
  expect(parseLocalRuntimeTraceRow(arrival)).toEqual(arrival);
  expect(parseLocalRuntimeTraceRow({ ...arrival, transport: "direct", remotePort: 1234 })).toEqual({
    ...arrival,
    transport: "direct",
  });
  expect(parseLocalRuntimeTraceRow({ ...arrival, transport: "192.0.2.1" })).toEqual(arrival);
  expect(parseLocalRuntimeTraceRow({ ...lan, transport: "direct" })).toEqual(lan);
  expect(parseLocalRuntimeTraceRow({ ...receipt, transport: "relay" })).toEqual({
    ...receipt,
    transport: "relay",
  });
  expect(parseLocalRuntimeTraceRow({ ...receipt, transport: "192.0.2.1" })).toEqual(receipt);
});

it("projects ownership probe failures without native details", () => {
  const row = {
    v: 1,
    at: 1,
    kind: "claude-owner-probe",
    reason: "registry-replaced",
    temporary: true,
    supplement: false,
    durationMs: 20,
  };
  expect(
    parseLocalRuntimeTraceRow({ ...row, pid: 12, path: "/private", error: "private" }),
  ).toEqual(row);
  expect(parseLocalRuntimeTraceRow({ ...row, reason: "private" })).toBeUndefined();
  expect(parseLocalRuntimeTraceRow({ ...row, temporary: "true" })).toBeUndefined();
});

it("projects only the fixed Claude send timing fields", () => {
  const row = {
    v: 1,
    at: 1,
    kind: "claude-send-timing",
    durationMs: 20,
    ownershipMs: 3,
    retireMs: 2,
    transcriptMs: 1,
    spawnMs: 2,
    initializeMs: 5,
    getSettingsMs: 2,
    stdinMs: 1,
    receiptMs: 2,
    spawned: true,
    retireReason: "settings-changed",
  };
  expect(parseLocalRuntimeTraceRow({ ...row, path: "private", requestId: "private" })).toEqual(row);
  expect(parseLocalRuntimeTraceRow({ ...row, retireReason: "private" })).toBeUndefined();
  expect(parseLocalRuntimeTraceRow({ ...row, stdinMs: Infinity })).toBeUndefined();
});

it.each(["schedule-list", "schedule-prepare", "schedule-dispatch", "schedule-recover"])(
  "records the scheduled operation %s without identifiers or content",
  async (operation) => {
    const { files, trace } = await fixture();
    trace.record({
      kind: "request",
      method: RUNTIME_METHODS.sessionRequest,
      operation,
      durationMs: 1,
      requestId: "private-request",
      input: "private-report",
    } as LocalRuntimeTraceEvent);
    await trace.close();
    const output = await readFile(files[0]!, "utf8");
    expect(output).not.toContain("private-");
    expect(rows(output)).toEqual([expect.objectContaining({ operation })]);
  },
);

it("records a busy admission holder without content or identifiers", async () => {
  const { files, trace } = await fixture();
  const refusal = {
    kind: "request",
    method: LOCAL_RUNTIME_TRACE_HOST_METHOD,
    operation: "send",
    durationMs: 1,
    stage: "host-admission",
    outcome: "refused",
    reason: REMOTE_ERROR_CODES.operationBusy,
  } as const;
  const startedAt = Date.now();
  trace.record({
    ...refusal,
    lockHolder: {
      operation: "schedule-dispatch",
      startedAt,
      sessionId: "private-session",
      text: "private-prompt",
    },
  } as LocalRuntimeTraceEvent);
  trace.record({ ...refusal, lockHolder: { operation: "private-name", startedAt } });
  trace.record({ ...refusal, lockHolder: { operation: "send", startedAt: -1 } });
  await trace.close();
  const output = await readFile(files[0]!, "utf8");
  expect(output).not.toContain("private-");
  const base = { v: 1, at: expect.any(Number), ...refusal };
  expect(rows(output)).toEqual([
    { ...base, lockHolder: { operation: "schedule-dispatch", startedAt } },
    base,
    base,
  ]);
});

it("exports only fixed review observations and counts", async () => {
  const { files, trace } = await fixture();
  trace.record({
    kind: "worker-review",
    observation: "duplicate",
    count: 1,
    exchange: "private-exchange",
    subject: "private-subject",
    text: "private-reply",
  } as LocalRuntimeTraceEvent);
  trace.record({
    kind: "worker-review",
    observation: "private-observation",
    count: 1,
  } as unknown as LocalRuntimeTraceEvent);
  trace.record({ kind: "worker-review", observation: "late", count: -1 });
  await trace.close();
  const output = await readFile(files[0]!, "utf8");
  expect(output).not.toContain("private-");
  expect(rows(output)).toEqual([
    { v: 1, at: expect.any(Number), kind: "worker-review", observation: "duplicate", count: 1 },
  ]);
});

it("does not read the clock for catalog observation when diagnostics are inactive", () => {
  const now = vi.spyOn(performance, "now");
  try {
    expect(catalogReadTraceEnabled()).toBe(false);
    recordCatalogRead("ui-refresh");
    recordCatalogInvalidation("registration", "full");
    finishCatalogReadStage("ledger", startCatalogReadStage());
    expect(now).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
  }
});

it("flushes fixed catalog counters and records stage delays without identifiers", async () => {
  const { files, trace } = await fixture();
  const subscription = observeCatalogReadTrace((event) => trace.record(event));
  const now = vi.spyOn(performance, "now").mockReturnValue(1);
  try {
    expect(catalogReadTraceEnabled()).toBe(true);
    recordCatalogRead("remote");
    recordCatalogRead("remote");
    recordCatalogRead("private-device" as CatalogReadCaller);
    recordCatalogInvalidation("session-publish", "full");
    recordCatalogInvalidation("session-publish", "reconcile");
    recordCatalogInvalidation("session-publish", "reconcile");
    recordCatalogInvalidation("private-workspace" as CatalogInvalidationReason, "full");
    recordCatalogInvalidation("session-publish", "private-mode" as CatalogInvalidationMode);
    const ledger = startCatalogReadStage();
    now.mockReturnValue(3);
    finishCatalogReadStage("ledger", ledger);
    const git = startCatalogReadStage();
    now.mockReturnValue(7);
    finishCatalogReadStage("git", git);
    subscription.flush();

    recordCatalogRead("ui-refresh");
    trace.record({
      kind: "catalog-read",
      caller: "pin",
      count: 2,
      sessionId: "private-session",
      deviceId: "private-device",
      workspaceId: "private-workspace",
    } as CatalogReadTraceEvent);
  } finally {
    subscription.close();
    now.mockRestore();
    await trace.close();
  }
  expect(catalogReadTraceEnabled()).toBe(false);
  const output = await readFile(files[0]!, "utf8");
  expect(output).not.toContain("private");
  expect(rows(output).map((row) => row && { ...row, at: 0 })).toEqual([
    { v: 1, at: 0, kind: "catalog-read-stage", stage: "ledger", durationMs: 2 },
    { v: 1, at: 0, kind: "catalog-read-stage", stage: "git", durationMs: 4 },
    { v: 1, at: 0, kind: "catalog-read", caller: "remote", count: 2 },
    {
      v: 1,
      at: 0,
      kind: "catalog-invalidation",
      reason: "session-publish",
      mode: "full",
      count: 1,
    },
    {
      v: 1,
      at: 0,
      kind: "catalog-invalidation",
      reason: "session-publish",
      mode: "reconcile",
      count: 2,
    },
    { v: 1, at: 0, kind: "catalog-read", caller: "pin", count: 2 },
    { v: 1, at: 0, kind: "catalog-read", caller: "ui-refresh", count: 1 },
  ]);
});

it("bounds foreground enqueue work and preserves stalls and delegation pauses on overflow", async () => {
  const { files, trace } = await fixture();
  const request: LocalRuntimeTraceEvent = {
    kind: "request",
    method: RUNTIME_METHODS.sessionRequest,
    session: "0123456789abcdef",
    operation: "send",
    durationMs: 12,
  };
  trace.record({ kind: "runtime", state: "started" });
  const start = performance.now();
  for (let index = 0; index < 100_000; index++) trace.record(request);
  trace.record({ kind: "stall", durationMs: 2_100, active: [request], activeCount: 1 });
  trace.record({
    kind: "delegation-pause",
    reason: "authorization-changed",
    source: "device-revoked",
    device: "local-owner",
  });
  const elapsed = performance.now() - start;
  expect(elapsed).toBeLessThan(250);
  expect(existsSync(path.dirname(files[0]!))).toBe(false);

  const closed = trace.close();
  expect(trace.close()).toBe(closed);
  await closed;
  trace.record(request);
  const stored = rows(await readFile(files[0]!, "utf8"));
  expect(stored).toHaveLength(257);
  expect(stored.filter((row) => row?.kind === "request")).toHaveLength(253);
  expect(stored).toContainEqual(expect.objectContaining({ kind: "dropped", count: 99_747 }));
  expect(stored).toContainEqual(expect.objectContaining({ kind: "runtime", state: "started" }));
  expect(stored.at(-2)).toMatchObject({
    kind: "stall",
    durationMs: 2_100,
    active: [
      { method: RUNTIME_METHODS.sessionRequest, session: "0123456789abcdef", operation: "send" },
    ],
  });
  expect(stored.at(-1)).toMatchObject({
    kind: "delegation-pause",
    reason: "authorization-changed",
    source: "device-revoked",
    device: "local-owner",
  });
});

it("persists only bounded diagnostic metadata and validates exported rows again", async () => {
  const { trace, files } = await fixture();
  trace.record({
    kind: "request",
    method: RUNTIME_METHODS.sessionRequest,
    operation: "not-an-operation",
    session: "/private/conversation",
    durationMs: 15,
    params: { text: "do not log this" },
  } as LocalRuntimeTraceEvent);
  trace.record({ kind: "request", method: "untrusted-method", durationMs: 1 });
  trace.record({
    kind: "stall",
    durationMs: 2_001,
    active: Array.from({ length: 9 }, () => ({
      method: RUNTIME_METHODS.sessionEvents,
      session: "0000000000000001",
    })),
    activeCount: 9,
  });
  await trace.close();
  const output = await readFile(files[0]!, "utf8");
  expect(output).not.toMatch(/private|do not log|untrusted|not-an-operation|params/);
  const [request, stall] = rows(output);
  expect(request).toEqual({
    v: 1,
    at: expect.any(Number),
    kind: "request",
    method: RUNTIME_METHODS.sessionRequest,
    durationMs: 15,
  });
  expect(stall).toMatchObject({ kind: "stall", activeCount: 9, active: expect.any(Array) });
  if (stall?.kind !== "stall") throw new Error("Missing stall");
  expect(stall.active).toHaveLength(8);
  expect(
    parseLocalRuntimeTraceRow({ v: 1, at: 1, kind: "request", method: "arbitrary" }),
  ).toBeUndefined();
  if (process.platform !== "win32") {
    expect((await stat(files[0]!)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(files[0]!))).mode & 0o777).toBe(0o700);
  }
});

it("records shell environment fallbacks without output or environment values", async () => {
  const { files, trace } = await fixture();
  trace.record({
    kind: "runtime-shell-environment",
    reason: "timeout",
    environment: { PATH: "synthetic private value" },
    stderr: "synthetic shell output",
  } as LocalRuntimeTraceEvent);
  await trace.close();
  expect(JSON.parse((await readFile(files[0]!, "utf8")).trim())).toEqual({
    v: 1,
    at: expect.any(Number),
    kind: "runtime-shell-environment",
    reason: "timeout",
  });
  expect(
    parseLocalRuntimeTraceRow({
      v: 1,
      at: 1,
      kind: "runtime-shell-environment",
      reason: "synthetic shell output",
    }),
  ).toBeUndefined();
});

it("retains only fixed Worker operations and reasons in control diagnostics", async () => {
  const { trace, files } = await fixture();
  const base = {
    kind: "request",
    method: LOCAL_RUNTIME_TRACE_WORKER_METHOD,
    durationMs: 2,
    stage: "worker-transport",
    outcome: "unknown",
  } as const;
  trace.record({
    ...base,
    operation: "worker_send",
    reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
  });
  trace.record({
    ...base,
    operation: "worker_send-fixture-secret",
    reason: "native private output",
    requestId: "private request id",
    session: "0123456789abcdef",
    text: "private message",
  } as unknown as LocalRuntimeTraceEvent);
  await trace.close();
  const contents = await readFile(files[0]!, "utf8");
  expect(contents).not.toMatch(/private|fixture-secret|0123456789/);
  const events = rows(contents);
  expect(events).toEqual([
    expect.objectContaining({
      ...base,
      operation: "worker_send",
      reason: REMOTE_ERROR_CODES.controlOutcomeUnconfirmed,
    }),
    expect.objectContaining({ ...base, reason: REMOTE_ERROR_CODES.requestFailed }),
  ]);
  expect(events[1]).not.toHaveProperty("operation");
});

it("keeps registered outcomes and projects unknown failure reasons without request data", async () => {
  const { trace, files } = await fixture();
  const base = { kind: "request", method: LOCAL_RUNTIME_TRACE_HOST_METHOD, durationMs: 2 } as const;
  trace.record({
    ...base,
    operation: "handover-terminal",
    stage: "host-admission",
    outcome: "refused",
    reason: REMOTE_ERROR_CODES.permissionDenied,
    session: "0123456789abcdef",
  });
  trace.record({
    ...base,
    operation: "/requests/private-receipt",
    stage: "host-dispatch",
    outcome: "unknown",
    reason: "untrusted reason at /private/home",
    input: { text: "do not write the body" },
    session: "abcdef0123456789",
  } as unknown as LocalRuntimeTraceEvent);
  trace.record({
    ...base,
    operation: "managedAction",
    stage: "host-response",
    outcome: "accepted",
  });
  await trace.close();

  const contents = await readFile(files[0]!, "utf8");
  expect(contents).not.toMatch(/private|untrusted|0123456789|do not write|session/);
  expect(rows(contents)).toEqual([
    expect.objectContaining({
      operation: "handover-terminal",
      stage: "host-admission",
      outcome: "refused",
      reason: REMOTE_ERROR_CODES.permissionDenied,
    }),
    expect.objectContaining({
      stage: "host-dispatch",
      outcome: "unknown",
      reason: REMOTE_ERROR_CODES.requestFailed,
    }),
    expect.objectContaining({
      operation: "managedAction",
      stage: "host-response",
      outcome: "accepted",
    }),
  ]);
  const old = { ...base, v: 1, at: 1 };
  expect(parseLocalRuntimeTraceRow(old)).toEqual(old);
  expect(
    parseLocalRuntimeTraceRow({ ...old, stage: "untrusted", outcome: "accepted" }),
  ).toBeUndefined();
  expect(
    parseLocalRuntimeTraceRow({ ...old, stage: "runtime-dispatch", outcome: "untrusted" }),
  ).toBeUndefined();
  expect(
    parseLocalRuntimeTraceRow({
      ...old,
      stage: "host-response",
      outcome: "accepted",
      reason: REMOTE_ERROR_CODES.requestFailed,
    }),
  ).not.toHaveProperty("reason");
});

it("writes only allowlisted push metadata to the trace", async () => {
  const { trace, files } = await fixture();
  trace.record({
    kind: "push",
    operation: "start",
    outcome: "refused",
    reason: "push_target_unavailable",
    count: 1,
    retryAt: 1_762_900_060_000,
    title: "private title",
    session: "private session",
    token: "private token",
    envelope: "private body",
  } as LocalRuntimeTraceEvent);
  await trace.close();
  const output = await readFile(files[0]!, "utf8");
  expect(output).not.toContain("private");
  expect(rows(output)).toEqual([
    {
      v: 1,
      at: expect.any(Number),
      kind: "push",
      operation: "start",
      outcome: "refused",
      reason: "push_target_unavailable",
      retryAt: 1_762_900_060_000,
      count: 1,
    },
  ]);
});

it("records only fixed shadow scope operations and outcomes", async () => {
  const { trace, files } = await fixture();
  const event = {
    kind: "session-scope-shadow",
    operation: "session-image",
    outcome: "shadow-wider",
  } as const;
  const privateFields = {
    workspaceId: "private workspace",
    sessionId: "private session",
    deviceId: "private device",
    input: "private input",
    result: "private result",
  };
  trace.record({ ...event, ...privateFields } as LocalRuntimeTraceEvent);
  for (const invalid of [{ operation: "private operation" }, { outcome: "private outcome" }])
    trace.record({ ...event, ...invalid } as LocalRuntimeTraceEvent);
  await trace.close();

  const stored = await readFile(files[0]!, "utf8");
  expect(stored).not.toContain("private");
  expect(rows(stored)).toEqual([{ v: 1, at: expect.any(Number), ...event }]);
  const asRow = { v: 1, at: 1, ...event };
  expect(parseLocalRuntimeTraceRow({ ...asRow, ...privateFields })).toEqual(asRow);
  expect(parseLocalRuntimeTraceRow({ ...asRow, operation: "unknown" })).toBeUndefined();
  expect(parseLocalRuntimeTraceRow({ ...asRow, outcome: "unknown" })).toBeUndefined();
});

it("keeps shadow mismatches ahead of routine comparisons when the trace queue is full", async () => {
  const { trace, files } = await fixture();
  for (let index = 0; index < 256; index++)
    trace.record({ kind: "session-scope-shadow", operation: "events", outcome: "match" });
  trace.record({ kind: "session-scope-shadow", operation: "events", outcome: "shadow-wider" });
  trace.record({ kind: "session-scope-shadow", operation: "events", outcome: "current-wider" });
  await trace.close();

  const stored = rows(await readFile(files[0]!, "utf8"));
  expect(stored).toHaveLength(257);
  expect(stored).toContainEqual(expect.objectContaining({ kind: "dropped", count: 2 }));
  expect(stored.slice(-2)).toMatchObject([
    { kind: "session-scope-shadow", outcome: "shadow-wider" },
    { kind: "session-scope-shadow", outcome: "current-wider" },
  ]);
});

it("serializes the host and runtime writers across a shared rotation", async () => {
  const { root, files, trace: runtime } = await fixture();
  const [active, rotated] = files;
  await mkdir(path.dirname(active!), { mode: 0o700 });
  const old = JSON.stringify({ v: 1, at: 1, kind: "runtime", state: "started" });
  await writeFile(active!, old.padEnd(LOCAL_RUNTIME_TRACE_FILE_BYTES - 1) + "\n", {
    mode: 0o600,
  });
  const host = new LocalRuntimeTrace(root);
  for (let index = 0; index < 64; index++) {
    runtime.record({
      kind: "request",
      method: RUNTIME_METHODS.sessionRequest,
      durationMs: index,
      operation: "send",
      stage: "runtime-dispatch",
      outcome: "accepted",
    });
    host.record({
      kind: "request",
      method: LOCAL_RUNTIME_TRACE_HOST_METHOD,
      durationMs: index,
      operation: "send",
      stage: "host-admission",
      outcome: "refused",
      reason: REMOTE_ERROR_CODES.permissionDenied,
    });
  }
  await Promise.all([runtime.close(), host.close()]);

  const rotations = await readFile(rotated!, "utf8");
  const contents = await readFile(active!, "utf8");
  expect(rows(rotations)).toEqual([JSON.parse(old)]);
  expect(rows(contents)).toHaveLength(128);
  expect(contents).not.toContain('"kind":"dropped"');
  expect(Buffer.byteLength(contents) + Buffer.byteLength(rotations)).toBeLessThanOrEqual(
    files.length * LOCAL_RUNTIME_TRACE_FILE_BYTES,
  );
  for (const stage of ["runtime-dispatch", "host-admission"]) {
    expect(
      rows(contents).flatMap((row) =>
        row?.kind === "request" && row.stage === stage ? [row.durationMs] : [],
      ),
    ).toEqual(Array.from({ length: 64 }, (_, index) => index));
  }
});

it("retains no more than four size-bounded files across runtime restarts", async () => {
  const { root, files } = await fixture();
  const [active, ...archives] = files;
  const latestAt = Date.now();
  // At the measured rate of 1 MiB per six minutes, each 4 MiB rotation spans 24 minutes.
  const rotationIntervalMs = (LOCAL_RUNTIME_TRACE_FILE_BYTES / (1024 * 1024)) * 6 * 60_000;
  const archiveStart = (generation: number) => latestAt - (6 - generation) * rotationIntervalMs;
  await mkdir(path.dirname(active!), { mode: 0o700 });
  for (let generation = 1; generation <= 5; generation++) {
    const row = JSON.stringify({
      v: 1,
      at: archiveStart(generation),
      kind: "runtime",
      state: "started",
    });
    await writeFile(active!, row.padEnd(LOCAL_RUNTIME_TRACE_FILE_BYTES - 1) + "\n", {
      mode: 0o600,
    });
    const trace = new LocalRuntimeTrace(root);
    trace.record({ kind: "runtime", state: "started" });
    await trace.close();
  }
  const contents = await Promise.all(files.map((file) => readFile(file, "utf8")));
  expect(
    contents.reduce((sum, content) => sum + Buffer.byteLength(content), 0),
  ).toBeLessThanOrEqual(files.length * LOCAL_RUNTIME_TRACE_FILE_BYTES);
  expect(
    await Promise.all(archives.map(async (file) => rows(await readFile(file, "utf8"))[0]?.at)),
  ).toEqual([5, 4, 3].map(archiveStart));
  expect(latestAt - rows(contents.at(-1)!)[0]!.at).toBeGreaterThanOrEqual(60 * 60_000);
  expect(existsSync(`${active}.4`)).toBe(false);
});

it("ends shutdown within its budget and does not start another write after slow I/O", async () => {
  const { trace, files } = await fixture();
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    started.resolve();
    await released.promise;
    const handle = await fs.open(...args);
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      closed.resolve();
    };
    return handle;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  trace.record({ kind: "runtime", state: "started" });
  for (let index = 0; index < 160; index++)
    trace.record({ kind: "request", method: RUNTIME_METHODS.sessionEvents, durationMs: 1 });

  await vi.advanceTimersByTimeAsync(250);
  await started.promise;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(open).toHaveBeenCalledTimes(1);
  const shutdown = trace.close();
  await vi.advanceTimersByTimeAsync(500);
  await shutdown;
  released.resolve();
  await closed.promise;

  expect(open).toHaveBeenCalledTimes(1);
  expect((await stat(files[0]!)).size).toBe(0);
});

it("separates a previously incomplete line from the first new record", async () => {
  const { trace, files } = await fixture();
  const file = files[0]!;
  await mkdir(path.dirname(file), { mode: 0o700 });
  await writeFile(file, '{"v":1,"kind":"req', { mode: 0o600 });
  trace.record({ kind: "runtime", state: "started" });
  await trace.close();
  const [incomplete, valid] = (await readFile(file, "utf8")).split("\n");
  expect(incomplete).toBe('{"v":1,"kind":"req');
  expect(rows(valid!)).toEqual([expect.objectContaining({ kind: "runtime", state: "started" })]);
});

it.skipIf(process.platform === "win32")(
  "fails open without appending through a trace symlink",
  async () => {
    const { root, trace, files } = await fixture();
    const target = path.join(root, "unrelated");
    await writeFile(target, "unrelated contents", { mode: 0o600 });
    await mkdir(path.dirname(files[0]!), { mode: 0o700 });
    await symlink(target, files[0]!);

    trace.record({ kind: "runtime", state: "started" });
    await trace.close();
    expect(await readFile(target, "utf8")).toBe("unrelated contents");
  },
);

it.skipIf(process.platform === "win32")("does not open a hard-linked trace lease", async () => {
  const { root, trace, files } = await fixture();
  const directory = path.dirname(files[0]!);
  const target = path.join(root, "unrelated");
  await writeFile(target, "unrelated contents");
  await chmod(target, 0o644);
  await mkdir(directory, { mode: 0o700 });
  await link(target, path.join(directory, "runtime-trace.lock"));

  trace.record({ kind: "runtime", state: "started" });
  await trace.close();
  expect(existsSync(files[0]!)).toBe(false);
  expect(await readFile(target, "utf8")).toBe("unrelated contents");
  expect((await stat(target)).mode & 0o777).toBe(0o644);
});
