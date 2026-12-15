// @vitest-environment node
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  LeadRegistry,
  defaultLeadScope,
} from "../../../packages/backend/src/orchestration-registry";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import { LeadReportSubmitLedger } from "../../../packages/backend/src/orchestration/lead-report-submit-ledger";
import { createClaudeBridgeFixture } from "./fixtures/claude-bridge";

const cleanups: (() => Promise<void>)[] = [];
const fixture = createClaudeBridgeFixture(cleanups);
const feature = "lead-report-submit-permit";
const attemptPath = "/v1/report-submit";
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(clientFeatures = [feature], protection = true) {
  const f = await fixture(
    undefined,
    {
      tools: () => [],
      call: async () => ({ text: "" }),
      userSpoke() {},
      paused: () => registry.pauseReason(f.target.sessionId) ?? null,
      ...(protection && {
        reportSubmission: {
          authorization: () => ({ deviceId: "report-owner", revision: "fixture-authority" }),
        },
      }),
    },
    undefined,
    undefined,
    undefined,
    clientFeatures,
  );
  const registry = new LeadRegistry(f.options.dataDir, f.options.bootId);
  const id = f.target.sessionId;
  registry.create({
    sessionId: id,
    deviceId: "report-owner",
    createdAt: new Date().toISOString(),
    paused: false,
    reason: null,
    scope: defaultLeadScope(["workspace"]),
  });
  const ledger = new LeadReportSubmitLedger(f.options.dataDir);
  const poll = (values: object = {}) =>
    f.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true, ...values });
  const file = path.join(
    f.options.dataDir,
    "claude-bridge",
    "lead-reports",
    f.connection.bindingId + ".json",
  );
  const originals = () => JSON.parse(readFileSync(file, "utf8"));
  return { f, registry, ledger, id, poll, originals, file };
}

it.each(["taken", "durable"] as const)(
  "keeps the original in the %s bridge until execution proof, across lease changes and old acknowledgements",
  async (mode) => {
    const t = await setup();
    const { f, registry, ledger, id, poll, originals } = t;
    const reportId = randomUUID();
    f.bridge.queueReport(id, "synthetic worker report", reportId);
    const modeFields = mode === "durable" ? { reportAckIds: [] } : {};
    const offered = (await poll(modeFields)).body.lead.reports[0];
    expect(offered).toMatchObject({ id: reportId, submitAttemptId: expect.any(String) });
    const attemptId = offered.submitAttemptId;
    expect(originals()).toMatchObject([{ id: reportId, protectedOffer: true }]);
    expect(ledger.attempt(attemptId)).toMatchObject({ phase: "offered" });
    const acknowledge =
      mode === "taken" ? { takenReports: [reportId] } : { reportAckIds: [reportId] };
    expect((await poll(acknowledge)).status).toBe(200);
    expect(f.bridge.reportReceipt(id, reportId)).toBeUndefined();
    expect(originals()).toHaveLength(1);
    expect(await f.post(attemptPath, { action: "grant", attemptId })).toMatchObject({
      status: 200,
      body: { allowed: true },
    });
    registry.update(id, (lead) => {
      lead.paused = true;
      lead.reason = "user-paused";
    });
    const pause = ledger.state(id)!;
    expect(ledger.confirmPause(pause)).toBe("checking");
    await f.reconnect();
    expect(await f.post(attemptPath, { action: "grant", attemptId })).toMatchObject({
      status: 200,
      body: { allowed: false },
    });
    expect(originals()).toHaveLength(1);
    const messageId = randomUUID();
    expect(await f.post(attemptPath, { action: "started", attemptId, messageId })).toMatchObject({
      status: 200,
      body: { recorded: true },
    });
    expect(ledger.confirmPause(pause)).toBe("confirmed");
    expect(originals()).toHaveLength(1);
    expect(
      await f.post(attemptPath, {
        action: "delivered",
        attemptId,
        messageId,
        turnId: randomUUID(),
      }),
    ).toMatchObject({
      status: 200,
      body: { recorded: true },
    });
    expect(originals()).toEqual([]);
    expect(f.bridge.reportReceipt(id, reportId)).toBe(false);
  },
);

