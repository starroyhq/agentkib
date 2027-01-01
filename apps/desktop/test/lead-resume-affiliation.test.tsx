// @vitest-environment node
import "@testing-library/jest-dom/vitest";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterAll, afterEach, expect, it, onTestFinished, vi } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import type { ProjectAgentStatus } from "@agentkib/web-client";
import { BackendStore } from "../../../packages/backend/src/store";
import { LeadResumeGuards } from "../../../packages/backend/src/orchestration/lead-resume-guard";
import { WorkerAdmissionObservation } from "../../../packages/backend/src/orchestration/worker-admission-observation";
import { WebAccessService } from "../electron/main/web/service";
import { createProtectedLeadFixture } from "./fixtures/protected-lead-resume";

const dom = await builtinEnvironments.jsdom.setup(globalThis, {});
await import("../src/test/test-setup");
const { act, cleanup, fireEvent, within } = await import("@testing-library/react");
const { ProjectAgentPanel } = await import("@agentkib/session-ui");
const { desktopProjectAgentClient } =
  await import("../src/features/sessions/conversation/features/sessions/project-agent-adapter");
const { render } = await import("../src/features/sessions/conversation/desktop-reader-test-utils");
const bridge = window.agentkibDesktop;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Object.defineProperty(window, "agentkibDesktop", { configurable: true, value: bridge });
  vi.restoreAllMocks();
});
afterAll(() => dom.teardown(globalThis));

async function catalogCompetitor(data: string, workspaceId: string, nativeId: string) {
  const completion = new SharedArrayBuffer(4);
  const state = new Int32Array(completion);
  const writer = new Worker(new URL("./fixtures/lead-resume-catalog-writer.mjs", import.meta.url), {
    workerData: { data, workspaceId, nativeId, completion },
    execArgv: [],
  });
  const exited = once(writer, "exit");
  onTestFinished(async () => {
    writer.postMessage("close");
    const deadline = setTimeout(() => void writer.terminate(), 2_000);
    try {
      await exited;
    } finally {
      clearTimeout(deadline);
    }
  });
  expect(await Promise.race([once(writer, "message"), exited])).toEqual(["ready"]);
  return () => {
    Atomics.store(state, 0, 0);
    writer.postMessage("publish");
    expect(Atomics.wait(state, 0, 0, 3_000)).not.toBe("timed-out");
    return Atomics.load(state, 0);
  };
}

