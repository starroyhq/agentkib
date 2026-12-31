// @vitest-environment node
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ActiveAssignmentAdmissions } from "../../../packages/backend/src/orchestration-assignment";
import { LeadResumeGuards } from "../../../packages/backend/src/orchestration/lead-resume-guard";
import { WorkerAdmissionObservation } from "../../../packages/backend/src/orchestration/worker-admission-observation";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import {
  consumeReadDelivery,
  inspectReadDeliveryInstance,
} from "../../../packages/backend/src/sessions/read-delivery-coordination";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import { ReadDeliveryStorage } from "../../../packages/backend/src/sessions/read-delivery-storage";
import { changeAuthorization } from "../electron/main/web/accounts-admin";
import { pairProtectedLead } from "./fixtures/paired-protected-lead-resume";
import { createProtectedLeadFixture } from "./fixtures/protected-lead-resume";

afterEach(() => vi.restoreAllMocks());

const scenarios = [
  [false, "stable", "authorization", undefined],
  [false, "after-proof", "authorization", "access_ended"],
  [false, "after-proof", "dispatch", "stale_state"],
  [true, "stable", "authorization", undefined],
  [true, "before-proof", "authorization", "access_ended"],
  [true, "after-freeze", "authorization", "access_ended"],
  [true, "after-freeze", "dispatch", "stale_state"],
  [true, "during-sql", "dispatch", "stale_state"],
  [true, "after-markers", "dispatch", "stale_state"],
  [true, "elapsed-before-transaction", "dispatch", "stale_state"],
  [true, "elapsed-after-proof", "dispatch", "stale_state"],
  [true, "wall-clock-backward", "dispatch", "stale_state"],
  [true, "cancelled-after-proof", "authorization", "access_changed"],
  [true, "revoked-after-proof", "authorization", "access_changed"],
  [true, "commit-ack-lost", "authorization", "control-outcome-unconfirmed"],
  [true, "transport-timeout", "authorization", "project_agent_failed"],
] as const;
const actions = ["resume-if-paused", "reauthorize-if-paused"] as const;