it.each([false, true])(
  "reoffers an untouched old generation under the same lease after pause and resume (%s)",
  async (durable) => {
    const { f, registry, ledger, id, poll, originals } = await setup();
    const reportId = randomUUID();
    f.bridge.queueReport(id, "preserved worker report", reportId);
    const mode = durable ? { reportAckIds: [] } : {};
    const old = (await poll(mode)).body.lead.reports[0];
    expect(old).toMatchObject({ id: reportId });
    registry.update(id, (lead) => {
      lead.paused = true;
      lead.reason = "user-paused";
    });
    expect(
      (await f.post(attemptPath, { action: "grant", attemptId: old.submitAttemptId })).body.allowed,
    ).toBe(false);
    expect(ledger.confirmPause(ledger.state(id)!)).toBe("confirmed");
    registry.update(id, (lead) => {
      lead.paused = false;
      lead.reason = null;
    });
    const next = (await poll(mode)).body.lead.reports[0];
    expect(next).toMatchObject({ id: reportId, text: old.text });
    expect(next.submitAttemptId).not.toBe(old.submitAttemptId);
    expect(ledger.attempt(old.submitAttemptId)?.phase).toBe("abandoned");
    expect(
      (await f.post(attemptPath, { action: "grant", attemptId: next.submitAttemptId })).body
        .allowed,
    ).toBe(true);
    expect(originals()).toHaveLength(1);
  },
);

it("exposes pending pause until original native start proof, independently of delivery", async () => {
  const { f, registry, id, poll, originals } = await setup();
  expect(f.bridge.terminalReportPause(id)).toBeUndefined();
  f.bridge.queueReport(id, "terminal pause still needs proof", randomUUID());
  const { submitAttemptId: attemptId } = (await poll()).body.lead.reports[0];
  expect((await f.post(attemptPath, { action: "grant", attemptId })).body.allowed).toBe(true);
  registry.update(id, (lead) => {
    lead.paused = true;
    lead.reason = "user-paused";
  });
  expect(f.bridge.terminalReportPause(id)).toBe("checking");
  await f.reconnect();
  expect(f.bridge.terminalReportPause(id)).toBe("checking");
  expect(
    (await f.post(attemptPath, { action: "started", attemptId, messageId: randomUUID() })).body
      .recorded,
  ).toBe(true);
  expect(f.bridge.terminalReportPause(id)).toBe("confirmed");
  expect(originals()).toHaveLength(1);
  registry.update(id, (lead) => {
    lead.paused = false;
    lead.reason = null;
  });
  expect(f.bridge.terminalReportPause(id)).toBeUndefined();
});

it("confirms a clean pause for an old plugin while leaving its new reports on the host", async () => {
  const { f, poll, registry, id, originals } = await setup([]);
  registry.update(id, (lead) => {
    lead.paused = true;
    lead.reason = "user-paused";
  });
  f.bridge.queueReport(id, "no old exposure", randomUUID());
  expect((await poll()).body.lead.reports).toEqual([]);
  expect(f.bridge.terminalReportPause(id)).toBe("confirmed");
  expect(originals()).toHaveLength(1);
});

it("does not let an old intake replay hide a new same-report attempt", async () => {
  const { f, poll, registry, id } = await setup();
  const reportId = randomUUID();
  f.bridge.queueReport(id, "exact intake attempt", reportId);
  const [old] = (await poll()).body.lead.reports;
  expect(
    (await poll({ takenReports: [reportId], takenReportAttempts: [old.submitAttemptId] })).body.lead
      .reports,
  ).toEqual([]);
  registry.update(id, (lead) => {
    lead.paused = true;
    lead.reason = "user-paused";
  });
  registry.update(id, (lead) => {
    lead.paused = false;
    lead.reason = null;
  });
  const [next] = (await poll()).body.lead.reports;
  expect(next.id).toBe(reportId);
  expect(next.submitAttemptId).not.toBe(old.submitAttemptId);
  expect(
    (await poll({ takenReports: [reportId], takenReportAttempts: [old.submitAttemptId] })).body.lead
      .reports,
  ).toEqual([next]);
});

