import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { controlRequestFingerprint } from "../../../packages/backend/src/control-delivery-trace";
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import { localRuntimeTracePaths } from "../../../packages/backend/src/local-runtime-trace";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rememberWorkerReport } from "../../../packages/backend/src/worker-report-ledger";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  LeadReportNotDispatched,
  LeadReportUsageLimit,
  MessageLeadReports,
} from "../../../packages/backend/src/message-lead-reports";
import { reportFailure } from "../../../packages/backend/src/report-delivery";
import {
  leadReportAttemptId,
  leadReportDispatchOptions,
  leadReportWithdrawalId,
} from "../../../packages/backend/src/orchestration/lead-report-identities";

describe("a Codex Project Agent's reports", () => {
  it("go at once when it is idle, queue while it works, and join a report still queued", async () => {
    const calls: Array<Record<string, unknown>> = [];
    let status = "idle";
    const queue: Array<Record<string, unknown>> = [];
    const reports = new MessageLeadReports({
      live: async () => ({ status, runtimeBootId: "boot", revision: 7 }),
      control: async (value) => {
        calls.push(value);
        if (value.operation === "queue-add")
          queue.push({ id: "queued-1", clientUserMessageId: value.requestId, input: value.text });
        return { accepted: true };
      },
      queue: async () => ({ data: queue }),
    });
    expect(await reports.send("lead", "phone", "one")).toBe(false);
    expect(calls.at(-1)).toMatchObject({
      operation: "send",
      sessionId: "lead",
      deviceId: "phone",
      runtimeBootId: "boot",
      expectedRevision: 7,
      experimentalEnabled: true,
      text: "one",
    });
    status = "running";
    expect(await reports.send("lead", "phone", "two")).toBe(false);
    expect(calls.at(-1)).toMatchObject({ operation: "queue-add", text: "two" });
    expect(await reports.send("lead", "phone", "three")).toBe(true);
    expect(calls.at(-1)).toMatchObject({
      operation: "queue-update",
      queuedSubmissionId: "queued-1",
      text: "two\n\nthree",
    });
    // Its turn began meanwhile: the next report is queued anew.
    queue.length = 0;
    expect(await reports.send("lead", "phone", "four")).toBe(false);
    expect(calls.at(-1)).toMatchObject({ operation: "queue-add", text: "four" });
  });

  it.each([
    ["ordinary completion", "quota notice"],
    ["quota notice", "ordinary completion"],
  ])("queues %s and %s as separate entries", async (first, second) => {
    const dataDir = mkdtempSync(join(tmpdir(), "agentkib-quota-report-"));
    try {
      const reportId = randomUUID();
      const lead = { sessionId: "lead", createdAt: "2026-12-15T00:00:00Z" };
      const queue: Record<string, unknown>[] = [];
      const control = vi.fn(async ({ operation, requestId, text }) => {
        if (operation === "queue-add")
          queue.push({ id: String(queue.length), clientUserMessageId: requestId, input: text });
        return { accepted: true };
      });
      const reports = new MessageLeadReports({
        live: async () => ({ status: "running", executionMode: "codex-managed" }),
        control,
        queue: async () => ({ data: queue }),
        receipt: () => ({ found: false }),
      });
      const options = leadReportDispatchOptions(dataDir, lead, {
        reportId,
        text: "quota notice",
        parts: [
          {
            text: "quota notice",
            meta: {
              kind: "usage-limit",
              workerSessionId: "worker-session",
              workerName: "Example",
              agent: "codex",
              occurredAt: lead.createdAt,
              requiresUser: false,
            },
          },
        ],
      })[0];
      for (const text of [first, second])
        await reports.send(
          lead.sessionId,
          "phone",
          text,
          undefined,
          undefined,
          text === "quota notice" ? options : undefined,
        );
      expect(control.mock.calls.map(([command]) => command.operation)).toEqual([
        "queue-add",
        "queue-add",
      ]);
      expect(queue.map(({ input }) => input)).toEqual([first, second]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    { status: "idle", queue: { data: [{ id: "user" }] } },
    { status: "idle", queue: { data: [], paused: true } },
    { status: "idle", queue: { data: [], requiresResume: true } },
    { status: "idle", queue: { data: [], complete: false } },
    { status: "idle", queue: null },
    { status: "waiting-approval", queue: { data: [] } },
    { status: "stopping", queue: { data: [] } },
  ])(
    "appends a report to the queue with status $status and view $queue",
    async ({ status, queue }) => {
      const control = vi.fn(async () => ({ accepted: true }));
      const reports = new MessageLeadReports({
        live: async () => ({ status }),
        queue: async () => queue,
        control,
      });
      await reports.send("lead", "phone", "later report");
      expect(control).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ operation: "queue-add", text: "later report" }),
      );
    },
  );

  it.each(["later message", "edited report", "claimed report", "partial queue"])(
    "keeps an earlier report intact with a changed queue (%s)",
    async (change) => {
      const queue: Record<string, unknown>[] = [];
      let complete = true;
      const control = vi.fn(async (value: Record<string, unknown>) => {
        if (value.operation === "queue-add") {
          queue.push({
            id: String(queue.length),
            clientUserMessageId: value.requestId,
            input: value.text,
            status: "pending",
          });
        }
        return { accepted: true };
      });
      const reports = new MessageLeadReports({
        live: async () => ({ status: "running" }),
        queue: async () => ({ data: queue, complete }),
        control,
      });
      await reports.send("lead", "phone", "first report");
      if (change === "later message") queue.push({ id: "later", input: "user message" });
      if (change === "edited report") queue[0]!.input = "user edit";
      if (change === "claimed report") queue[0]!.status = "claimed";
      if (change === "partial queue") complete = false;
      await expect(reports.send("lead", "phone", "next report")).resolves.toBe(false);
      expect(control.mock.calls.map(([command]) => command.operation)).toEqual([
        "queue-add",
        "queue-add",
      ]);
      expect(queue.at(-1)?.input).toBe("next report");
    },
  );

  it.each(["send", "queue-update"] as const)(
    "appends exactly once after the provider refuses a raced %s",
    async (racedOperation) => {
      const reportId = randomUUID();
      const queue: Record<string, unknown>[] = [];
      const receipts = new Map<
        string,
        {
          found: boolean;
          sessionId: string;
          status: string;
          operation: unknown;
          ack: Record<string, unknown>;
        }
      >();
      const control = vi.fn(async (command: Record<string, unknown>) => {
        const { operation, requestId, text } = command;
        const refused = operation === racedOperation;
        if (refused) queue.push({ id: "user", input: "user arrived" });
        else queue.push({ id: String(queue.length), clientUserMessageId: requestId, input: text });
        const status = refused ? "not-dispatched" : "accepted";
        const ack = {
          accepted: !refused,
          controlOutcome: status,
          reason: refused
            ? operation === "send"
              ? REMOTE_ERROR_CODES.sessionBusy
              : REMOTE_ERROR_CODES.queueItemUnavailableDetail
            : undefined,
        };
        receipts.set(String(requestId), { found: true, sessionId: "lead", status, operation, ack });
        return ack;
      });
      const reports = new MessageLeadReports({
        live: async () => ({ status: racedOperation === "send" ? "idle" : "running" }),
        receipt: (id) => receipts.get(id) ?? { found: false },
        control,
        queue: async () => ({ data: queue }),
      });
      if (racedOperation === "queue-update") await reports.send("lead", "phone", "earlier report");
      await expect(reports.send("lead", "phone", "next report", undefined, reportId)).resolves.toBe(
        false,
      );
      await expect(reports.send("lead", "phone", "next report", undefined, reportId)).resolves.toBe(
        false,
      );
      expect(queue.slice(-2).map(({ input }) => input)).toEqual(["user arrived", "next report"]);
      expect(control.mock.calls.slice(-2).map(([command]) => command)).toMatchObject([
        { operation: racedOperation, requestId: reportId },
        { operation: "queue-add", requestId: leadReportAttemptId(reportId, 1) },
      ]);
      expect(control).toHaveBeenCalledTimes(racedOperation === "send" ? 2 : 3);
    },
  );

  it("queues a briefing independently of the waiting and later report batches", async () => {
    const calls: Record<string, unknown>[] = [];
    const queue: Record<string, unknown>[] = [];
    const reports = new MessageLeadReports({
      live: async () => ({ status: "running" }),
      control: async (value) => {
        calls.push(value);
        if (value.operation === "queue-add")
          queue.push({
            id: String(queue.length),
            clientUserMessageId: value.requestId,
            input: value.text,
          });
        return { accepted: true };
      },
      queue: async () => ({ data: queue }),
    });
    await reports.send("lead", "phone", "waiting");
    await reports.send("lead", "phone", "briefing", undefined, undefined, { independent: true });
    await reports.send("lead", "phone", "one");
    await reports.send("lead", "phone", "two");
    expect(calls).toMatchObject([
      { operation: "queue-add", text: "waiting" },
      { operation: "queue-add", text: "briefing" },
      { operation: "queue-add", text: "one" },
      { operation: "queue-update", queuedSubmissionId: "2", text: "one\n\ntwo" },
    ]);
  });

  it("withdraws an original merged batch by native request and replays the deletion receipt", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "agentkib-message-lead-transfer-"));
    try {
      const sessionId = "lead";
      const deviceId = "device";
      const queue: Record<string, unknown>[] = [];
      const receipts = new Map<
        string,
        { found: true; status: string; sessionId: string; operation: unknown }
      >();
      const controls = {
        dataDir: () => dataDir,
        receipt: (id: string) => receipts.get(id) ?? { found: false },
        live: async () => ({ status: "running", revision: 4, runtimeBootId: "boot" }),
        queue: async () => ({ data: queue }),
        control: vi.fn(async (command: Record<string, unknown>) => {
          const { operation, requestId, text } = command;
          if (operation === "queue-add") {
            queue.push({
              id: "queued",
              status: "pending",
              clientUserMessageId: requestId,
              input: text,
            });
          } else if (operation === "queue-update") {
            queue[0]!.input = text;
          } else {
            expect(command).toMatchObject({
              operation: "queue-delete",
              sessionId,
              deviceId,
              queuedSubmissionId: "queued",
              expectedRevision: 4,
              runtimeBootId: "boot",
            });
            queue.splice(0);
          }
          receipts.set(String(requestId), {
            found: true,
            status: "accepted",
            sessionId,
            operation,
          });
          return { accepted: true };
        }),
      };
      const reports = new MessageLeadReports(controls);
      const first = randomUUID();
      const second = randomUUID();
      const derived = randomUUID();
      for (const [reportId, text] of [
        [first, "First"],
        [second, "Second"],
      ] as const)
        rememberWorkerReport(dataDir, sessionId, { reportId, text, kind: "lead-briefing" });
      await reports.send(sessionId, deviceId, "First", undefined, first, { requestId: derived });
      await reports.send(sessionId, deviceId, "Second", undefined, second);
      const [batch] = await reports.transferQueued(sessionId);
      expect(batch).toMatchObject({ id: first, mergedIds: [second], text: "First\n\nSecond" });
      const target = { sessionId, requestId: derived };
      expect(
        await reports.checkTransferredReport(target, first, deviceId, true, {
          ...batch!,
          text: "Stale",
        }),
      ).toBe("unknown");
      expect(controls.control).toHaveBeenCalledTimes(2);
      expect(await reports.checkTransferredReport(target, first, deviceId, true, batch!)).toBe(
        "clear",
      );
      const reopened = new MessageLeadReports(controls);
      expect(await reopened.checkTransferredReport(target, first, deviceId, true, batch!)).toBe(
        "clear",
      );
      expect(controls.control).toHaveBeenCalledTimes(3);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("throw what refused them, so delegation pauses with the report held", async () => {
    const reports = new MessageLeadReports({
      live: async () => ({ status: "idle", runtimeBootId: "boot", revision: 1 }),
      control: async () => ({ accepted: false, error: "codex-owner-busy" }),
      queue: async () => ({ data: [] }),
    });
    await expect(reports.send("lead", "phone", "report")).rejects.toThrow("codex-owner-busy");
  });

  it.each(["codex-owner-busy", "codex-waiting-for-owner"])(
    "keeps the original %s refusal in the report delivery trace",
    async (reason) => {
      const dataDir = mkdtempSync(join(tmpdir(), "agentkib-report-delivery-trace-"));
      const diagnostics = startLocalRuntimeDiagnostics(dataDir);
      const control = vi.fn(async (_value: Record<string, unknown>) => ({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason,
      }));
      const reports = new MessageLeadReports({
        live: async () => ({ status: "idle", runtimeBootId: "boot", revision: 1 }),
        control,
        queue: async () => ({ data: [] }),
      });
      try {
        await expect(reports.send("lead", "phone", "private report")).rejects.toMatchObject({
          message: "session-open-elsewhere",
        });
        await diagnostics.close();
        const [file] = localRuntimeTracePaths(dataDir);
        const contents = readFileSync(file!, "utf8");
        const rows = contents
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(rows.filter((row) => row.stage === "report-delivery")).toEqual([
          {
            v: 1,
            at: expect.any(Number),
            kind: "request",
            method: "orchestration.report",
            operation: "send",
            stage: "report-delivery",
            durationMs: expect.any(Number),
            outcome: "refused",
            reason,
            requestFingerprint: controlRequestFingerprint(control.mock.calls[0]?.[0].requestId),
          },
        ]);
        expect(contents).not.toContain("private report");
      } finally {
        await diagnostics.close();
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
  );

  it("reads a fresh control revision for concurrent reports to the same lead", async () => {
    let revision = 1;
    const calls: Array<Record<string, unknown>> = [];
    const reports = new MessageLeadReports({
      live: async () => ({ status: revision === 1 ? "idle" : "running", revision }),
      control: async (value) => {
        if (value.expectedRevision !== revision)
          return { accepted: false, reason: "stale-revision" };
        calls.push(value);
        revision++;
        return { accepted: true };
      },
      queue: async () => ({ data: [] }),
    });
    await expect(
      Promise.all([
        reports.send("lead", "phone", "Worker completed"),
        reports.send("lead", "phone", "Worker continued after quit"),
      ]),
    ).resolves.toEqual([false, false]);
    expect(calls).toMatchObject([
      { operation: "send", expectedRevision: 1, text: "Worker completed" },
      { operation: "queue-add", expectedRevision: 2, text: "Worker continued after quit" },
    ]);
  });

  it("distinguishes a definite refusal from an unknown queue update", async () => {
    const queue: Array<Record<string, unknown>> = [];
    const operations: unknown[] = [];
    let liveUnavailable = true;
    const reports = new MessageLeadReports({
      live: async () => {
        if (liveUnavailable) throw new Error("not ready");
        return { status: "running" };
      },
      control: async ({ operation, requestId, text }) => {
        operations.push(operation);
        if (operations.length === 1) return { accepted: false, controlOutcome: "not-dispatched" };
        if (operation === "queue-add") {
          queue.push({ id: "queued-1", clientUserMessageId: requestId, input: text });
          return { accepted: true };
        }
        return { accepted: false, controlOutcome: "unknown", reason: "outcome_unknown" };
      },
      queue: async () => ({ data: queue }),
    });
    await expect(reports.send("lead", "phone", "one")).rejects.toBeInstanceOf(
      LeadReportNotDispatched,
    );
    expect(operations).toEqual([]);
    liveUnavailable = false;
    await expect(reports.send("lead", "phone", "one")).rejects.toBeInstanceOf(
      LeadReportNotDispatched,
    );
    await expect(reports.send("lead", "phone", "one")).resolves.toBe(false);
    await expect(reports.send("lead", "phone", "two")).rejects.toThrow("outcome_unknown");
    expect(operations).toEqual(["queue-add", "queue-add", "queue-update"]);
  });

  it("rechecks authorization after reading live and before handing off a report", async () => {
    let authorized = true;
    const control = vi.fn(async () => ({ accepted: true }));
    const reports = new MessageLeadReports({
      live: async () => {
        authorized = false;
        return { status: "idle" };
      },
      control,
      queue: async () => ({ data: [] }),
    });
    await expect(
      reports.send("lead", "phone", "quit report", () => authorized),
    ).rejects.toBeInstanceOf(LeadReportNotDispatched);
    expect(control).not.toHaveBeenCalled();
  });

  it.each(["codex-waiting-for-owner", "codex-owner-busy", "session-open-elsewhere"])(
    "recognizes %s as occupancy only on a definite refusal",
    async (reason) => {
      let controlOutcome = "unknown";
      const reports = new MessageLeadReports({
        live: async () => ({ status: "idle" }),
        queue: async () => ({ data: [] }),
        control: async () => ({ accepted: false, controlOutcome, reason }),
      });
      const send = () => reports.send("lead", "device", "report", () => true);
      const unknown = await send().catch((error: unknown) => error);
      expect(unknown).not.toBeInstanceOf(LeadReportNotDispatched);
      expect(reportFailure(unknown)).toMatchObject({ code: "outcome-unknown" });
      controlOutcome = "not-dispatched";
      const failure = await send().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(LeadReportNotDispatched);
      expect(reportFailure(failure)).toMatchObject({ code: "session-open-elsewhere" });
    },
  );

  it("preserves the original usage hold when it starts at the native report boundary", async () => {
    const hold = new LeadReportUsageLimit("usage-limit", "user");
    const canSend = vi
      .fn(() => true)
      .mockImplementationOnce(() => true)
      .mockImplementation(() => {
        throw hold;
      });
    const native = vi.fn();
    const reports = new MessageLeadReports({
      live: async () => ({ status: "idle" }),
      queue: async () => ({ data: [] }),
      control: async (_value, report?: { beforeDispatch(): void }) => {
        try {
          report?.beforeDispatch();
        } catch {
          return { accepted: false, controlOutcome: "not-dispatched", reason: "request-failed" };
        }
        native();
        return { accepted: true };
      },
    });
    const delivery = reports.send("lead", "device", "held report", canSend);
    await expect(delivery).rejects.toBe(hold);
    expect(native).not.toHaveBeenCalled();
    expect(reportFailure(hold)).toEqual({
      phase: "availability",
      code: "usage-limit",
      resumeWhen: "user",
    });
  });

  it("retains an unknown receipt and attempt when report authorization failed at the boundary", async () => {
    const reportId = randomUUID();
    let unknown = false;
    const canSend = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const receipt = vi.fn((id: string) =>
      unknown && id === reportId
        ? {
            found: true,
            operation: "send",
            sessionId: "lead",
            status: "unknown",
            ack: { controlOutcome: "unknown" },
          }
        : { found: false },
    );
    const control = vi.fn(async (_value, report?: { beforeDispatch(): void }) => {
      try {
        report?.beforeDispatch();
      } catch {
        // The provider cannot prove that an already-ambiguous command did not write.
        unknown = true;
        return {
          accepted: false,
          controlOutcome: "unknown",
          reason: "control-outcome-unconfirmed",
        };
      }
      return { accepted: true };
    });
    const reports = new MessageLeadReports({
      live: async () => ({ status: "idle" }),
      queue: async () => ({ data: [] }),
      control,
      receipt,
    });
    for (const text of ["original report", "same report attempt"]) {
      const pending = reports.send("lead", "device", text, canSend, reportId);
      await expect(pending).rejects.not.toBeInstanceOf(LeadReportNotDispatched);
      await expect(pending).rejects.toMatchObject({ message: "control-outcome-unconfirmed" });
    }
    expect(control).toHaveBeenCalledOnce();
    expect(receipt.mock.calls.map(([id]) => id)).toEqual([reportId, reportId]);
    expect(canSend).toHaveBeenCalledTimes(2);
  });

  it.each(["send", "queue-add"])(
    "reconciles a committed %s after a lost response and a restart",
    async (operation) => {
      const reportId = randomUUID();
      const live = vi.fn(async () => ({ status: operation === "send" ? "idle" : "running" }));
      let committed = false;
      const receipt = (id: string) => ({
        found: committed && id === reportId,
        sessionId: "lead",
        status: "accepted",
        operation,
      });
      const control = vi.fn(async () => {
        committed = true;
        throw new Error("response lost");
      });
      const reports = new MessageLeadReports({
        live,
        receipt,
        control,
        queue: async () => ({ data: [] }),
      });
      await expect(reports.send("lead", "phone", "once", undefined, reportId)).rejects.toThrow(
        "response lost",
      );
      expect(control).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ operation, requestId: reportId }),
      );

      const recovered = new MessageLeadReports({
        live,
        control,
        queue: async () => ({ data: [] }),
        receipt,
      });
      await expect(recovered.send("lead", "phone", "once", undefined, reportId)).resolves.toBe(
        false,
      );
      expect(live).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledTimes(1);
    },
  );

  it("recognizes a merged report after a lost response without appending it again", async () => {
    const first = randomUUID();
    const second = randomUUID();
    const receipts = new Map<
      string,
      { found: true; sessionId: string; status: string; operation: unknown }
    >();
    const control = vi.fn(async (value: Record<string, unknown>) => {
      receipts.set(String(value.requestId), {
        found: true,
        sessionId: "lead",
        status: "accepted",
        operation: value.operation,
      });
      if (value.operation === "queue-update") throw new Error("response lost");
      return { accepted: true };
    });
    const reports = new MessageLeadReports({
      live: async () => ({ status: "running" }),
      control,
      queue: async () => ({ data: [{ id: "queued-1", clientUserMessageId: first, input: "one" }] }),
      receipt: (id) => receipts.get(id) ?? { found: false },
    });
    await expect(reports.send("lead", "phone", "one", undefined, first)).resolves.toBe(false);
    await expect(reports.send("lead", "phone", "two", undefined, second)).rejects.toThrow(
      "response lost",
    );
    await expect(reports.send("lead", "phone", "two", undefined, second)).resolves.toBe(true);
    expect(control).toHaveBeenCalledTimes(2);
    expect(control.mock.calls[1]?.[0]).toMatchObject({
      operation: "queue-update",
      requestId: second,
      text: "one\n\ntwo",
    });
  });

  it("uses a new deterministic command only after a durable definite refusal", async () => {
    const reportId = randomUUID();
    let status = "unknown";
    const control = vi.fn(async (_value: Record<string, unknown>) => ({ accepted: true }));
    const controls = {
      live: async () => ({ status: "idle" }),
      control,
      queue: async () => ({ data: [] }),
      receipt: (id: string) => ({
        found: id === reportId,
        sessionId: "lead",
        operation: "send",
        status,
        ack: { controlOutcome: status },
      }),
    };
    const reports = new MessageLeadReports(controls);
    await expect(reports.send("lead", "phone", "once", undefined, reportId)).rejects.toThrow(
      "control-outcome-unconfirmed",
    );
    expect(control).not.toHaveBeenCalled();
    status = "not-dispatched";
    await expect(reports.send("lead", "phone", "once", undefined, reportId)).resolves.toBe(false);
    const next = control.mock.calls[0]?.[0].requestId;
    expect(next).toMatch(/^[a-f0-9-]{36}$/);
    expect(next).not.toBe(reportId);
    const restarted = new MessageLeadReports({
      ...controls,
      receipt: (id) =>
        id === next
          ? {
              ...controls.receipt(id),
              found: true,
              status: "accepted",
              ack: { accepted: true, controlOutcome: "accepted" },
            }
          : controls.receipt(id),
    });
    await expect(restarted.send("lead", "phone", "once", undefined, reportId)).resolves.toBe(false);
    expect(control).toHaveBeenCalledTimes(1);
  });

  it.each(["missing row", "removal acknowledged without cancellation proof"])(
    "retains the report and original attempt after %s",
    async (failure) => {
      const reportId = randomUUID();
      const receipt = vi.fn((_requestId: string) => ({
        found: true,
        sessionId: "lead",
        operation: "send",
        status: "accepted",
        ack: { accepted: true, completed: false, status: "waiting-for-owner" },
      }));
      const control = vi.fn(async (_request: Record<string, unknown>) => {
        if (failure === "missing row") throw new Error("queue-item-not-found");
        return { accepted: true, completed: true };
      });
      const reports = new MessageLeadReports({
        live: async () => ({ status: "idle", runtimeBootId: "boot", revision: 7 }),
        control,
        queue: async () => ({ data: [] }),
        receipt,
      });

      for (const _attempt of [0, 1]) {
        const result = reports.send("lead", "desktop-local", "Held report", () => true, reportId);
        await expect(result).rejects.not.toBeInstanceOf(LeadReportNotDispatched);
        await expect(result).rejects.toThrow("control-outcome-unconfirmed");
      }
      expect(control).toHaveBeenCalledTimes(2);
      for (const call of control.mock.calls)
        expect(call[0]).toMatchObject({
          operation: "queue-delete",
          ownerWaitOnly: true,
          queuedSubmissionId: reportId,
          requestId: leadReportWithdrawalId(reportId),
        });
      expect(receipt.mock.calls.map(([id]) => id)).toEqual(
        Array.from({ length: failure === "missing row" ? 2 : 4 }, () => reportId),
      );
    },
  );

  it("does not settle a report from an owner-wait acknowledgement returned by the control", async () => {
    const reportId = randomUUID();
    const control = vi.fn(async () => ({
      accepted: true,
      completed: false,
      status: "waiting-for-owner",
    }));
    const reports = new MessageLeadReports({
      live: async () => ({ status: "idle" }),
      control,
      queue: async () => ({ data: [] }),
      receipt: () => ({ found: false }),
    });
    await expect(
      reports.send("lead", "desktop-local", "Held report", () => true, reportId),
    ).rejects.toThrow("control-outcome-unconfirmed");
    expect(control).toHaveBeenCalledOnce();
  });
});
