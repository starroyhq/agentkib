// @vitest-environment node
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { readAntigravityBlockerHostObservations } from "../../../packages/backend/src/agents/antigravity/upgrade-blocker-host-observations";

import { workerTurnReportId } from "../../../packages/backend/src/orchestration-turn-sources";

const binding = { sessionId: "worker", workspaceId: "workspace" };
const assignment = { leadId: "lead", laneId: "station" };
const attempt = { requestId: "actual", deviceId: "executor" };
type ReadAttempt = { requestId: string; deviceId: string | null };

function fixture() {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  db.exec(`
    CREATE TABLE orchestration_leads(session_id TEXT PRIMARY KEY, record TEXT);
    CREATE TABLE worker_dispatches(
      request_id TEXT PRIMARY KEY, lead_id TEXT, lane_id TEXT, worker_id TEXT, workspace_id TEXT,
      device_id TEXT, operation TEXT, status TEXT
    );
    CREATE TABLE worker_dispatch_queue_items(
      worker_id TEXT, work_id TEXT, dispatch_id TEXT, steer_request_id TEXT
    );
    CREATE TABLE claude_host_states(session_id TEXT PRIMARY KEY, record TEXT);
    CREATE TABLE managed_commands(
      request_id TEXT PRIMARY KEY, session_id TEXT, device_id TEXT, phase TEXT, evidence TEXT,
      result TEXT
    );
    CREATE TABLE orchestration_worker_tasks(
      lead_id TEXT, lane_id TEXT, request_id TEXT, turn_id TEXT, source TEXT
    );
    CREATE TABLE orchestration_report_keys(lead_id TEXT, lane_id TEXT, event_key TEXT);
    CREATE TABLE worker_report_deliveries(session_id TEXT, report_id TEXT, view TEXT);
    CREATE TABLE worker_report_lane_bindings(session_id TEXT, report_id TEXT, lane_id TEXT);
  `);
  const lane = { id: assignment.laneId, ...binding };
  db.prepare("INSERT INTO orchestration_leads VALUES(?,?)").run(
    assignment.leadId,
    JSON.stringify({ lanes: [lane] }),
  );
  function dispatch(requestId = "actual", operation = "send", deviceId = attempt.deviceId) {
    db.prepare("INSERT INTO worker_dispatches VALUES(?,?,?,?,?,?,?,?)").run(
      requestId,
      assignment.leadId,
      assignment.laneId,
      binding.sessionId,
      binding.workspaceId,
      deviceId,
      operation,
      operation === "queue-add" ? "queued" : "sent",
    );
  }
  function queue(
    settings: { queueWorkspace?: string; queueTarget?: string; duplicate?: boolean } = {},
  ) {
    dispatch("origin", "queue-add", "queue-device");
    const hash = createHash("sha256")
      .update(
        JSON.stringify([
          "antigravity",
          settings.queueWorkspace ?? binding.workspaceId,
          settings.queueTarget ?? binding.sessionId,
        ]),
      )
      .digest("hex");
    const item = {
      id: "work",
      requestId: "actual",
      originRequestId: "origin",
      originDeviceId: "queue-device",
      deviceId: attempt.deviceId,
      kind: "queue",
      status: "succeeded",
    };
    db.prepare("INSERT INTO claude_host_states VALUES(?,?)").run(
      `serial-session-queue:${binding.sessionId}:${hash}`,
      JSON.stringify({ version: 1, work: settings.duplicate ? [item, item] : [item] }),
    );
    db.prepare("INSERT INTO worker_dispatch_queue_items VALUES(?,?,?,NULL)").run(
      binding.sessionId,
      item.id,
      "origin",
    );
    db.prepare("INSERT INTO managed_commands VALUES(?,?,?,'resolved',?,?)").run(
      "origin",
      binding.sessionId,
      "queue-device",
      JSON.stringify({ operation: "queue-add", workspaceId: binding.workspaceId }),
      JSON.stringify({
        accepted: true,
        queuedSubmission: { id: item.id, requestId: "earlier", clientUserMessageId: "origin" },
      }),
    );
  }
  function report(part: Record<string, unknown> = {}, leadId = assignment.leadId) {
    const workerTurnId =
      typeof part.workerTurnId === "string" ? part.workerTurnId : attempt.requestId;
    db.prepare("INSERT INTO worker_report_deliveries VALUES(?,'delivery',?)").run(
      leadId,
      JSON.stringify({
        parts: [
          {
            kind: "turn-ended",
            workerSessionId: binding.sessionId,
            workerTurnId,
            eventId: workerTurnReportId(assignment.laneId, workerTurnId, "turn-ended"),
            taskRequestIds: [attempt.requestId],
            outcome: "completed",
            reply: "sensitive fixture body",
            ...part,
          },
        ],
      }),
    );
    db.prepare("INSERT INTO worker_report_lane_bindings VALUES(?,?,?)").run(
      leadId,
      "delivery",
      assignment.laneId,
    );
  }
  function taskKey(source = "actual", execution = "actual") {
    db.prepare("INSERT INTO orchestration_worker_tasks VALUES(?,?,?,?,'worker-send')").run(
      assignment.leadId,
      assignment.laneId,
      source,
      execution,
    );
    db.prepare("INSERT INTO orchestration_report_keys VALUES(?,?,?)").run(
      assignment.leadId,
      assignment.laneId,
      `task-terminal:${source}`,
    );
  }
  function read(requests: ReadAttempt[] = [attempt]) {
    return readAntigravityBlockerHostObservations(db, binding, assignment, requests);
  }
  return { db, dispatch, queue, report, taskKey, read };
}