it("holds new automatic reports for an unprotected connection, leaving its tools available", async () => {
  const { f, poll, id, originals } = await setup([]);
  const reportId = randomUUID();
  f.bridge.queueReport(id, "held host report", reportId);
  const response = await poll();
  expect(response.body.lead).toMatchObject({ reports: [], tools: [] });
  expect(originals()).toMatchObject([{ id: reportId }]);
});

it("holds the original if SQLite cannot commit delivery, then repairs retirement on replay", async () => {
  const { f, ledger, id, poll, originals } = await setup();
  const reportId = randomUUID();
  f.bridge.queueReport(id, "no duplicate after a partial retirement", reportId);
  const { submitAttemptId: attemptId } = (await poll({ reportAckIds: [] })).body.lead.reports[0];
  expect((await f.post(attemptPath, { action: "grant", attemptId })).body.allowed).toBe(true);
  const messageId = randomUUID();
  expect(
    (await f.post(attemptPath, { action: "started", attemptId, messageId })).body.recorded,
  ).toBe(true);
  const turnId = randomUUID();
  const deliver = () => f.post(attemptPath, { action: "delivered", attemptId, messageId, turnId });
  const db = openManagedLedger(f.options.dataDir)!;
  try {
    db.exec(`CREATE TRIGGER fail_terminal BEFORE UPDATE ON lead_report_submit_attempts
      WHEN NEW.phase='delivered' BEGIN SELECT RAISE(ABORT,'fixture terminal failure'); END;`);
    expect((await deliver()).status).toBe(409);
    expect(ledger.attempt(attemptId)?.phase).toBe("started");
    expect(originals()).toHaveLength(1);
    expect(f.bridge.reportReceipt(id, reportId)).toBeUndefined();
    db.exec(`DROP TRIGGER fail_terminal; CREATE TRIGGER fail_cleanup BEFORE UPDATE ON lead_report_submit_attempts
      WHEN json_extract(NEW.evidence,'$.retired')=1
      BEGIN SELECT RAISE(ABORT,'fixture cleanup failure'); END;`);
    expect((await deliver()).status).toBe(409);
    expect(ledger.attempt(attemptId)?.phase).toBe("delivered");
    expect(originals()).toEqual([]);
    expect(f.bridge.reportReceipt(id, reportId)).toBe(false);
    db.exec("DROP TRIGGER fail_cleanup");
    expect((await deliver()).body.recorded).toBe(true);
    expect(ledger.hasUnsettledBinding(f.connection.bindingId)).toBe(false);
    expect((await poll({ reportAckIds: [] })).body.lead.reports).toEqual([]);
  } finally {
    db.close();
  }
});

it("cannot grant after its bridge original becomes unreadable", async () => {
  const { f, id, poll, file, ledger } = await setup();
  f.bridge.queueReport(id, "retained queued body", randomUUID());
  const { submitAttemptId: attemptId } = (await poll()).body.lead.reports[0];
  renameSync(file, file + ".saved");
  expect((await f.post(attemptPath, { action: "grant", attemptId })).body.allowed).toBe(false);
  expect(ledger.attempt(attemptId)?.phase).toBe("offered");
  renameSync(file + ".saved", file);
  expect((await f.post(attemptPath, { action: "grant", attemptId })).body.allowed).toBe(true);
});

it("treats an upgraded binding with an already retired intake receipt as still possibly live", async () => {
  const { f, id, poll, registry, ledger, originals } = await setup([feature], false);
  const previousReportId = randomUUID();
  f.bridge.queueReport(id, "old terminal received this", previousReportId);
  expect((await poll()).body.lead.reports[0]).toMatchObject({ id: previousReportId });
  expect((await poll({ takenReports: [previousReportId] })).status).toBe(200);
  expect(originals()).toEqual([]);
  f.options.lead!.reportSubmission = {
    authorization: () => ({ deviceId: "report-owner", revision: "fixture-authority" }),
  };
  await f.restart();
  expect(ledger.priorOutboxPending(f.target.nativeId)).toBe(true);
  f.bridge.queueReport(id, "new report waits", randomUUID());
  expect((await poll()).body.lead.reports).toEqual([]);
  registry.update(id, (lead) => {
    lead.paused = true;
    lead.reason = "user-paused";
  });
  expect(ledger.confirmPause(ledger.state(id)!)).toBe("checking");
});
