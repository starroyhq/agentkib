// @vitest-environment node
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import type { ProjectAgentStatus } from "@agentkib/web-client";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ActiveAssignmentAdmissions } from "../../../packages/backend/src/orchestration-assignment";
import { LeadResumeGuards } from "../../../packages/backend/src/orchestration/lead-resume-guard";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import {
  consumeReadDelivery,
  inspectReadDeliveryInstance,
} from "../../../packages/backend/src/sessions/read-delivery-coordination";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import { ReadDeliveryStorage } from "../../../packages/backend/src/sessions/read-delivery-storage";
import { WebAccessService } from "../electron/main/web/service";
import { createProtectedLeadFixture } from "./fixtures/protected-lead-resume";

afterEach(() => vi.restoreAllMocks());

type Host = Awaited<ReturnType<typeof createProtectedLeadFixture>>;
type Guard = NonNullable<NonNullable<ProjectAgentStatus["lead"]>["resumeGuard"]>;

async function pair(
  host: Host,
  sessionRequest: NonNullable<WebAccessService["options"]["sessionRequest"]>,
) {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback address");
  await new Promise<void>((done) => listener.close(() => done()));
  const origin = `http://127.0.0.1:${address.port}`;
  const service = new WebAccessService({
    dataDir: join(host.directory, "web"),
    staticDir: host.directory,
    scopeRuntime: () => host.handshake,
    runtimeRequest: (params) => host.rpc(RUNTIME_METHODS.webRequest, params),
    supportsCatalogScope: true,
    workspaceRequest: async () => [{ id: host.workspaceId, name: "Fixture", path: host.workspace }],
    verifiedClaudeManaged: true,
    sessionRequest,
  });
  onTestFinished(() => service.dispose());
  await service.initialize();
  await service.request({
    operation: "configure",
    enabled: true,
    port: address.port,
    externalOrigin: "",
    experimentalEnabled: true,
    allowedWorkspaceIds: [host.workspaceId],
  });
  const api = `${origin}/api/web/v1`;
  const access = await fetch(`${api}/access`);
  const { csrfToken } = (await access.json()) as { csrfToken: string };
  const headers = {
    Cookie: access.headers.getSetCookie()[0]!.split(";")[0]!,
    Origin: origin,
    "X-CSRF-Token": csrfToken,
    "X-AgentKib-Protocol": "2",
    "Content-Type": "application/json",
  };
  const pairing = await service.request({ operation: "generate-code", access: "full" });
  const paired = await fetch(`${api}/pair`, {
    method: "POST",
    headers,
    body: JSON.stringify({ code: pairing.code!.value, name: "Paired deadline fixture" }),
  });
  expect(await paired.json()).toMatchObject({ status: "approved" });
  expect(await (await fetch(`${api}/access`, { headers })).json()).toMatchObject({
    status: "approved",
    projectAgentResumeGuardVersion: 1,
  });
  const statusUrl = `${api}/managed/project-agent?sessionId=${encodeURIComponent(host.sessionId)}`;
  return {
    read: async () => {
      const response = await fetch(statusUrl, { headers });
      const body = (await response.json()) as ProjectAgentStatus;
      expect(response.status, JSON.stringify(body)).toBe(200);
      return body;
    },
    write: (operation: string, guard: Guard) =>
      fetch(`${api}/managed/project-agent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          operation,
          sessionId: host.sessionId,
          expectedPauseId: guard.pauseId,
          expectedContext: guard.context,
        }),
      }),
  };
}

const scenarios = [
  [false, "stable", "authorization", undefined],
  [false, "after-proof", "authorization", "access_ended"],
  [false, "after-proof", "dispatch", "stale_state"],
  [true, "stable", "authorization", undefined],
  [true, "before-proof", "authorization", "access_ended"],
  [true, "after-freeze", "authorization", "access_ended"],
  [true, "after-freeze", "dispatch", "stale_state"],
  [true, "during-sql", "dispatch", "stale_state"],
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
  const web = await pair(host, async (envelope) => {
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
  expect(natural).toBe(point === "during-sql");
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