it("attributes direct task reports without returning their contents", () => {
  const f = fixture();
  f.dispatch();
  f.report();
  f.db.exec("PRAGMA query_only=ON");
  expect([...f.read()!]).toEqual([
    [attempt.requestId, { source: "direct", terminal: "task-terminal" }],
  ]);
});

it("attributes the current queued execution only, even when admission still names an earlier attempt", () => {
  const f = fixture();
  f.queue();
  f.report({ taskRequestIds: ["origin"] });
  f.report({ workerTurnId: "earlier", taskRequestIds: ["origin"] });
  f.taskKey("origin");
  const result = f.read([attempt, { ...attempt, requestId: "earlier" }]);
  expect(result?.get("actual")).toEqual({ source: "queued-execution", terminal: "task-terminal" });
  expect(result?.get("earlier")).toEqual({ source: "unattributed", terminal: "turn-terminal" });
});

it("separates succeeded queue custody, task terminal keys, and scoped reports", () => {
  const f = fixture();
  f.queue();
  expect(f.read()?.get("actual")).toEqual({ source: "queued-execution", terminal: "missing" });
  f.taskKey("origin", "earlier");
  expect(f.read()?.get("actual")?.terminal).toBe("missing");
  f.db.exec("UPDATE orchestration_worker_tasks SET turn_id='actual'");
  expect(f.read()?.get("actual")?.terminal).toBe("report-key-only");
  f.report({ taskRequestIds: ["unrelated"] });
  expect(f.read()?.get("actual")?.terminal).toBe("turn-terminal");
  f.report({ outcome: "failed", taskRequestIds: ["origin"] });
  expect(f.read()?.get("actual")?.terminal).toBe("conflicting");
});

it.each([
  "workspace_id='another-workspace'",
  "lead_id='another-lead'",
  "worker_id='another-worker'",
  "device_id='another-device'",
  "operation='steer'",
])("cannot attribute a direct dispatch with %s", (mutation) => {
  const f = fixture();
  f.dispatch();
  f.report();
  f.db.exec(`UPDATE worker_dispatches SET ${mutation}`);
  expect(f.read()?.get("actual")).toEqual({ source: "unattributed", terminal: "turn-terminal" });
});

it.each([
  "UPDATE managed_commands SET evidence='broken'",
  "UPDATE managed_commands SET device_id='other-device'",
  "UPDATE managed_commands SET evidence=json_set(evidence,'$.workspaceId','wrong-workspace')",
  "UPDATE managed_commands SET result=json_set(result,'$.queuedSubmission.id','other-work')",
  "UPDATE managed_commands SET result=json_set(result,'$.queuedSubmission.clientUserMessageId','other-request')",
  "UPDATE managed_commands SET result=json_set(result,'$.accepted',json('false'))",
  "UPDATE worker_dispatch_queue_items SET steer_request_id='intervention'",
  "UPDATE worker_dispatch_queue_items SET dispatch_id='another-item-origin'",
  "UPDATE claude_host_states SET record=json_set(record,'$.work[0].deviceId','another-executor')",
])("cannot attribute a queued execution after %s", (mutation) => {
  const f = fixture();
  f.queue();
  f.report({ taskRequestIds: ["origin"] });
  f.db.exec(mutation);
  expect(f.read()?.get("actual")).toEqual({ source: "unattributed", terminal: "turn-terminal" });
});

it.each([
  { queueWorkspace: "old-workspace" },
  { queueTarget: "different-native-id" },
  { duplicate: true },
])(
  "cannot use a queue row outside the established binding or a non-unique attempt %o",
  (settings) => {
    const f = fixture();
    f.queue(settings);
    expect(f.read()?.get("actual")).toEqual({ source: "unattributed", terminal: "missing" });
  },
);

it("ignores another lead, another worker, another attempt, stale lane identity and unknown outcome", () => {
  const f = fixture();
  f.dispatch();
  f.report({}, "another-lead");
  f.report({ workerSessionId: "another-worker" });
  f.report({ workerTurnId: "another-attempt" });
  f.report({ eventId: "another-lane" });
  f.report({ eventId: undefined });
  f.report({ outcome: "unknown" });
  expect(f.read()?.get("actual")).toEqual({ source: "direct", terminal: "missing" });
});

it("preserves usable reports when task identifiers have a malformed shape", () => {
  const f = fixture();
  f.dispatch();
  f.report({ taskRequestIds: "[not an array" });
  expect(f.read()?.get("actual")).toEqual({ source: "direct", terminal: "turn-terminal" });
  f.report();
  expect(f.read()?.get("actual")).toEqual({ source: "direct", terminal: "task-terminal" });
});

it.each([
  "DELETE FROM orchestration_leads",
  "UPDATE orchestration_leads SET record='broken'",
  "UPDATE orchestration_leads SET record=json_set(record,'$.lanes[0].id','replacement')",
  "UPDATE orchestration_leads SET record=json_set(record,'$.lanes[0].workspaceId','moved')",
  "UPDATE orchestration_leads SET record=json_insert(record,'$.lanes[#]',json_extract(record,'$.lanes[0]'))",
])("does not expose data after assignment evidence changes: %s", (mutation) => {
  const f = fixture();
  f.dispatch();
  f.report();
  f.db.exec(mutation);
  expect(f.read()).toBeUndefined();
});

it("handles missing old tables and a missing device without attributing an attempt", () => {
  const f = fixture();
  f.dispatch();
  f.report();
  const result = f.read([{ ...attempt, deviceId: null }]);
  expect(result?.get("actual")?.source).toBe("unattributed");
  f.db.exec("DROP TABLE worker_dispatches; DROP TABLE worker_report_deliveries");
  expect(f.read()?.get("actual")).toEqual({ source: "unattributed", terminal: "missing" });
});