async function runResume(
  [coordinated, point, deadline, expected]: (typeof scenarios)[number],
  action: (typeof actions)[number],
) {
  const host = await createProtectedLeadFixture({ indexedSession: true, coordinated });
  const reason = action === "resume-if-paused" ? "user-paused" : "authorization-changed";
  if (reason === "authorization-changed") {
    await host.rpc(RUNTIME_METHODS.claudeManaged, {
      operation: "schedule-invalidate",
      deviceId: host.deviceId,
    });
  }

  // An outstanding read slot forces production coordination to freeze candidates first.
  const authority = host.authority;
  const binding = "paired-deadline-fixture";
  const slot = authority?.register(binding, authority.observe());
  const ledger = new DatabaseSync(managedLedgerPath(host.data), { readOnly: true });
  onTestFinished(() => ledger.close());
  const readLedger = () => ({
    lead: ledger
      .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
      .get(host.sessionId),
    gate: ledger
      .prepare("SELECT * FROM lead_report_submit_gates WHERE session_id=?")
      .get(host.sessionId),
    reportKeys: ledger
      .prepare("SELECT * FROM orchestration_report_keys WHERE lead_id=?")
      .all(host.sessionId),
  });
  const raw = readLedger();
  let entered = 0;
  let proofPassed = false;
  let authorizedDatabase: DatabaseSync | undefined;
  let frozen = false;
  let commits = 0;
  let limit = 0;
  let clock: number | undefined;
  let monotonic: number | undefined;
  let natural = false;
  const wallClock = Date.now.bind(Date);
  const monotonicClock = performance.now.bind(performance);
  const web = await pairProtectedLead(host, async (envelope) => {
    const { request } = envelope.host;
    const protectedWrite = request.operation === `lead-${action}`;
    if (protectedWrite) {
      const field =
        deadline === "authorization"
          ? "resumeAuthorizationExpiresAt"
          : "resumeAuthorizationDispatchUntil";
      limit = Number(request[field]);
      expect(limit).toBeGreaterThan(wallClock());
    }
    try {
      const result = await host.rpc(RUNTIME_METHODS.sessionRequest, envelope);
      if (protectedWrite && point === "transport-timeout")
        throw new DOMException("Timed out waiting for the runtime response", "TimeoutError");
      return result;
    } finally {
      if (protectedWrite) {
        clock = undefined;
        monotonic = undefined;
      }
    }
  });
  const shown = (await web.read()).lead;
  expect(shown).toMatchObject({ paused: true, reason });
  if (!shown?.resumeGuard) throw new Error("Expected the paired host to sign a pause");
  vi.spyOn(Date, "now").mockImplementation(() => clock ?? wallClock());
  vi.spyOn(performance, "now").mockImplementation(() => monotonic ?? monotonicClock());
  const passMonotonicDeadline = () => {
    clock = wallClock();
    expect(clock).toBeLessThan(limit);
    monotonic = monotonicClock() + (limit - clock) + 20;
  };
  if (point === "elapsed-before-transaction") {
    const resume = OrchestrationService.prototype.resumeResult;
    vi.spyOn(OrchestrationService.prototype, "resumeResult").mockImplementation(function (
      this: OrchestrationService,
      ...args
    ) {
      passMonotonicDeadline();
      return resume.apply(this, args);
    });
  }
  let admissions: ActiveAssignmentAdmissions | undefined;
  if (point === "cancelled-after-proof") {
    const track = ActiveAssignmentAdmissions.prototype.track;
    vi.spyOn(ActiveAssignmentAdmissions.prototype, "track").mockImplementation(
      function (this: ActiveAssignmentAdmissions, deviceId) {
        admissions = this;
        return track.call(this, deviceId);
      },
    );
  }
  const requireGuard = LeadResumeGuards.prototype.require;
  vi.spyOn(LeadResumeGuards.prototype, "require").mockImplementation(function (
    this: LeadResumeGuards,
    ...args
  ) {
    entered++;
    if (point === "before-proof") clock = limit;
    const permit = requireGuard.apply(this, args);
    proofPassed = true;
    authorizedDatabase = args[0];
    if (point === "after-proof") clock = limit;
    if (point === "elapsed-after-proof") passMonotonicDeadline();
    if (point === "wall-clock-backward") clock = wallClock() - 500;
    const { deviceId, admission } = args[5].authority;
    if (point === "cancelled-after-proof") {
      expect(admission?.aborted).toBe(false);
      if (!admissions) throw new Error("Missing the runtime admission owner");
      admissions.invalidate(deviceId);
      expect(admission?.aborted).toBe(true);
    }
    if (point === "revoked-after-proof") this.invalidate(deviceId);
    return permit;
  });
  const writeTable = ReadDeliveryStorage.prototype.writeTable;
  vi.spyOn(ReadDeliveryStorage.prototype, "writeTable").mockImplementation(function (
    this: ReadDeliveryStorage,
    ...args
  ) {
    const result = writeTable.apply(this, args);
    if (proofPassed && !frozen && args[0].slots.some((value) => value?.state === "pending")) {
      frozen = true;
      if (point === "after-freeze") clock = limit;
    }
    return result;
  });
  const prepare = DatabaseSync.prototype.prepare;
  if (point === "during-sql") {
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      ...args
    ) {
      if (proofPassed && !natural) {
        natural = true;
        const delay = Math.max(1, limit + 20 - wallClock());
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
      }
      return prepare.apply(this, args);
    });
  }
  if (point === "after-markers") {
    const get = StatementSync.prototype.get;
    vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
      this: StatementSync,
      ...args
    ) {
      const result = get.apply(this, args);
      if (proofPassed && !natural && this.sourceSQL.includes("FROM temp.managed_write_markers")) {
        natural = true;
        passMonotonicDeadline();
      }
      return result;
    });
  }
  const exec = DatabaseSync.prototype.exec;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
    this: DatabaseSync,
    ...args
  ) {
    const result = exec.apply(this, args);
    if (this === authorizedDatabase && args[0] === "COMMIT") {
      commits++;
      if (point === "commit-ack-lost") throw new Error("lost SQLite acknowledgement");
    }
    return result;
  });

  const response = await web.write(action, shown.resumeGuard);
  expect(entered).toBe(1);
  const beforeCommit = point !== "before-proof" && point !== "elapsed-before-transaction";
  expect(proofPassed).toBe(beforeCommit);
  expect(frozen).toBe(coordinated && beforeCommit);
  expect(natural).toBe(point === "during-sql" || point === "after-markers");
  if (point === "commit-ack-lost" || point === "transport-timeout") {
    expect(response.status).toBe(point === "commit-ack-lost" ? 409 : 500);
    expect(await response.json()).toMatchObject({ error: expected });
    expect(commits).toBe(1);
    expect((await web.read()).lead).toMatchObject({ paused: false });
    if (point === "commit-ack-lost" && authority && slot)
      expect(() =>
        consumeReadDelivery(host.data, authority.instance, slot, binding, () => "delivered"),
      ).toThrow();
  } else if (expected) {
    expect.soft(response.status).toBe(expected === "access_ended" ? 401 : 409);
    expect.soft(await response.json()).toMatchObject({ error: expected });
    expect.soft(commits).toBe(0);
    expect(readLedger()).toEqual(raw);
    expect((await web.read()).lead).toMatchObject({ paused: true, reason });
    if (authority && slot) {
      expect(inspectReadDeliveryInstance(host.data)).toBe(authority.instance);
      expect(
        consumeReadDelivery(host.data, authority.instance, slot, binding, () => "delivered"),
      ).toBe("delivered");
    }
  } else {
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ resumeOutcome: "applied" });
    expect(commits).toBe(1);
    expect((await web.read()).lead).toMatchObject({ paused: false });
  }
}

