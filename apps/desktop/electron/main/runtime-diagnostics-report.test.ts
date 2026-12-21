// @vitest-environment node
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LOCAL_RUNTIME_TRACE_FILE_BYTES,
  localRuntimeTracePaths,
} from "@agentkib/backend/local-runtime-trace";
import { REMOTE_ERROR_CODES, RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { readRuntimeDiagnostics } from "./runtime-diagnostics-report";

const AT = Date.UTC(2026, 10, 26);
const SESSION = "7da27114edc50cde";
const context = { method: RUNTIME_METHODS.runtimeInfo, session: SESSION };
const row = (kind: string, fields: Record<string, unknown>) => ({ v: 1, at: AT, kind, ...fields });
const ndjson = (...rows: unknown[]) => rows.map((entry) => JSON.stringify(entry) + "\n").join("");
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "agentkib-runtime-diagnostics-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("local runtime diagnostics report", () => {
  it("exports bounded approval stages without request identifiers or content", async () => {
    const [file] = localRuntimeTracePaths(directory);
    await mkdir(path.dirname(file!), { recursive: true });
    const requested = row("antigravity-approval", { phase: "requested" });
    await writeFile(
      file!,
      ndjson(
        ...Array.from({ length: 50 }, (_, i) => ({ ...requested, at: AT + i })),
        { ...requested, at: AT + 50, phase: "decision-written", requestId: "private-request" },
        { ...requested, phase: "private-native-error" },
      ),
    );
    const report = await readRuntimeDiagnostics(directory);
    expect(report.trace.counts["antigravity-approval"]).toBe(51);
    expect(report.trace.ignoredLines).toBe(1);
    expect(report.recentAntigravityApprovals).toHaveLength(50);
    expect(report.recentAntigravityApprovals[0]).toEqual({
      ...requested,
      at: AT + 50,
      phase: "decision-written",
    });
    expect(JSON.stringify(report)).not.toMatch(/private-request|private-native-error/);
  });

  it("exports bounded schedule samples and the worker refusal evidence", async () => {
    const [file] = localRuntimeTracePaths(directory);
    await mkdir(path.dirname(file!), { recursive: true });
    const lock = {
      currentWriter: false,
      localExiting: false,
      processAlive: true,
      devinProcess: true,
      processStartedBeforeLock: true,
    };
    const requestFingerprint = "aa".repeat(8);
    const worker = row("request", {
      method: "orchestration.worker",
      operation: "worker_send",
      stage: "worker-control",
      decisionStage: "eligibility",
      outcome: "refused",
      reason: "session-open-elsewhere",
      durationMs: 10,
      requestFingerprint,
      lock: { ...lock, pid: 4321 },
    });
    const schedule = row("schedule-result", {
      agent: "devin",
      itemKind: "queue",
      itemFingerprint: "bb".repeat(8),
      requestFingerprint,
      attempt: 1,
      stage: "pre-send",
      result: "transient",
      paused: false,
      durationMs: 10,
      lock,
    });
    await writeFile(
      file!,
      ndjson(
        worker,
        ...Array.from({ length: 51 }, (_, i) => ({
          ...schedule,
          at: AT + i,
          text: "private prompt",
        })),
      ),
    );
    const report = await readRuntimeDiagnostics(directory);
    expect(report.trace.counts["schedule-result"]).toBe(51);
    expect(report.recentScheduleResults).toHaveLength(50);
    expect(report.recentScheduleResults[0]).toEqual({ ...schedule, at: AT + 50 });
    expect(report.recentFailures).toMatchObject([
      { decisionStage: "eligibility", requestFingerprint, lock },
    ]);
    expect(JSON.stringify(report)).not.toMatch(/private prompt|"pid"/);
  });

  it("exports only the allowlisted quit validation fields and bounds recent samples", async () => {
    const [file] = localRuntimeTracePaths(directory);
    await mkdir(path.dirname(file!), { recursive: true });
    const validation = row("claude-quit-validation", {
      stage: "before-write",
      check: "transcript-tail",
      outcome: "refused",
      requestFingerprint: "ab".repeat(8),
    });
    await writeFile(
      file!,
      ndjson(
        ...Array.from({ length: 51 }, (_, i) => ({
          ...validation,
          at: AT + i,
          path: "/private/example",
          token: "private-token",
          expected: "private-digest",
          observed: "private-text",
          sessionId: SESSION,
        })),
        { ...validation, check: "private-unknown-check" },
        { ...validation, stage: "private-unknown-stage" },
        { ...validation, outcome: "private-unknown-outcome" },
        { ...validation, at: AT + 51, requestFingerprint: "private-raw-request" },
      ),
    );
    const report = await readRuntimeDiagnostics(directory);
    expect(report.trace.counts).toMatchObject({ "claude-quit-validation": 52 });
    const sample = {
      stage: "before-write",
      check: "transcript-tail",
      outcome: "refused",
    };
    expect(report.recentClaudeQuitValidations).toEqual([
      { ...sample, at: AT + 51 },
      ...Array.from({ length: 49 }, (_, i) => ({
        ...sample,
        at: AT + 50 - i,
        requestFingerprint: "ab".repeat(8),
      })),
    ]);
    expect(JSON.stringify(report)).not.toContain("private-");
    expect(JSON.stringify(report)).not.toContain(SESSION);
  });

  it("exports fixed catalog dimensions and per-minute delays without storing identifiers", async () => {
    const [current, previous] = localRuntimeTracePaths(directory);
    await mkdir(path.dirname(current!), { recursive: true });
    const meta = {
      sessionId: "private-session",
      workspace: "/private/workspace",
      deviceId: "private-device",
    };
    const delay = row("event-loop-delay", { samples: 600, p50Ms: 1, p99Ms: 4, at: AT + 60_000 });
    await writeFile(
      current!,
      ndjson(
        row("catalog-read-stage", { stage: "git", durationMs: 10, ...meta }),
        row("catalog-read-stage", { stage: meta.sessionId, durationMs: 1 }),
        row("catalog-invalidation", { reason: "session-publish", mode: "full", count: 3, ...meta }),
        row("catalog-invalidation", { reason: "session-publish", mode: "reconcile", count: 2 }),
        row("catalog-invalidation", { reason: "session-publish", mode: meta.deviceId, count: 1 }),
        row("catalog-read", { caller: "remote", count: 4, ...meta }),
        row("catalog-read", { caller: meta.deviceId, count: 1 }),
        row("request", {
          method: RUNTIME_METHODS.sessionRequest,
          operation: "schedule-list",
          stage: "runtime-dispatch",
          outcome: "completed",
          durationMs: 6,
          ...meta,
        }),
        { ...delay, ...meta },
        row("event-loop-delay", { samples: 600, p50Ms: 5, p99Ms: 4 }),
      ),
    );
    await writeFile(
      previous!,
      ndjson(
        row("catalog-read-stage", { stage: "git", durationMs: 2 }),
        row("catalog-invalidation", { reason: "session-publish", mode: "full", count: 7 }),
        row("catalog-invalidation", { reason: "session-publish", mode: "reconcile", count: 11 }),
        row("catalog-read", { caller: "remote", count: 1 }),
      ),
    );

    const result = await readRuntimeDiagnostics(directory);
    expect(result.trace.catalog).toEqual({
      stages: [{ stage: "git", count: 2, totalDurationMs: 12, maxDurationMs: 10 }],
      invalidations: { full: { "session-publish": 10 }, reconcile: { "session-publish": 13 } },
      reads: { remote: 5 },
    });
    expect(result.trace.requests).toMatchObject([{ operation: "schedule-list", count: 1 }]);
    expect(result.recentEventLoopDelays).toEqual([delay]);
    expect(result.trace.ignoredLines).toBe(4);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("exports read deadlines and late settlement with fixed fields", async () => {
    const [current] = localRuntimeTracePaths(directory);
    await mkdir(path.dirname(current!), { recursive: true });
    const deadline = row("read-deadline", {
      method: RUNTIME_METHODS.storageChildren,
      phase: "released",
      durationMs: 30_000,
    });
    const late = { ...deadline, at: AT + 1, phase: "settled", durationMs: 31_000 };
    await writeFile(
      current!,
      ndjson({ ...deadline, path: "/private" }, late, { ...late, phase: "/private" }),
    );
    const result = await readRuntimeDiagnostics(directory);
    expect(result.recentReadDeadlines).toEqual([late, deadline]);
    expect(result.trace.counts["read-deadline"]).toBe(2);
    expect(result.trace.ignoredLines).toBe(1);
  });

  it("exports bounded slow, failed and recovered snapshot diagnostics with fixed fields", async () => {
    const [current] = localRuntimeTracePaths(directory);
    await mkdir(path.dirname(current!), { recursive: true });
    const slow = row("session-snapshot-read", {
      session: SESSION,
      phase: "slow",
      durationMs: 2_000,
      consecutiveFailures: 0,
    });
    const failed = {
      ...slow,
      at: AT + 1,
      phase: "failed",
      durationMs: 10_000,
      consecutiveFailures: 1,
      reason: REMOTE_ERROR_CODES.deadlineExceeded,
    };
    const recovered = {
      ...slow,
      at: AT + 2,
      phase: "recovered",
      durationMs: 20,
      consecutiveFailures: 1,
    };
    await writeFile(
      current!,
      ndjson(
        ...Array.from({ length: 51 }, (_, i) => ({ ...slow, at: AT - i })),
        { ...failed, sessionId: "private-session", path: "/private/path" },
        recovered,
        { ...failed, session: "private-session" },
      ),
    );
    const result = await readRuntimeDiagnostics(directory);
    expect(result.trace.counts["session-snapshot-read"]).toBe(53);
    expect(result.trace.ignoredLines).toBe(1);
    expect(result.recentSnapshotReads).toHaveLength(50);
    expect(result.recentSnapshotReads.slice(0, 3)).toEqual([recovered, failed, slow]);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("exports the latest Devin usage failures with only fixed stages and verified versions", async () => {
    const [current] = localRuntimeTracePaths(directory);
    await mkdir(path.dirname(current!), { recursive: true });
    const probe = row("devin-usage-probe", {
      stage: "no-quota-data",
      cliVersion: "3000.16.11",
    });
    const rows = Array.from({ length: 51 }, (_, index) => ({ ...probe, at: AT + index }));
    await writeFile(
      current!,
      ndjson(
        ...rows,
        { ...probe, at: AT + 51, account: "private-account", panel: "private-panel" },
        { ...probe, at: AT + 52, cliVersion: "private-account" },
        { ...probe, at: AT + 53, stage: "private-panel" },
      ),
    );
    const result = await readRuntimeDiagnostics(directory);
    expect(result.trace.counts["devin-usage-probe"]).toBe(53);
    expect(result.recentDevinUsageProbes).toHaveLength(50);
    expect(result.recentDevinUsageProbes.slice(0, 2)).toEqual([
      row("devin-usage-probe", { at: AT + 52, stage: "no-quota-data" }),
      { ...probe, at: AT + 51 },
    ]);
    expect(result.recentDevinUsageProbes.at(-1)?.at).toBe(AT + 3);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("counts push outcomes without passing through relay error text", async () => {
    const [current, previous] = localRuntimeTracePaths(directory);
    await mkdir(path.dirname(current!), { recursive: true });
    const start = { operation: "start", outcome: "refused", reason: "push_target_unavailable" };
    await writeFile(
      current!,
      ndjson(
        row("push", { ...start, count: 1, retryAt: AT + 1_000, session: "private session" }),
        row("push", {
          operation: "start",
          outcome: "skipped",
          count: 4,
          reason: "activity_cooldown",
        }),
        row("push", { operation: "update", outcome: "refused", count: 1, reason: "private error" }),
      ),
    );
    await writeFile(previous!, ndjson(row("push", { ...start, count: 1, retryAt: AT + 500 })));
    const result = await readRuntimeDiagnostics(directory);
    expect(result.trace.counts.push).toBe(4);
    expect(result.trace.push).toEqual(
      expect.arrayContaining([
        { ...start, count: 2, retryAt: AT + 1_000 },
        { operation: "start", outcome: "skipped", count: 4, reason: "activity_cooldown" },
        { operation: "update", outcome: "refused", count: 1, reason: "request_failed" },
      ]),
    );
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("exports shadow scope counts by operation, outcome, tier and fixed refusal", async () => {
    const [current, previous] = localRuntimeTracePaths(directory);
    const privateFields = {
      workspaceId: "private workspace",
      sessionId: "private session",
      pairingId: "private pairing",
      request: "private request",
      result: "private result",
    };
    const shadow = (operation: string, outcome: string, tier?: string, refusal?: string) =>
      row("session-scope-shadow", { operation, outcome, tier, refusal, ...privateFields });
    await mkdir(path.dirname(current!), { recursive: true });
    await writeFile(
      current!,
      ndjson(
        shadow("read-state", "match", "full"),
        shadow("read-state", "match", "lan"),
        shadow("live", "shadow-wider", "full"),
        shadow("capabilities", "current-wider", "allowlist", "alias"),
        shadow("events", "window", "allowlist"),
        shadow("events", "skipped", "lan"),
        shadow("private operation", "match"),
        shadow("read-state", "private outcome"),
      ),
    );
    await writeFile(
      previous!,
      ndjson(
        shadow("read-state", "match", "full"),
        shadow("session-image", "inconclusive"),
        shadow("events", "match", "private device", "private reason"),
      ),
    );

    const report = await readRuntimeDiagnostics(directory);
    expect(report.trace.counts["session-scope-shadow"]).toBe(9);
    expect(report.trace.ignoredLines).toBe(2);
    expect(report.trace.sessionScopeShadow).toHaveLength(8);
    expect(report.trace.sessionScopeShadow).toEqual(
      expect.arrayContaining([
        { operation: "read-state", outcome: "match", tier: "full", count: 2 },
        { operation: "read-state", outcome: "match", tier: "lan", count: 1 },
        { operation: "live", outcome: "shadow-wider", tier: "full", count: 1 },
        {
          operation: "capabilities",
          outcome: "current-wider",
          tier: "allowlist",
          refusal: "alias",
          count: 1,
        },
        { operation: "events", outcome: "window", tier: "allowlist", count: 1 },
        { operation: "events", outcome: "skipped", tier: "lan", count: 1 },
        { operation: "session-image", outcome: "inconclusive", count: 1 },
        { operation: "events", outcome: "match", count: 1 },
      ]),
    );
    expect(JSON.stringify(report)).not.toContain("private");
  });

  it("reads rotated traces, strips extraneous fields and omits incomplete lines", async () => {
    const [current, previous] = localRuntimeTracePaths(directory);
    const privatePath = "/private/project";
    const privatePrompt = "private user prompt";
    await mkdir(path.dirname(current!), { recursive: true });
    await writeFile(
      current!,
      ndjson(
        row("request", { ...context, durationMs: 42, path: privatePath }),
        row("stall", {
          at: AT + 2,
          durationMs: 2080,
          active: [{ ...context, prompt: privatePrompt }],
          activeCount: 1,
        }),
        row("sqlite", {
          database: "shared-store",
          operation: "begin-immediate",
          outcome: "busy",
          waitMs: 250,
          statement: privatePrompt,
        }),
        row("request", { method: privatePath, durationMs: 100 }),
      ) + '{"unfinished":',
    );
    await writeFile(
      previous!,
      ndjson(
        row("runtime", { state: "started" }),
        row("request", { ...context, durationMs: 2 }),
        row("stall", { durationMs: 2200, active: [], activeCount: 0 }),
        row("sqlite", {
          database: "shared-store",
          operation: "begin-immediate",
          outcome: "acquired",
          waitMs: 4,
        }),
        row("dropped", { count: 7 }),
      ),
    );
    const result = await readRuntimeDiagnostics(directory);
    expect(result.recentStalls).toHaveLength(2);
    expect(result.recentStalls[0]).toMatchObject({
      durationMs: 2080,
      active: [context],
    });
    expect(result.recentStalls[1]?.durationMs).toBe(2200);
    expect(result.trace).toMatchObject({
      filesRead: 2,
      counts: { runtime: 1, stall: 2, request: 2, sqlite: 2, dropped: 1 },
      ignoredLines: 1,
      droppedRecords: 7,
      oldestAt: AT,
      newestAt: AT + 2,
      requests: [
        {
          method: RUNTIME_METHODS.runtimeInfo,
          count: 2,
          totalDurationMs: 44,
          maxDurationMs: 42,
        },
      ],
      sqlite: [
        {
          database: "shared-store",
          count: 2,
          totalWaitMs: 254,
          maxWaitMs: 250,
          busy: 1,
          locked: 0,
        },
      ],
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(privatePath);
    expect(serialized).not.toContain(privatePrompt);
    expect(serialized).not.toContain(directory);
  });

  it("bounds stalls and skips oversized or non-regular files", async () => {
    const [current, previous, third] = localRuntimeTracePaths(directory);
    await mkdir(path.dirname(current!), { recursive: true });
    await writeFile(
      current!,
      ndjson(
        ...Array.from({ length: 60 }, (_, i) =>
          row("stall", { at: AT + i, durationMs: 2200, active: [], activeCount: 0 }),
        ),
      ),
    );
    await writeFile(previous!, Buffer.alloc(LOCAL_RUNTIME_TRACE_FILE_BYTES + 1, "a"));
    await mkdir(third!);
    const report = await readRuntimeDiagnostics(directory);
    expect(report.trace.filesRead).toBe(1);
    expect(report.trace.counts.stall).toBe(60);
    expect(report.recentStalls).toHaveLength(50);
    expect(report.recentStalls[0]?.at).toBe(AT + 59);
    expect(report.recentStalls.at(-1)?.at).toBe(AT + 10);
  });

  it("counts request outcomes by operation, stage and reason without exposing private data", async () => {
    const [current, previous] = localRuntimeTracePaths(directory);
    const method = RUNTIME_METHODS.sessionRequest;
    const send = { method, operation: "send", durationMs: 5 };
    const catalog = { method, operation: "catalog", durationMs: 7 };
    const refused = {
      ...send,
      stage: "host-admission",
      outcome: "refused",
      reason: REMOTE_ERROR_CODES.permissionDenied,
    };
    const secret = "private payload for account and request";
    await mkdir(path.dirname(current!), { recursive: true });
    await writeFile(
      current!,
      ndjson(
        row("request", { ...refused, at: AT + 9 }),
        row("request", {
          ...send,
          at: AT + 10,
          stage: "host-dispatch",
          outcome: "unknown",
          reason: REMOTE_ERROR_CODES.outcomeUnknown,
          session: SESSION,
          requestId: secret,
          account: secret,
          input: secret,
        }),
        row("request", {
          ...send,
          at: AT + 16,
          stage: "runtime-dispatch",
          outcome: "accepted",
        }),
        row("request", {
          ...catalog,
          at: AT + 5,
          stage: "host-dispatch",
          outcome: "failed",
          reason: REMOTE_ERROR_CODES.catalogReadTimeout,
        }),
        row("request", {
          ...catalog,
          at: AT + 17,
          stage: "runtime-dispatch",
          outcome: "completed",
        }),
        row("request", {
          ...catalog,
          at: AT + 15,
          stage: "host-response",
          outcome: "cancelled",
          reason: REMOTE_ERROR_CODES.historyRequestCancelled,
        }),
      ),
    );
    await writeFile(
      previous!,
      ndjson(
        row("request", { ...refused, at: AT + 11 }),
        row("request", {
          ...send,
          at: AT + 8,
          stage: "runtime-dispatch",
          outcome: "failed",
          reason: secret,
        }),
        row("request", {
          ...catalog,
          at: AT + 7,
          stage: "runtime-dispatch",
          outcome: "partial",
          reason: REMOTE_ERROR_CODES.catalogStale,
        }),
        row("request", { ...send, at: AT + 12 }),
        row("request", {
          ...send,
          at: AT + 4,
          stage: "host-admission",
          outcome: "refused",
          reason: REMOTE_ERROR_CODES.controlPreflightRejected,
        }),
      ),
    );

    const report = await readRuntimeDiagnostics(directory);
    expect(report.trace).toMatchObject({
      requests: [
        { method, operation: "send", count: 3, totalDurationMs: 15 },
        { method, operation: "catalog", count: 2, totalDurationMs: 14 },
      ],
      requestOutcomeGroups: 10,
      omittedRequestOutcomes: 0,
      unclassifiedRequests: 1,
      genericReasonRequests: 2,
      partialRequests: 1,
      requestOutcomes: expect.arrayContaining([
        {
          method,
          operation: "send",
          stage: "host-admission",
          outcome: "refused",
          reason: REMOTE_ERROR_CODES.permissionDenied,
          count: 2,
        },
        {
          method,
          operation: "send",
          stage: "runtime-dispatch",
          outcome: "failed",
          reason: REMOTE_ERROR_CODES.requestFailed,
          count: 1,
        },
        {
          method,
          operation: "catalog",
          stage: "host-response",
          outcome: "cancelled",
          reason: REMOTE_ERROR_CODES.historyRequestCancelled,
          count: 1,
        },
        { method, operation: "send", outcome: "unclassified", count: 1 },
      ]),
    });
    expect(report.recentFailures.map(({ at }) => at - AT)).toEqual([11, 10, 9, 8, 7, 5, 4]);
    expect(report.recentFailures[1]).toEqual({
      at: AT + 10,
      method,
      operation: "send",
      stage: "host-dispatch",
      outcome: "unknown",
      reason: REMOTE_ERROR_CODES.outcomeUnknown,
    });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(SESSION);
    expect(serialized).not.toContain(secret);
  });

  it("keeps only the 50 most recent failures even when file order differs from time order", async () => {
    const [current, previous] = localRuntimeTracePaths(directory);
    const failures = (offset: number) =>
      Array.from({ length: 55 }, (_, i) =>
        row("request", {
          at: AT + offset + i,
          method: RUNTIME_METHODS.sessionRequest,
          operation: "send",
          durationMs: 10,
          stage: "runtime-dispatch",
          outcome: "refused",
          reason: REMOTE_ERROR_CODES.permissionDenied,
        }),
      );
    await mkdir(path.dirname(current!), { recursive: true });
    await writeFile(current!, ndjson(...failures(0)));
    await writeFile(previous!, ndjson(...failures(100).reverse()));

    const report = await readRuntimeDiagnostics(directory);
    expect(report.recentFailures.map(({ at }) => at - AT)).toEqual(
      Array.from({ length: 50 }, (_, i) => 154 - i),
    );
    expect(report.trace.requestOutcomes).toMatchObject([{ count: 110 }]);
  });

  it("exports recent delegation pauses with fixed reasons and aliased devices only", async () => {
    const [current, previous] = localRuntimeTracePaths(directory);
    const privateId = "12345678-90ab-4cde-8f01-234567890abc";
    const secret = "synthetic-pairing-token";
    const fields = {
      reason: "authorization-changed",
      source: "access-downgraded",
      device: "0192a3b4c5d6e7f8",
      token: secret,
      deviceId: privateId,
    };
    await mkdir(path.dirname(current!), { recursive: true });
    await writeFile(
      current!,
      ndjson(
        ...Array.from({ length: 52 }, (_, index) =>
          row("delegation-pause", { ...fields, at: AT + index }),
        ),
        row("delegation-pause", { ...fields, device: privateId }),
        row("delegation-pause", { ...fields, source: secret }),
        row("delegation-pause", { ...fields, reason: secret }),
      ),
    );
    await writeFile(
      previous!,
      ndjson(row("delegation-pause", { ...fields, at: AT + 60, device: "local-owner" })),
    );

    const report = await readRuntimeDiagnostics(directory);
    expect(report.trace.counts["delegation-pause"]).toBe(53);
    expect(report.trace.ignoredLines).toBe(3);
    expect(report.recentDelegationPauses).toHaveLength(50);
    expect(report.recentDelegationPauses[0]).toEqual({
      v: 1,
      at: AT + 60,
      kind: "delegation-pause",
      reason: "authorization-changed",
      source: "access-downgraded",
      device: "local-owner",
    });
    expect(report.recentDelegationPauses.at(-1)?.at).toBe(AT + 3);
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(JSON.stringify(report)).not.toContain(privateId);
  });

  it("exports a bounded control timeline with only the short fingerprint and allowlisted metadata", async () => {
    const [current, previous] = localRuntimeTracePaths(directory);
    await mkdir(path.dirname(current!), { recursive: true });
    const requestFingerprint = "7da27114edc50cde";
    const receipt = { stage: "receipt", requestFingerprint, state: "missing" };
    const privateId = "12345678-90ab-4cde-8f01-234567890abc";
    await writeFile(
      current!,
      ndjson(
        ...Array.from({ length: 52 }, (_, index) =>
          row("control-delivery", { ...receipt, at: AT + index, requestId: privateId }),
        ),
        row("control-delivery", { ...receipt, requestFingerprint: privateId }),
      ),
    );
    const result = row("control-delivery", {
      ...receipt,
      at: AT + 60,
      state: "not-dispatched",
      transport: "relay",
    });
    await writeFile(
      previous!,
      ndjson({ ...result, leaseId: privateId, remoteAddress: "192.0.2.1" }),
    );

    const report = await readRuntimeDiagnostics(directory);
    expect(report.trace.counts["control-delivery"]).toBe(53);
    expect(report.trace.ignoredLines).toBe(1);
    expect(report.recentControlDelivery).toHaveLength(50);
    expect(report.recentControlDelivery[0]).toEqual(result);
    expect(report.recentControlDelivery.at(-1)?.at).toBe(AT + 3);
    expect(JSON.stringify(report)).not.toContain(privateId);
    expect(JSON.stringify(report)).not.toContain("192.0.2.1");
  });

  it("bounds the reported groups and counts the requests omitted from their breakdown", async () => {
    const [current] = localRuntimeTracePaths(directory);
    const reasons = [
      REMOTE_ERROR_CODES.requestFailed,
      ...Object.values(REMOTE_ERROR_CODES)
        .filter((code) => code !== REMOTE_ERROR_CODES.requestFailed)
        .slice(0, 130),
    ];
    await mkdir(path.dirname(current!), { recursive: true });
    await writeFile(
      current!,
      ndjson(
        ...reasons.map((reason) =>
          row("request", {
            method: RUNTIME_METHODS.sessionRequest,
            operation: "send",
            durationMs: 1,
            stage: "runtime-dispatch",
            outcome: "refused",
            reason,
          }),
        ),
      ),
    );
    const { trace } = await readRuntimeDiagnostics(directory);
    expect(trace.requestOutcomes).toHaveLength(128);
    expect(trace.requestOutcomeGroups).toBe(131);
    expect(trace.omittedRequestOutcomes).toBe(3);
    expect(trace.genericReasonRequests).toBeGreaterThanOrEqual(1);
    expect(trace.requestOutcomes).toContainEqual(
      expect.objectContaining({ reason: REMOTE_ERROR_CODES.requestFailed, count: 1 }),
    );
  });

  it.skipIf(process.platform === "win32")("never reads traces through symlinks", async () => {
    const [current] = localRuntimeTracePaths(directory);
    const diagnosticDir = path.dirname(current!);
    const unrelated = path.join(directory, "unrelated");
    await mkdir(unrelated, { recursive: true });
    const privateFile = path.join(unrelated, path.basename(current!));
    await writeFile(privateFile, ndjson(row("runtime", { state: "started" })));
    await symlink(unrelated, diagnosticDir, "dir");
    expect((await readRuntimeDiagnostics(directory)).trace.filesRead).toBe(0);
    await rm(diagnosticDir);
    await mkdir(diagnosticDir);
    await symlink(privateFile, current!);
    expect((await readRuntimeDiagnostics(directory)).trace.filesRead).toBe(0);
  });
});
