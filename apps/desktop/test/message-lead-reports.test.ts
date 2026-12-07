import { controlRequestFingerprint } from "../../../packages/backend/src/control-delivery-trace";
import * as runtimeActivity from "../../../packages/backend/src/local-runtime-activity";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rememberWorkerReport } from "../../../packages/backend/src/worker-report-ledger";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  LeadReportNotDispatched,
  MessageLeadReports,
} from "../../../packages/backend/src/message-lead-reports";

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
          queue.push({ id: "queued-1", clientUserMessageId: value.requestId });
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

  it("queues a briefing independently of the waiting and later report batches", async () => {
    const calls: Record<string, unknown>[] = [];
    const queue: Record<string, unknown>[] = [];
    const reports = new MessageLeadReports({
      live: async () => ({ status: "running" }),
      control: async (value) => {
        calls.push(value);
        if (value.operation === "queue-add")
          queue.push({ id: String(queue.length), clientUserMessageId: value.requestId });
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
      queue: async () => null,
    });
    await expect(reports.send("lead", "phone", "report")).rejects.toThrow("codex-owner-busy");
  });

  it.each(["codex-owner-busy", "codex-waiting-for-owner"])(
    "records the provider's original %s refusal before report settlement",
    async (reason) => {
      const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
      const control = vi.fn(async (_value: Record<string, unknown>) => ({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason,
      }));
      const reports = new MessageLeadReports({
        live: async () => ({ status: "idle", runtimeBootId: "boot", revision: 1 }),
        control,
        queue: async () => null,
      });
      try {
        await expect(reports.send("lead", "phone", "private report")).rejects.toBeInstanceOf(
          LeadReportNotDispatched,
        );
        expect(trace).toHaveBeenCalledWith({
          kind: "request",
          method: "orchestration.report",
          operation: "send",
          stage: "report-delivery",
          durationMs: expect.any(Number),
          outcome: "refused",
          reason,
          requestFingerprint: controlRequestFingerprint(control.mock.calls[0]?.[0].requestId),
        });
      } finally {
        trace.mockRestore();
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
      queue: async () => null,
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
      control: async ({ operation, requestId }) => {
        operations.push(operation);
        if (operations.length === 1) return { accepted: false, controlOutcome: "not-dispatched" };
        if (operation === "queue-add") {
          queue.push({ id: "queued-1", clientUserMessageId: requestId });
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
      queue: async () => null,
    });
    await expect(
      reports.send("lead", "phone", "quit report", () => authorized),
    ).rejects.toBeInstanceOf(LeadReportNotDispatched);
    expect(control).not.toHaveBeenCalled();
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
      const reports = new MessageLeadReports({ live, receipt, control, queue: async () => null });
      await expect(reports.send("lead", "phone", "once", undefined, reportId)).rejects.toThrow(
        "response lost",
      );
      expect(control).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ operation, requestId: reportId }),
      );

      const recovered = new MessageLeadReports({ live, control, queue: async () => null, receipt });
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
      queue: async () => ({ data: [{ id: "queued-1", clientUserMessageId: first }] }),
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
      queue: async () => null,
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
});