for (const action of actions) {
  it.each(scenarios)(`${action} coordinated=%s %s %s → %s`, (...scenario) =>
    runResume(scenario, action),
  );
}

async function timedResumeHost(action: (typeof actions)[number], coordinated: boolean) {
  const host = await createProtectedLeadFixture({ indexedSession: true, coordinated });
  if (action === "reauthorize-if-paused")
    await host.rpc(RUNTIME_METHODS.claudeManaged, {
      operation: "schedule-invalidate",
      deviceId: host.deviceId,
    });
  const web = await pairProtectedLead(host, (envelope) =>
    host.rpc(RUNTIME_METHODS.sessionRequest, envelope),
  );
  const credential = web.service.credentials[0]!;
  const ledger = new DatabaseSync(managedLedgerPath(host.data), { readOnly: true });
  onTestFinished(() => ledger.close());
  const readLedger = () => ({
    lead: ledger
      .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
      .get(host.sessionId),
    gate: ledger
      .prepare("SELECT * FROM lead_report_submit_gates WHERE session_id=?")
      .get(host.sessionId),
    reports: ledger
      .prepare("SELECT * FROM orchestration_report_keys WHERE lead_id=?")
      .all(host.sessionId),
  });
  const setExpiry = (deadline: "account" | "device", expiresAt: number) =>
    changeAuthorization(web.service, {
      edits: [
        [
          credential,
          deadline === "account"
            ? {
                account: {
                  accountId: "paired-fixture",
                  sessionId: "paired-fixture",
                  id: "bound",
                  expiresAt,
                },
              }
            : { expiresAt },
        ],
      ],
      persist: "after",
    });
  return { ...web, host, readLedger, setExpiry };
}