it.each([
  ["same affiliation", false],
  ["metadata refresh", false],
  ["complete index refresh", false],
  ["full refresh with retained session", false],
  ["unscoped full refresh", false],
  ["unassigned session moved away and back", false],
  ["Lead moved", true],
  ["Lead moved away and back", true],
  ["Worker moved away and back", true],
  ["directory writer holds the reservation", true],
  ["directory busy followed by a late read and a denied refresh", true],
  ["reply lost while the original command is in flight", false],
  ["Lead moved and returned during presentation", false],
  ["policy changed and restored during presentation", false],
  ["pause changed and recreated during presentation", false],
  ["first guard absent during presentation", false],
  ["independent writer just after proof", false],
  ["independent writer just before ledger commit", false],
] as const)(
  "consumes the displayed pause only for continuous workspace affiliation: %s",
  async (change, stale) => {
    const workerNativeId = randomUUID();
    const host = await createProtectedLeadFixture({
      indexedSession: true,
      deviceId: "agentkib-local-owner",
      additionalWorkers: [
        { sessionId: "worker", workspaceId: "workspace", nativeId: workerNativeId },
      ],
    });
    const { sessionId, workspaceId } = host;
    const store = new BackendStore(join(host.data, "agentkib.db"));
    const otherWorkspace = "other-workspace";
    const unassignedNativeId = randomUUID();
    const directory = join(host.directory, "other-workspace");
    const initiated = vi.fn();
    const checkedSources = vi.fn();
    const delivered = vi.fn();
    const observations = vi.fn<(status: ProjectAgentStatus) => void>();
    const attempt = vi.fn<(outcome: number) => void>();
    const readRace = change.startsWith("directory busy");
    const held = readRace || change === "directory writer holds the reservation";
    const replyLost = change.startsWith("reply lost");
    const enteredHost = Promise.withResolvers<void>();
    const continueOriginal = Promise.withResolvers<void>();
    const originalDelivered = Promise.withResolvers<unknown>();
    onTestFinished(continueOriginal.resolve);
    const busyReply = Promise.withResolvers<void>();
    const deliverBusy = Promise.withResolvers<void>();
    const oldStatus = Promise.withResolvers<void>();
    const deliverOldStatus = Promise.withResolvers<void>();
    const freshStatus = Promise.withResolvers<void>();
    const denyRefresh = Promise.withResolvers<void>();
    let raceStage = 0;
    let publish: (() => number) | undefined;
    let commandSettled = Promise.withResolvers<void>();
    const displaySettled = Promise.withResolvers<void>();
    const observedSession = (nativeId: string, title: string) => ({
      native_ref: nativeId,
      agent: "claude-code" as const,
      title,
      created_at: null,
      updated_at: null,
      message_count: 1,
      git_branch: null,
      archived: false,
      sidechain: false,
      availability: "readable" as const,
      origin: "interactive" as const,
    });
    const sync = (target: string, title: string, nativeId = host.nativeId, complete = false) => {
      store.sessions.sync(
        target,
        "claude-code",
        [observedSession(nativeId, title)],
        complete,
        undefined,
        [],
        complete ? [nativeId] : undefined,
      );
      expect(store.sessions.get(store.sessions.id("claude-code", nativeId))?.workspace_id).toBe(
        target,
      );
    };
    const service = new WebAccessService({
      dataDir: join(host.directory, "web"),
      staticDir: host.directory,
      scopeRuntime: () => host.handshake,
      verifiedClaudeManaged: true,
      sessionRequest: async (envelope) => {
        const input = envelope.host.request;
        if (input.operation === "lead-resume-if-paused") {
          initiated(input);
          if (replyLost && initiated.mock.calls.length === 1) {
            enteredHost.resolve();
            await continueOriginal.promise;
          }
        }
        if (input.operation === "lead-resume-if-paused" && initiated.mock.calls.length === 1) {
          if (change === "metadata refresh") sync(workspaceId, "Reindexed title");
          if (change === "complete index refresh")
            sync(workspaceId, "Reindexed title", host.nativeId, true);
          if (
            change === "full refresh with retained session" ||
            change === "unscoped full refresh"
          ) {
            const retained = change === "full refresh with retained session";
            store.sessions.sync(
              workspaceId,
              "claude-code",
              [
                observedSession(host.nativeId, "Refreshed Lead"),
                observedSession(workerNativeId, "Refreshed Worker"),
                ...(!retained ? [observedSession(unassignedNativeId, "Refreshed other")] : []),
              ],
              true,
              undefined,
              retained
                ? { sessions: [store.sessions.id("claude-code", unassignedNativeId)] }
                : undefined,
            );
            for (const nativeId of [host.nativeId, workerNativeId, unassignedNativeId])
              expect(
                store.sessions.get(store.sessions.id("claude-code", nativeId))?.workspace_id,
              ).toBe(workspaceId);
          }
          if (change === "Lead moved" || change === "Lead moved away and back") {
            sync(otherWorkspace, "Moved Lead");
            if (change === "Lead moved away and back") sync(workspaceId, "Protected Lead");
          }
          if (
            change === "Worker moved away and back" ||
            change === "unassigned session moved away and back"
          ) {
            const nativeId =
              change === "Worker moved away and back" ? workerNativeId : unassignedNativeId;
            sync(otherWorkspace, "Moved session", nativeId);
            sync(workspaceId, "Returned session", nativeId);
          }
        }
        const lock =
          held && input.operation === "lead-resume-if-paused" && initiated.mock.calls.length === 1;
        if (lock) store.sql.database.exec("BEGIN IMMEDIATE");
        let result: ProjectAgentStatus;
        try {
          result = await host.rpc<ProjectAgentStatus>(RUNTIME_METHODS.sessionRequest, envelope);
        } finally {
          if (lock) store.sql.database.exec("ROLLBACK");
        }
        if (input.operation === "lead-status") {
          observations(result);
          displaySettled.resolve();
        }
        return result;
      },
      receiptRequest: async () => ({ found: false }),
    });
    try {
      await mkdir(directory);
      store.sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
        otherWorkspace,
        directory,
        "Second workspace",
        "healthy",
        new Date().toISOString(),
      );
      sync(workspaceId, "Unassigned session", unassignedNativeId);
      await host.leadRequest({ operation: "lead-resume" });
      await host.leadRequest({
        operation: "lead-assign-workers",
        workers: host.workers.map((worker) => worker.sessionId),
      });
      if (!change.startsWith("first guard absent"))
        await host.leadRequest({ operation: "lead-pause" });
      await service.initialize();
      if (
        change === "independent writer just after proof" ||
        change === "independent writer just before ledger commit"
      ) {
        const compete = await catalogCompetitor(host.data, otherWorkspace, host.nativeId);
        publish = compete;
        let verified = false;
        const prove = LeadResumeGuards.prototype.require;
        vi.spyOn(LeadResumeGuards.prototype, "require").mockImplementation(function (
          this: LeadResumeGuards,
          ...args
        ) {
          const affiliation = args[3];
          if (!affiliation) throw new Error("Expected the real affiliation witness");
          const validate = affiliation.validateSources;
          affiliation.validateSources = () => {
            checkedSources();
            return validate();
          };
          const permit = prove.apply(this, args);
          if (change === "independent writer just after proof") attempt(compete());
          else verified = true;
          return permit;
        });
        const exec = DatabaseSync.prototype.exec;
        vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(
          function (this: DatabaseSync, sql) {
            if (
              verified &&
              sql === "COMMIT" &&
              this.prepare("PRAGMA database_list").get()?.file ===
                join(host.data, "codex-managed", "executions.sqlite")
            ) {
              verified = false;
              attempt(compete());
            }
            return exec.call(this, sql);
          },
        );
      }
      const request = async (input: Record<string, unknown>) => {
        if (
          replyLost &&
          input.operation === "lead-resume-if-paused" &&
          !initiated.mock.calls.length
        ) {
          void service.localClaude(input).then(originalDelivered.resolve, originalDelivered.reject);
          await enteredHost.promise;
          commandSettled.resolve();
          throw new Error("response stream closed after dispatch");
        }
        if (readRace && input.operation === "lead-status" && raceStage === 1) {
          raceStage = 2;
          const value = await service.localClaude(input);
          oldStatus.resolve();
          await deliverOldStatus.promise;
          return value;
        }
        if (readRace && input.operation === "lead-status" && raceStage === 3) {
          raceStage = 4;
          freshStatus.resolve();
          await denyRefresh.promise;
          throw new Error("workspace_not_authorized");
        }
        const result = await service.localClaude(input);
        if (input.operation === "lead-resume-if-paused") {
          delivered(result);
          if (readRace && raceStage === 0) {
            raceStage = 1;
            busyReply.resolve();
            await deliverBusy.promise;
            raceStage = 3;
          }
          commandSettled.resolve();
        }
        return result;
      };
      Object.defineProperty(window, "agentkibDesktop", {
        configurable: true,
        value: { ...bridge, claude: { request } },
      });
      const panel = () => (
        <ProjectAgentPanel
          locale="en-US"
          selected={sessionId}
          choose={() => undefined}
          formatCatalogTime={(value) => value}
          client={desktopProjectAgentClient}
        />
      );
      const projecting = change.endsWith("during presentation");
      const firstWorker = Promise.withResolvers<void>();
      const releaseWorker = Promise.withResolvers<void>();
      onTestFinished(releaseWorker.resolve);
      if (projecting) {
        const overview = WorkerAdmissionObservation.prototype.overview;
        let first = true;
        vi.spyOn(WorkerAdmissionObservation.prototype, "overview").mockImplementation(
          async function (this: WorkerAdmissionObservation, ...args) {
            const worker = await overview.apply(this, args);
            if (first) {
              first = false;
              firstWorker.resolve();
              await releaseWorker.promise;
            }
            return worker;
          },
        );
      }
      if (readRace) vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const opened = render(panel());
      const view = within(document.body);
      if (projecting) {
        await act(async () => {
          await firstWorker.promise;
          const direct = (operation: string, params?: Record<string, unknown>) =>
            host.rpc<ProjectAgentStatus>(RUNTIME_METHODS.sessionRequest, {
              host: {
                target: "claude-code",
                request: { sessionId, deviceId: "agentkib-local-owner", operation, ...params },
              },
            });
          const before = (await direct("lead-status")).lead;
          expect(before).toBeDefined();
          if (change.startsWith("policy")) {
            const maxAutoTurns = before!.scope.maxAutoTurns;
            await direct("lead-update", { scope: { maxAutoTurns: 17 } });
            await direct("lead-update", { scope: { maxAutoTurns } });
          } else if (change.startsWith("pause")) {
            expect(before?.resumeGuard).toBeDefined();
            const proof = before!.resumeGuard!;
            expect(
              await direct("lead-resume-if-paused", {
                expectedPauseId: proof.pauseId,
                expectedContext: proof.context,
              }),
            ).toMatchObject({ resumeOutcome: "applied" });
            await direct("lead-pause");
          } else if (change.startsWith("first guard absent")) {
            expect(before?.resumeGuard).toBeUndefined();
            await direct("lead-pause");
          } else {
            sync(otherWorkspace, "Moved Lead");
            sync(workspaceId, "Returned Lead");
          }
          const after = (await direct("lead-status")).lead;
          expect(after?.resumeGuard?.context).toEqual(expect.any(String));
          expect(after?.resumeGuard?.context).not.toBe(before?.resumeGuard?.context);
          releaseWorker.resolve();
          await displaySettled.promise;
        });
        expect(observations.mock.lastCall?.[0].lead?.resumeGuard).toBeUndefined();
        expect(view.queryByRole("button", { name: "Resume delegation" })).not.toBeInTheDocument();
        expect(initiated).not.toHaveBeenCalled();
        opened.unmount();
        render(panel());
      }
      const button = await view.findByRole("button", { name: "Resume delegation" });
      const shown = observations.mock.lastCall?.[0].lead?.resumeGuard;
      expect(shown).toBeDefined();
      await act(async () => {
        fireEvent.click(button);
        if (replyLost) fireEvent.click(button);
        if (readRace) {
          await busyReply.promise;
          vi.advanceTimersByTime(5_000);
          await oldStatus.promise;
          deliverBusy.resolve();
        }
        await commandSettled.promise;
      });
      expect(initiated).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          expectedPauseId: shown?.pauseId,
          expectedContext: shown?.context,
        }),
      );
      if (readRace) {
        await freshStatus.promise;
        await act(async () => deliverOldStatus.resolve());
        expect(view.queryByRole("button", { name: "Resume delegation" })).not.toBeInTheDocument();
        await act(async () => denyRefresh.resolve());
        expect(view.queryByRole("button", { name: "Resume delegation" })).not.toBeInTheDocument();
        await act(async () => vi.advanceTimersByTime(5_000));
      }
      const state = (await request({ sessionId, operation: "lead-status" })) as ProjectAgentStatus;
      if (replyLost) {
        expect(state.lead?.paused).toBe(true);
        expect(state.lead?.resumeGuard?.context).toBe(shown?.context);
        expect(await view.findByRole("alert")).toHaveTextContent("Outcome unconfirmed");
        expect(view.queryByRole("button", { name: "Resume delegation" })).not.toBeInTheDocument();
        opened.unmount();
        await act(async () => {
          render(panel());
        });
        expect(view.queryByRole("button", { name: "Resume delegation" })).not.toBeInTheDocument();
        expect(initiated).toHaveBeenCalledTimes(1);
        continueOriginal.resolve();
        expect(await originalDelivered.promise).toMatchObject({ resumeOutcome: "applied" });
        const final = (await request({
          sessionId,
          operation: "lead-status",
        })) as ProjectAgentStatus;
        expect(final.lead?.paused).toBe(false);
        expect(initiated).toHaveBeenCalledTimes(1);
        return;
      }
      if (stale) {
        expect(state.lead?.paused).toBe(true);
        expect(delivered).toHaveBeenCalledExactlyOnceWith({ error: "stale_state" });
        expect(await view.findByText(/Delegation state changed/)).toBeVisible();
        if (held || change.endsWith("away and back")) {
          expect(state.lead?.resumeGuard).toMatchObject({ pauseId: shown?.pauseId });
          if (held) expect(state.lead?.resumeGuard?.context).toBe(shown?.context);
          else expect(state.lead?.resumeGuard?.context).not.toBe(shown?.context);
          expect(initiated).toHaveBeenCalledTimes(1);
          const again = await view.findByRole("button", { name: "Resume delegation" });
          commandSettled = Promise.withResolvers<void>();
          await act(async () => {
            fireEvent.click(again);
            await commandSettled.promise;
          });
          expect(initiated).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
              expectedPauseId: state.lead?.resumeGuard?.pauseId,
              expectedContext: state.lead?.resumeGuard?.context,
            }),
          );
          expect(delivered).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ resumeOutcome: "applied" }),
          );
        }
      } else {
        expect(state.lead?.paused).toBe(false);
        expect(delivered).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ resumeOutcome: "applied" }),
        );
      }
      if (publish) {
        expect(attempt).toHaveBeenCalledExactlyOnceWith(2);
        expect(checkedSources).toHaveBeenCalledOnce();
        expect(store.sessions.get(sessionId)?.workspace_id).toBe(workspaceId);
        expect(publish()).toBe(1);
        expect(store.sessions.get(sessionId)?.workspace_id).toBe(otherWorkspace);
      }
    } finally {
      continueOriginal.resolve();
      deliverBusy.resolve();
      deliverOldStatus.resolve();
      denyRefresh.resolve();
      cleanup();
      await service.dispose();
      store.close();
    }
  },
  15_000,
);
