// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import { WorkerReviewLedger } from "../../../packages/backend/src/worker-review/ledger";
import type { WorkerReview } from "../../../packages/backend/src/worker-review/model";
import { registeredClaudeReviewTask } from "../../../packages/backend/src/agents/claude/claude-review-delegation";
import {
  rememberWorkerTask,
  WORKER_TURN_SOURCES_TABLES,
} from "../../../packages/backend/src/orchestration-turn-sources";

function registerLeads(database: DatabaseSync) {
  database.exec(
    "CREATE TABLE orchestration_leads (session_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
  );
  database.exec("INSERT INTO orchestration_leads VALUES ('lead-a', '{}'), ('lead-b', '{}')");
}

function memoryLedger() {
  const database = new DatabaseSync(":memory:");
  onTestFinished(() => database.close());
  registerLeads(database);
  return { database, ledger: new WorkerReviewLedger(database) };
}

function reviewLedgerWithLeadFixtures() {
  const directory = mkdtempSync(join(tmpdir(), "ak-worker-review-leads-"));
  const database = openManagedLedger(directory, true)!;
  // This independent connection supplies synthetic lead rows while the review
  // connection keeps the production write guard and foreign keys enabled.
  const leadFixture = new DatabaseSync(managedLedgerPath(directory), {
    enableForeignKeyConstraints: true,
  });
  registerLeads(leadFixture);
  onTestFinished(() => {
    database.close();
    leadFixture.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { database, leadFixture, ledger: new WorkerReviewLedger(database) };
}

function review(serial: number, leadId = "lead-a", at = serial): WorkerReview {
  const exchange = `x-${serial.toString(16).padStart(8, "0")}`;
  const workspaceId = "project";
  return {
    exchange,
    leadId,
    workspaceId,
    participants: {
      author: { laneId: "author", sessionId: "author-session", workspaceId },
      reviewer: { laneId: "reviewer", sessionId: "reviewer-session", workspaceId },
    },
    subject: "Check the release",
    maxRounds: 3,
    round: 1,
    waitingFor: "reviewer",
    revision: 0,
    createdAt: at,
    updatedAt: at,
    conclusions: [],
    delivery: {
      id: `${exchange}-step`,
      requestId: `${exchange}-attempt`,
      text: "Review the proposed change",
      attempt: 1,
      status: "pending",
      nextAt: at,
    },
  };
}

function finish(previous: WorkerReview, at = previous.updatedAt): WorkerReview {
  return { ...previous, revision: previous.revision + 1, finishedAt: at, outcome: "approved" };
}

it("requires the pinned Claude review claim, both current participants and the original device", () => {
  const { database, leadFixture, ledger } = reviewLedgerWithLeadFixtures();
  database.exec(WORKER_TURN_SOURCES_TABLES);
  const pending = review(1, "lead-a", Date.now());
  const receiver = pending.participants.reviewer.sessionId;
  const request = pending.delivery.requestId;
  const deviceId = "original-device";
  const lanes = Object.values(pending.participants).map(({ laneId, ...rest }) => ({
    ...rest,
    id: laneId,
  }));
  const lead = leadFixture.prepare(
    "UPDATE orchestration_leads SET record=? WHERE session_id='lead-a'",
  );
  const saveLead = (patch: Record<string, unknown> = {}) =>
    lead.run(
      JSON.stringify({
        deviceId,
        paused: false,
        reason: null,
        lanes,
        ...patch,
      }),
    );
  saveLead();
  ledger.create(pending);
  rememberWorkerTask(database, "lead-a", "reviewer", request, "host-forwarded");
  const check = (session = receiver, id = request, device = deviceId) =>
    registeredClaudeReviewTask(database, session, id, device);
  expect(check()).toBeUndefined();
  const claimed: WorkerReview = {
    ...pending,
    revision: 1,
    delivery: { ...pending.delivery, status: "dispatching", deviceId },
  };
  expect(ledger.replace(pending, claimed)).toBe(true);
  const proof = { leadId: "lead-a", exchange: claimed.exchange, requestId: request };
  expect(check()).toEqual(proof);
  expect(check(pending.participants.author.sessionId)).toBeUndefined();
  expect(check(receiver, "other-request")).toBeUndefined();
  expect(check(receiver, request, "another-device")).toBeUndefined();
  saveLead({ deviceId: "another-device" });
  expect(check(receiver, request, "another-device")).toBeUndefined();
  saveLead();
  saveLead({ paused: true, reason: "user-paused" });
  expect(check()).toBeUndefined();
  saveLead({ paused: true, reason: "usage-limit" });
  expect(check()).toEqual(proof);
  saveLead({ lanes: [lanes[1]] });
  expect(check()).toBeUndefined();
  saveLead();
  const queued: WorkerReview = {
    ...claimed,
    revision: 2,
    delivery: { ...claimed.delivery, status: "queued" },
  };
  expect(ledger.replace(claimed, queued)).toBe(true);
  expect(check()).toBeUndefined();
  expect(
    registeredClaudeReviewTask(database, receiver, request, deviceId, {
      ...proof,
      exchange: "x-00000002",
    }),
  ).toBeUndefined();
  expect(registeredClaudeReviewTask(database, receiver, request, deviceId, proof)).toEqual(proof);
  expect(ledger.replace(queued, finish(queued))).toBe(true);
  expect(registeredClaudeReviewTask(database, receiver, request, deviceId, proof)).toBeUndefined();
});

it("scopes review IDs and the 16 active slots to their own project lead", () => {
  const { ledger } = memoryLedger();
  for (let serial = 0; serial < 16; serial++) expect(ledger.create(review(serial))).toBe(true);
  expect(ledger.create(review(0))).toBe(false);
  expect(ledger.create(review(16))).toBe(false);
  expect(ledger.create(review(16, "missing"))).toBe(false);
  expect(ledger.create(review(0, "lead-b"))).toBe(true);
  expect(ledger.get("lead-a", review(0).exchange)).toEqual(review(0));
  expect(ledger.get("lead-b", review(0).exchange)).toEqual(review(0, "lead-b"));

  expect(ledger.replace(review(0), finish(review(0)))).toBe(true);
  expect(ledger.create(review(16))).toBe(true);
  expect(ledger.active("lead-a")).toHaveLength(16);
  expect(ledger.active("lead-b")).toEqual([review(0, "lead-b")]);
  expect(ledger.active()).toHaveLength(17);
  expect(ledger.get("lead-a", review(0).exchange)).toEqual(finish(review(0)));
});

it("persists the conclusion and the next outbox message in a single revision across reopen", () => {
  const directory = mkdtempSync(join(tmpdir(), "ak-worker-reviews-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const initial = review(0);
  const stepped: WorkerReview = {
    ...initial,
    revision: 1,
    updatedAt: 10,
    waitingFor: "author",
    conclusions: [
      { round: 1, role: "reviewer", turnKey: "review-turn", result: "changes", count: 1 },
    ],
    delivery: {
      ...initial.delivery,
      id: "fix-step",
      requestId: "fix-attempt",
      text: "Fix one issue",
    },
  };

  const database = openManagedLedger(directory, true)!;
  try {
    const leadFixture = new DatabaseSync(managedLedgerPath(directory));
    try {
      registerLeads(leadFixture);
    } finally {
      leadFixture.close();
    }
    const ledger = new WorkerReviewLedger(database);
    expect(ledger.create(initial)).toBe(true);
    expect(ledger.replace(initial, { ...stepped, revision: 3 })).toBe(false);
    expect(ledger.replace(initial, { ...stepped, leadId: "lead-b" })).toBe(false);
    expect(ledger.replace(initial, stepped)).toBe(true);
  } finally {
    database.close();
  }

  const reopened = openManagedLedger(directory)!;
  try {
    const ledger = new WorkerReviewLedger(reopened);
    expect(ledger.get(initial.leadId, initial.exchange)).toEqual(stepped);
    expect(ledger.replace(initial, { ...stepped, conclusions: [] })).toBe(false);
    expect(ledger.active()).toEqual([stepped]);
  } finally {
    reopened.close();
  }
});

it.each(["dispatching", "unknown", "queued", "running"] as const)(
  "keeps a second review pending while the same Worker is %s, then opens it once",
  (inflight) => {
    const { database, ledger } = memoryLedger();
    const otherPump = new WorkerReviewLedger(database);
    const first = review(10, "lead-a", 1_000);
    const second = review(20, "lead-b", 2_000);
    const independent = { ...review(30, "lead-a", 3_000), waitingFor: "author" as const };
    const claimed = (previous: WorkerReview): WorkerReview => ({
      ...previous,
      revision: previous.revision + 1,
      delivery: { ...previous.delivery, status: "dispatching" },
    });
    for (const entry of [second, first, independent]) expect(ledger.create(entry)).toBe(true);
    expect(otherPump.replace(second, claimed(second))).toBe(false);
    const dispatching = claimed(first);
    expect(ledger.replace(first, dispatching)).toBe(true);
    let current = dispatching;
    if (inflight !== "dispatching") {
      current = {
        ...dispatching,
        revision: dispatching.revision + 1,
        delivery: { ...dispatching.delivery, status: inflight },
      };
      expect(ledger.replace(dispatching, current)).toBe(true);
    }
    expect(otherPump.replace(second, claimed(second))).toBe(false);
    expect(ledger.get(second.leadId, second.exchange)).toEqual(second);
    expect(otherPump.replace(independent, claimed(independent))).toBe(true);
    expect(ledger.replace(current, finish(current))).toBe(true);
    expect(otherPump.replace(second, claimed(second))).toBe(true);
    expect(ledger.replace(second, claimed(second))).toBe(false);
  },
);

it("keeps terminal reports in the outbox until their revision is acknowledged or the lead is deleted", () => {
  const { leadFixture, ledger } = reviewLedgerWithLeadFixtures();
  const withoutReport = review(0);
  const pending = review(1);
  const otherLead = review(0, "lead-b");
  const report = { id: "terminal-report", text: "Approved", urgent: false };
  const reported = { ...finish(pending, 10), terminalReport: report };
  const otherReport = { ...finish(otherLead, 20), terminalReport: report };
  for (const item of [withoutReport, pending, otherLead]) expect(ledger.create(item)).toBe(true);
  expect(ledger.replace(withoutReport, finish(withoutReport))).toBe(true);
  expect(ledger.replace(pending, reported)).toBe(true);
  expect(ledger.replace(otherLead, otherReport)).toBe(true);
  expect(ledger.unreported()).toEqual([reported, otherReport]);
  expect(ledger.active()).toEqual([]);
  ledger.prune(8 * 24 * 60 * 60_000);
  expect(ledger.unreported()).toEqual([reported, otherReport]);

  expect(
    ledger.replace(reported, {
      ...reported,
      revision: reported.revision + 1,
      terminalReport: { ...report, delivered: true },
    }),
  ).toBe(true);
  expect(ledger.unreported()).toEqual([otherReport]);
  leadFixture.prepare("DELETE FROM orchestration_leads WHERE session_id = ?").run("lead-a");
  expect(ledger.get("lead-a", pending.exchange)).toBeUndefined();
  expect(ledger.get("lead-a", withoutReport.exchange)).toBeUndefined();
  expect(ledger.unreported()).toEqual([otherReport]);
});

it("prunes archived reviews by age and count per lead, leaving active reviews intact", () => {
  const { ledger } = memoryLedger();
  const sevenDays = 7 * 24 * 60 * 60_000;
  const now = sevenDays * 2;
  const outdated = review(0, "lead-a", now - sevenDays - 1);
  const oldestAllowed = review(0, "lead-b", now - sevenDays);
  const active = review(52, "lead-a", now - sevenDays - 1);
  const archive = (initial: WorkerReview) => {
    expect(ledger.create(initial)).toBe(true);
    expect(ledger.replace(initial, finish(initial))).toBe(true);
  };
  archive(outdated);
  archive(oldestAllowed);
  const recent = Array.from({ length: 51 }, (_, index) => review(index + 1, "lead-a", now - 1));
  recent.forEach(archive);
  expect(ledger.create(active)).toBe(true);

  ledger.prune(now);
  expect(ledger.get("lead-a", outdated.exchange)).toBeUndefined();
  expect(ledger.get("lead-a", recent[0]!.exchange)).toBeUndefined();
  expect(recent.slice(1).every((item) => !!ledger.get("lead-a", item.exchange))).toBe(true);
  expect(ledger.get("lead-b", oldestAllowed.exchange)).toEqual(finish(oldestAllowed));
  expect(ledger.active()).toEqual([active]);
});