for (const action of actions) {
  it.each([
    ["device", true],
    ["account", true],
    ["device", false],
    ["account", false],
  ] as const)(
    `${action} does not renew known %s expiry on wall rollback (coordinated=%s)`,
    async (deadline, coordinated) => {
      const web = await timedResumeHost(action, coordinated);
      const wall = Date.now.bind(Date);
      const expiresAt = wall() + 10_000;
      await web.setExpiry(deadline, expiresAt);
      const initial = web.readLedger();
      const guard = (await web.read()).lead?.resumeGuard;
      if (!guard) throw new Error("Expected a signed paused state");

      let authorizedDatabase: DatabaseSync | undefined;
      let sawExpiry = false;
      let commits = 0;
      let atCommit = false;
      let firstPermit = true;
      vi.spyOn(Date, "now").mockImplementation(() => (atCommit ? expiresAt : wall()));
      const require = LeadResumeGuards.prototype.require;
      vi.spyOn(LeadResumeGuards.prototype, "require").mockImplementation(function (
        this: LeadResumeGuards,
        ...args
      ) {
        const finish = require.apply(this, args);
        authorizedDatabase = args[0];
        if (!firstPermit) return finish;
        firstPermit = false;
        return (database) => {
          atCommit = true;
          try {
            return finish(database);
          } catch (error) {
            sawExpiry = error instanceof Error && error.message === "access_ended";
            throw error;
          } finally {
            atCommit = false;
          }
        };
      });
      const exec = DatabaseSync.prototype.exec;
      vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
        this: DatabaseSync,
        ...args
      ) {
        const result = exec.apply(this, args);
        if (this === authorizedDatabase && args[0] === "COMMIT") commits++;
        return result;
      });
      const wakeWorkers = vi.spyOn(WorkerAdmissionObservation.prototype, "reset");

      const first = await web.write(action, guard);
      expect.soft(sawExpiry).toBe(true);
      expect.soft(first.status).toBe(401);
      expect.soft(await first.json()).toMatchObject({ error: "access_ended" });
      expect(wall()).toBeLessThan(expiresAt);

      expect.soft((await web.read()).lead?.resumeGuard).toBeUndefined();
      const second = await web.write(action, guard);
      expect.soft(second.status).toBe(401);
      expect.soft(await second.json()).toMatchObject({ error: "access_ended" });
      expect.soft(commits).toBe(0);
      expect.soft(web.readLedger()).toEqual(initial);
      expect.soft(wakeWorkers).not.toHaveBeenCalledWith(web.host.sessionId);

      await web.setExpiry(deadline, wall() + 60_000);
      const renewed = (await web.read()).lead?.resumeGuard;
      expect(renewed?.pauseId).toBe(guard.pauseId);
      expect(renewed?.context).not.toBe(guard.context);
      if (!renewed) throw new Error("Expected a new proof after authorization renewal");
      const old = await web.write(action, guard);
      expect(old.status).toBe(409);
      expect(await old.json()).toMatchObject({ error: "stale_state" });
      const resumed = await web.write(action, renewed);
      expect(resumed.status).toBe(200);
      expect(await resumed.json()).toMatchObject({ resumeOutcome: "applied" });
      expect(commits).toBe(1);
      expect(wakeWorkers).toHaveBeenCalledExactlyOnceWith(web.host.sessionId);
    },
  );

  it(`${action} spends the earlier monotonic authorization budget across requests`, async () => {
    const web = await timedResumeHost(action, true);
    const expiresAt = Date.now() + 10_000;
    await web.setExpiry("device", expiresAt);
    const shown = (await web.read()).lead?.resumeGuard;
    if (!shown) throw new Error("Expected a signed paused state");
    const initial = web.readLedger();
    const monotonic = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => monotonic() + 11_000);

    expect(Date.now()).toBeLessThan(expiresAt);
    const response = await web.write(action, shown);
    expect.soft(response.status).toBe(401);
    expect.soft(await response.json()).toMatchObject({ error: "access_ended" });
    expect.soft((await web.read()).lead?.resumeGuard).toBeUndefined();
    expect(web.readLedger()).toEqual(initial);
  });

  it(`${action} can use the same proof on a fresh attempt after the dispatch budget elapsed`, async () => {
    const web = await timedResumeHost(action, true);
    const shown = (await web.read()).lead?.resumeGuard;
    if (!shown) throw new Error("Expected a signed paused state");
    const initial = web.readLedger();
    let atCommit: number | undefined;
    const wall = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => atCommit ?? wall());
    const require = LeadResumeGuards.prototype.require;
    vi.spyOn(LeadResumeGuards.prototype, "require").mockImplementationOnce(function (
      this: LeadResumeGuards,
      ...args
    ) {
      const finish = require.apply(this, args);
      return (database) => {
        atCommit = args[5].authority.paired?.dispatchUntil;
        try {
          return finish(database);
        } finally {
          atCommit = undefined;
        }
      };
    });
    const expiredAttempt = await web.write(action, shown);
    expect(expiredAttempt.status).toBe(409);
    expect(await expiredAttempt.json()).toMatchObject({ error: "stale_state" });
    expect(web.readLedger()).toEqual(initial);
    expect((await web.read()).lead?.resumeGuard).toEqual(shown);
    const freshAttempt = await web.write(action, shown);
    expect(freshAttempt.status).toBe(200);
    expect(await freshAttempt.json()).toMatchObject({ resumeOutcome: "applied" });
  });
}
