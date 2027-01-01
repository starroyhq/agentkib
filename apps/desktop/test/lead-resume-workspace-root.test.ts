// @vitest-environment node
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { LeadResumeGuards } from "../../../packages/backend/src/orchestration/lead-resume-guard";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import { WebReadRequests } from "../../../packages/backend/src/web-read";
import { pairProtectedLead } from "./fixtures/paired-protected-lead-resume";
import { createProtectedLeadFixture } from "./fixtures/protected-lead-resume";

afterEach(() => vi.restoreAllMocks());

const scenarios = [
  [false, "content"],
  [false, "retargeted"],
  [false, "missing then restored"],
  [false, "lost before COMMIT"],
  [true, "content"],
  [true, "retargeted"],
  [true, "retargeted then restored"],
  [true, "same-name replacement"],
  [true, "missing then restored"],
  [true, "lost before COMMIT"],
  [true, "Worker root"],
] as const;

describe.each(["resume-if-paused", "reauthorize-if-paused"] as const)("%s", (action) => {
  it.each(scenarios)(
    "binds the physical root with coordinated=%s: %s",
    async (coordinated, change) => {
      const workerRoot = change === "Worker root";
      const host = await createProtectedLeadFixture({
        indexedSession: true,
        coordinated,
        sessionIndexEnabled: true,
        additionalWorkers: workerRoot
          ? [{ sessionId: "worker", workspaceId: "worker-workspace" }]
          : [],
      });
      if (workerRoot) {
        await host.leadRequest({ operation: "lead-resume" });
        await host.leadRequest({
          operation: "lead-assign-workers",
          workers: ["worker"],
          deviceId: "agentkib-local-owner",
        });
        await host.leadRequest({
          operation: "lead-resume",
          authorizedWorkspaceIds: [...host.workspaces.keys()],
        });
        await host.leadRequest({ operation: "lead-pause" });
      }
      if (action === "reauthorize-if-paused") {
        await host.rpc(RUNTIME_METHODS.claudeManaged, {
          operation: "schedule-invalidate",
          deviceId: host.deviceId,
        });
      }
      // Model a formerly managed Lead/Worker that remains in the catalog. Retain the actual
      // registration, identities, pairing and transport while exercising the index-only proof.
      for (const id of [host.sessionId, ...host.workers.map(({ sessionId }) => sessionId)])
        rmSync(join(host.data, "claude-managed", id + ".json"), { force: true });

      const web = await pairProtectedLead(host, (request) =>
        host.rpc(RUNTIME_METHODS.sessionRequest, request),
      );
      const lead = async () => (await web.read()).lead;
      const shown = await lead();
      expect(shown?.reason).toBe(
        action === "resume-if-paused" ? "user-paused" : "authorization-changed",
      );
      const initial = shown?.resumeGuard;
      if (!initial) throw new Error("Expected a resolver to sign the indexed pause");
      const ledger = new DatabaseSync(managedLedgerPath(host.data), { readOnly: true });
      onTestFinished(() => ledger.close());
      const read = () => ({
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
      const before = read();
      const wake = vi.spyOn(WebReadRequests.prototype, "resumeDueUsageLimit");
      const root = workerRoot ? host.workspaces.get("worker-workspace")! : host.workspace;
      const parked = join(host.directory, "parked-root");
      const replacement = join(host.directory, "replacement-root");
      const move = () => renameSync(root, parked);
      const restore = () => renameSync(parked, root);
      const retarget = () => {
        move();
        mkdirSync(replacement);
        symlinkSync(replacement, root, "junction");
      };

      let verified = false;
      let transaction: DatabaseSync | undefined;
      if (change === "lost before COMMIT") {
        const requireGuard = LeadResumeGuards.prototype.require;
        vi.spyOn(LeadResumeGuards.prototype, "require").mockImplementation(function (
          this: LeadResumeGuards,
          ...args
        ) {
          const permit = requireGuard.apply(this, args);
          if (!verified) {
            verified = true;
            transaction = args[0];
            move();
          }
          return permit;
        });
      } else if (change === "missing then restored") {
        move();
        expect((await lead())?.resumeGuard).toBeUndefined();
        restore();
      } else if (change === "same-name replacement") {
        move();
        mkdirSync(root);
      } else if (change === "content") {
        writeFileSync(join(root, "unrelated-output.txt"), "retained");
        expect((await lead())?.resumeGuard).toEqual(initial);
      } else {
        retarget();
        if (change === "retargeted then restored") {
          expect.soft((await lead())?.resumeGuard?.context).not.toBe(initial.context);
          rmSync(root);
          restore();
        }
      }
      const exec = DatabaseSync.prototype.exec;
      const commit = vi.fn();
      vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(
        function (this: DatabaseSync, sql) {
          if (this === transaction && sql === "COMMIT") commit();
          return exec.call(this, sql);
        },
      );

      const response = await web.write(action, initial);
      if (change === "content") {
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ resumeOutcome: "applied" });
        expect(wake).toHaveBeenCalledExactlyOnceWith(host.sessionId);
        return;
      }
      expect.soft(response.status).toBe(409);
      expect.soft(await response.json()).toMatchObject({ error: "stale_state" });
      expect.soft(read()).toEqual(before);
      expect.soft(wake).not.toHaveBeenCalled();
      if (change === "lost before COMMIT") {
        expect(verified).toBe(true);
        expect.soft(commit).not.toHaveBeenCalled();
        restore();
      }
      const fresh = (await lead())?.resumeGuard;
      expect(fresh?.pauseId).toBe(initial.pauseId);
      expect(fresh?.context).not.toBe(initial.context);
      const again = await web.write(action, fresh!);
      const result = await again.json();
      expect(again.status, JSON.stringify(result)).toBe(200);
      expect(result).toMatchObject({ resumeOutcome: "applied" });
      expect(wake).toHaveBeenCalledExactlyOnceWith(host.sessionId);
    },
  );
});
