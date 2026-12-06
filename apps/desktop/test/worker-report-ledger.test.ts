import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodexLeadTurns } from "../../../packages/backend/src/lead-turn-origin";
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import { localRuntimeTracePaths } from "../../../packages/backend/src/local-runtime-trace";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import { MessageLeadReports } from "../../../packages/backend/src/message-lead-reports";
import {
  bindWorkerReportMessage,
  projectWorkerReports,
  readWorkerReportWaitTimings,
  rememberWorkerReport,
  transferWorkerReportViews,
} from "../../../packages/backend/src/worker-report-ledger";
import { readRuntimeDiagnostics } from "../electron/main/runtime-diagnostics-report";

const lead = "fixture-lead";
const native = "fixture-native";
const source = {
  workerSessionId: "fixture-worker-id",
  workerName: "fixture-worker",
  agent: "codex",
  occurredAt: "2026-11-27T00:00:00Z",
  requiresUser: false,
};

const user = (id: string, content: string, turn_id?: string) => ({
  id,
  kind: "user-message",
  content,
  turn_id,
});

describe("Worker report delivery projection", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "ak-worker-report-ledger-"));
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  const complete = {
    ...source,
    kind: "turn-ended" as const,
    outcome: "completed",
    durationMs: 2500,
    reply: "Done. **Evidence** is in the test.",
  };
  const approval = {
    ...source,
    kind: "waiting-approval" as const,
    requiresUser: true,
    waitingItems: [{ kind: "command" as const, summary: "Run the regression tests" }],
  };
  const first = `[AgentKib report] Worker done.\n\n${complete.reply}\n\nUse worker_read for more.`;
  const second = "[AgentKib report] Worker is waiting. The user decides in AgentKib.";

  function remember(id: string, text: string, meta: typeof complete | typeof approval) {
    rememberWorkerReport(dataDir, lead, { reportId: id, text, parts: [{ text, meta }] });
  }

  it("carries each report's wait timing to the new lead, including an unrecorded primary", () => {
    const part = (lane: string, occurredAt: number) => ({
      text: first,
      occurredAt,
      sourceLaneIds: [lane],
    });
    const primary = {
      reportId: "primary",
      text: first,
      batchDeadline: 20_000,
      parts: [part("w1-lane", 1_000)],
    };
    rememberWorkerReport(dataDir, lead, {
      reportId: "merged",
      text: second,
      batchDeadline: 10_000,
      parts: [part("w2-lane", 500)],
    });
    const database = openManagedLedger(dataDir, true)!;
    try {
      transferWorkerReportViews(
        database,
        lead,
        "new-lead",
        primary,
        ["primary", "merged"],
        "moved",
      );
    } finally {
      database.close();
    }
    // The first write owns the timing even if the moved report is offered again.
    rememberWorkerReport(dataDir, "new-lead", { ...primary, batchDeadline: 30_000 });
    expect(
      readWorkerReportWaitTimings(dataDir, "new-lead", new Set(["primary", "merged"])),
    ).toEqual(
      new Map([
        ["primary", [{ count: 1, since: 20_000, sourceLaneIds: ["w1-lane"] }]],
        ["merged", [{ count: 1, since: 10_000, sourceLaneIds: ["w2-lane"] }]],
      ]),
    );
  });

  it("records a read failure in local diagnostics without report or session identifiers", async () => {
    const reportId = "private-report-id";
    remember(reportId, first, complete);
    const database = openManagedLedger(dataDir, true)!;
    try {
      database.exec("DROP TABLE worker_report_deliveries");
    } finally {
      database.close();
    }
    const diagnostics = startLocalRuntimeDiagnostics(dataDir);
    try {
      expect(readWorkerReportWaitTimings(dataDir, lead, new Set())).toEqual(new Map());
      expect(readWorkerReportWaitTimings(dataDir, lead, new Set([reportId]))).toEqual(new Map());
    } finally {
      await diagnostics.close();
    }
    const trace = readFileSync(localRuntimeTracePaths(dataDir)[0]!, "utf8");
    expect(trace).not.toContain(reportId);
    expect(trace).not.toContain(lead);
    expect((await readRuntimeDiagnostics(dataDir)).trace.counts).toHaveProperty(
      "worker-report-wait-read-failed",
      1,
    );
  });

  it("does not return partial timing evidence from a damaged report", () => {
    const reportId = "mixed-report";
    rememberWorkerReport(dataDir, lead, {
      reportId,
      text: first,
      occurredAt: 1_000,
      parts: [
        { text: first, sourceLaneIds: ["w1-lane"] },
        { text: second, sourceLaneIds: ["w2-lane"] },
      ],
    });
    const database = openManagedLedger(dataDir, true)!;
    try {
      database
        .prepare(
          "UPDATE worker_report_deliveries SET view=json_set(view,'$.waitTimings[1].count',0)",
        )
        .run();
    } finally {
      database.close();
    }
    expect(readWorkerReportWaitTimings(dataDir, lead, new Set([reportId]))).toEqual(new Map());
  });

  it("requires both the native message identity and matching delivered content in the same lead", () => {
    rememberWorkerReport(dataDir, lead, {
      reportId: "report-a",
      text: first,
      batchDeadline: 60_000,
      parts: [{ text: first, meta: complete, occurredAt: 1_000, sourceLaneIds: ["origin-lane"] }],
    });
    const ids = new Set(["report-a", "missing"]);
    expect(readWorkerReportWaitTimings(dataDir, lead, ids)).toEqual(
      new Map([["report-a", [{ count: 1, since: 60_000, sourceLaneIds: ["origin-lane"] }]]]),
    );
    expect(readWorkerReportWaitTimings(dataDir, "another-lead", ids).size).toBe(0);
    const text = `${first}\n\n[AgentKib report ID: report-a]`;
    bindWorkerReportMessage(
      dataDir,
      lead,
      { type: "native-message", id: "native-user" },
      ["report-a"],
      text,
    );
    const verified = user("native-user", text);
    const edited = user("native-user", `${text}\nEdited by a person.`);
    const copied = user("copied-user", text);
    const page = projectWorkerReports(dataDir, lead, { events: [verified, edited, copied] });
    expect(page.events).toEqual([
      { ...verified, worker_reports: { reportId: "report-a", parts: [complete] } },
      edited,
      copied,
    ]);
    expect(projectWorkerReports(dataDir, "another-lead", verified)).toEqual(verified);
    expect(projectWorkerReports(dataDir, lead, verified)).toMatchObject({ content: text });
  });

  it("retains ordinary and unstructured report events and strips native provenance from output", () => {
    rememberWorkerReport(dataDir, lead, { reportId: "old-report", text: first });
    bindWorkerReportMessage(
      dataDir,
      lead,
      { type: "request", id: "old-request" },
      ["old-report"],
      first,
    );
    const row = user("old-native", first);
    expect(
      projectWorkerReports(dataDir, lead, {
        items: [{ ...row, worker_report_request_id: "old-request" }],
      }),
    ).toEqual({ items: [row] });
  });

  it("uses the original queued request for the updated batch and only tags its verified Codex item", async () => {
    remember("report-a", first, complete);
    remember("report-b", second, approval);
    const controller = new MessageLeadReports({
      dataDir: () => dataDir,
      live: async () => ({ status: "running", executionMode: "codex-managed" }),
      receipt: async () => ({ found: false }),
      control: async () => ({ accepted: true }),
      queue: async () => ({ data: [{ id: "fixture-queued", clientUserMessageId: "report-a" }] }),
    });
    await expect(
      controller.send(lead, "fixture-device", first, () => true, "report-a"),
    ).resolves.toBe(false);
    await expect(
      controller.send(lead, "fixture-device", second, () => true, "report-b"),
    ).resolves.toBe(true);
    const joined = `${first}\n\n${second}`;
    const nativeEvent = user("native-message", joined, "verified-turn");
    const notify = new CodexLeadTurns(dataDir, lead, () => native);
    const notification = (threadId: string) => ({
      method: "item/completed",
      params: {
        threadId,
        turnId: "verified-turn",
        item: { type: "userMessage", id: nativeEvent.id, clientId: "report-a" },
      },
    });
    notify.observe(notification("another-thread"));
    expect(projectWorkerReports(dataDir, lead, nativeEvent)).toEqual(nativeEvent);
    notify.observe(notification(native));
    expect(projectWorkerReports(dataDir, lead, nativeEvent)).toMatchObject({
      worker_reports: { reportId: "report-a", parts: [complete, approval] },
    });
    const copy = user("copied-message", joined, "verified-turn");
    expect(projectWorkerReports(dataDir, lead, copy)).toEqual(copy);
    const sourceEvent = user("dsh:1", joined);
    expect(
      projectWorkerReports(dataDir, lead, { ...sourceEvent, worker_report_request_id: "report-a" }),
    ).toEqual({
      ...sourceEvent,
      worker_reports: { reportId: "report-a", parts: [complete, approval] },
    });
  });
});
