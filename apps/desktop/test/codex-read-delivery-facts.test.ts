// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  openManagedLedger,
  readManagedRecord,
  saveManagedRecord,
} from "../../../packages/backend/src/managed-ledger";
import { fixture, nativeId } from "./fixtures/codex-auto-continue";
import { withDestination } from "./fixtures/codex-read-delivery-destination";

type Fixture = ReturnType<typeof fixture>;

function changeUnrelatedRecord(f: Fixture) {
  const original = readManagedRecord(f.root, f.summary.id)!;
  saveManagedRecord(f.root, { ...original, id: "unrelated-session", native_id: null });
}

function queuePath(f: Fixture, family = "managed") {
  return "/" + family + "/queue?sessionId=" + f.summary.id;
}

const originalEntry = "Original paused item";
describe.each(["paired HTTP", "paired WebSocket", "desktop direct"] as const)(
  "protected Codex delivery facts via %s",
  (transport) => {
    it.each(["read", "prepare"] as const)(
      "rejects an old running capability after the resident round completes at %s",
      async (stage) => {
        const idle = Promise.withResolvers<void>();
        let changed = false;
        const f = fixture(false, undefined, {}, (_id, _type, _data, live) => {
          if (changed && live.status === "idle") idle.resolve();
        });
        f.setServerUserAgent("agentkib/0.167.0");
        expect(await f.send()).toMatchObject({ accepted: true });
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || changed) return;
            changed = true;
            f.servers.at(-1)!.complete();
            return idle.promise.then(() => {
              expect(readManagedRecord(f.root, f.summary.id)).toMatchObject({
                snapshot: { status: "idle" },
              });
            });
          },
          async (read) => {
            const path = "/managed/capabilities?sessionId=" + f.summary.id;
            expect(await read(path)).toEqual({
              status: 409,
              body: { error: "session-unavailable" },
            });
            expect(changed).toBe(true);
            expect(await read(path)).toMatchObject({
              status: 200,
              body: {
                status: "idle",
                features: {
                  stop: { available: false },
                  steer: { available: false },
                  send: { available: true },
                },
              },
            });
          },
        );
      },
    );

    it.each(
      (["read", "prepare"] as const).flatMap((stage) =>
        (["stable", "cancel", "continue", "round trip"] as const).map((action) => ({
          stage,
          action,
        })),
      ),
    )(
      "settles quota action $action after $stage evidence while the queue remains paused",
      async ({ stage, action }) => {
        const armed = Promise.withResolvers<void>();
        const f = fixture(false, undefined, {}, (_id, _type, _data, live) => {
          const view = live.usageLimit;
          if (
            view &&
            typeof view === "object" &&
            "continueAt" in view &&
            typeof view.continueAt === "number"
          )
            armed.resolve();
        });
        f.setServerUserAgent("agentkib/0.167.0");
        const resetsAt = Math.floor(Date.now() / 1000) + 3600;
        f.setRateLimits({
          rateLimits: {
            primary: { usedPercent: 100, windowDurationMins: 300, resetsAt },
            secondary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: resetsAt + 86_400 },
            planType: "plus",
          },
        });
        expect(await f.send()).toMatchObject({ accepted: true });
        const server = f.servers.at(-1)!;
        const error = {
          message: "You've hit your usage limit. Try again at 3:05 PM.",
          codexErrorInfo: "usageLimitExceeded",
        };
        server.emit("notification", {
          method: "error",
          params: { threadId: nativeId, turnId: "new-turn", willRetry: false, error },
        });
        server.complete({ status: "failed", error });
        await armed.promise;

        const choose = async (choice: "cancel" | "continue") => {
          const { runtimeBootId, revision: expectedRevision } = await f.live();
          expect(
            await f.web.managedControl({
              operation: `usage-limit-${choice}`,
              sessionId: f.summary.id,
              requestId: randomUUID(),
              deviceId: "fixture",
              runtimeBootId,
              expectedRevision,
              experimentalEnabled: true,
            }),
          ).toMatchObject({ accepted: true, completed: true });
        };
        if (action === "continue") await choose("cancel");
        const turnStarts = () => f.requests.filter(({ method }) => method === "turn/start").length;
        expect(turnStarts()).toBe(1);
        const runnerStarts = f.start.mock.calls.length;
        let changePending = false;
        let observed = 0;
        await withDestination(
          f,
          transport,
          (when) => {
            if (!changePending || when !== stage) return;
            changePending = false;
            observed++;
            if (action === "round trip") return choose("cancel").then(() => choose("continue"));
            if (action !== "stable") return choose(action);
          },
          async (read) => {
            const capabilities = () => read("/managed/capabilities?sessionId=" + f.summary.id);
            const expectedActions = (canCancel: boolean) => ({
              status: 200,
              body: {
                features: {
                  "usage-limit-cancel": { available: canCancel },
                  "usage-limit-continue": { available: !canCancel },
                },
              },
            });
            const pausedQueue = { status: 200, body: { paused: true } };
            expect(await read(queuePath(f))).toMatchObject(pausedQueue);
            expect(await capabilities()).toMatchObject(expectedActions(action !== "continue"));
            changePending = true;
            const old = await capabilities();
            expect(observed).toBe(1);
            expect(await capabilities()).toMatchObject(expectedActions(action !== "cancel"));
            expect(await read(queuePath(f))).toMatchObject(pausedQueue);
            expect(turnStarts()).toBe(1);
            expect(f.start).toHaveBeenCalledTimes(runnerStarts);
            if (action === "stable") expect(old).toMatchObject(expectedActions(true));
            else expect(old).toEqual({ status: 409, body: { error: "session-unavailable" } });
          },
        );
      },
    );

    it("retains capability after an unrelated ledger commit at prepare", async () => {
      const f = fixture();
      expect(await f.send()).toMatchObject({ accepted: true });
      let changed = false;
      await withDestination(
        f,
        transport,
        (when) => {
          if (when === "prepare" && !changed) {
            changed = true;
            changeUnrelatedRecord(f);
          }
        },
        async (read) => {
          expect(await read("/managed/capabilities?sessionId=" + f.summary.id)).toMatchObject({
            status: 200,
            body: { status: "running", features: { stop: { available: true } } },
          });
          expect(changed).toBe(true);
        },
      );
    });

    it.each(["same", "native binding", "released binding"] as const)(
      "checks the managed binding at prepare: %s",
      async (change) => {
        const f = fixture();
        expect(await f.send()).toMatchObject({ accepted: true });
        const original = readManagedRecord(f.root, f.summary.id)!;
        let armed = false;
        await withDestination(
          f,
          transport,
          (stage) => {
            if (stage !== "prepare" || !armed) return;
            armed = false;
            if (change === "native binding")
              saveManagedRecord(f.root, { ...original, native_id: randomUUID() });
            if (change === "released binding")
              saveManagedRecord(f.root, { ...original, released: true });
            saveManagedRecord(f.root, original);
          },
          async (read) => {
            const path = "/managed/capabilities?sessionId=" + f.summary.id;
            const healthy = { status: 200, body: { features: { stop: { available: true } } } };
            expect(await read(path)).toMatchObject(healthy);
            armed = true;
            const result = await read(path);
            if (change === "same") expect(result).toMatchObject(healthy);
            else expect(result).toEqual({ status: 409, body: { error: "session-unavailable" } });
            expect(armed).toBe(false);
            expect(await read(path)).toMatchObject(healthy);
          },
        );
      },
    );

    it.each(["same", "replaced"] as const)(
      "rechecks the registered workspace around a retained execution directory: %s",
      async (change) => {
        const f = fixture();
        const cwd = join(f.workspace, "execution");
        const displaced = join(f.root, "displaced-workspace");
        mkdirSync(cwd);
        f.setCwd(cwd);
        expect(await f.send()).toMatchObject({ accepted: true });
        let displacedWorkspace = false;
        let armed = false;
        function restore() {
          if (!displacedWorkspace) return;
          renameSync(cwd, join(displaced, "execution"));
          rmSync(f.workspace, { recursive: true });
          renameSync(displaced, f.workspace);
          displacedWorkspace = false;
        }
        try {
          await withDestination(
            f,
            transport,
            (stage) => {
              if (stage !== "handoff" || !armed) return;
              armed = false;
              if (change === "same") return;
              renameSync(f.workspace, displaced);
              mkdirSync(f.workspace);
              renameSync(join(displaced, "execution"), cwd);
              displacedWorkspace = true;
            },
            async (read) => {
              const path = "/managed/capabilities?sessionId=" + f.summary.id;
              const healthy = { status: 200, body: { features: { stop: { available: true } } } };
              expect(await read(path)).toMatchObject(healthy);
              armed = true;
              const result = await read(path);
              if (change === "same") expect(result).toMatchObject(healthy);
              else {
                expect(displacedWorkspace).toBe(true);
                expect(result).toEqual({
                  status: 403,
                  body: {
                    error: "session_workspace_mismatch",
                    reason: "session-workspace-mismatch",
                  },
                });
              }
              expect(armed).toBe(false);
              restore();
              expect(await read(path)).toMatchObject(healthy);
            },
          );
        } finally {
          restore();
        }
      },
    );

    it("invalidates a goal grant when the persisted goal changes after prepare", async () => {
      const f = fixture();
      expect(await f.send()).toMatchObject({ accepted: true });
      const previous = readManagedRecord(f.root, f.summary.id)!;
      saveManagedRecord(f.root, { ...previous, goal: { status: "active" } });
      let changed = false;
      await withDestination(
        f,
        transport,
        (stage) => {
          if (stage !== "prepare" || changed) return;
          changed = true;
          saveManagedRecord(f.root, { ...previous, goal: { status: "paused" } });
        },
        async (read) => {
          const path = "/managed/capabilities?sessionId=" + f.summary.id;
          expect(await read(path)).toEqual({ status: 409, body: { error: "session-unavailable" } });
          expect(changed).toBe(true);
          expect(await read(path)).toMatchObject({
            status: 200,
            body: { features: { "goal-pause": { available: false } } },
          });
        },
      );
    });

    it.each(["prepare", "handoff"] as const)(
      "invalidates an opened index when its published file changes at %s",
      async (stage) => {
        const f = fixture();
        f.setServerUserAgent("agentkib/0.167.0");
        expect(await f.send()).toMatchObject({ accepted: true });
        const index = join(f.root, "agentkib.db");
        const displaced = join(f.root, "displaced-index");
        const replacement = join(f.root, "standalone-index");
        new DatabaseSync(replacement).close();
        let injected = false;
        let restored = false;
        const restore = () => {
          if (!injected || restored) return;
          rmSync(index);
          renameSync(displaced, index);
          restored = true;
        };
        try {
          await withDestination(
            f,
            transport,
            (when) => {
              if (when !== stage || injected) return;
              renameSync(index, displaced);
              renameSync(replacement, index);
              injected = true;
            },
            async (read) => {
              expect(await read(queuePath(f))).toEqual({
                status: 409,
                body: { error: "session-unavailable" },
              });
              expect(injected).toBe(true);
              restore();
              expect(await read(queuePath(f))).toMatchObject({ status: 200, body: { data: [] } });
            },
          );
        } finally {
          restore();
        }
      },
    );

    it.each([
      "read",
      "prepare",
      "handoff",
      "same ledger",
      "removed file at handoff",
      "removed directory at handoff",
    ] as const)("uses the actual queue ledger at %s", async (stage) => {
      const f = fixture();
      f.setServerUserAgent("agentkib/0.167.0");
      expect(await f.send()).toMatchObject({ accepted: true });
      expect(await f.send({ operation: "queue-add", text: originalEntry })).toMatchObject({
        accepted: true,
      });
      expect(await f.send({ operation: "queue-pause" })).toMatchObject({ accepted: true });
      f.intercept((method) => {
        if (method === "thread/queue/list") return new Error("Fixture native list unavailable");
      });
      const directory = join(f.root, "codex-managed");
      const db = join(directory, "executions.sqlite");
      const displaced = join(f.root, "displaced-ledger");
      const alternate = join(f.root, "alternate");
      mkdirSync(alternate);
      openManagedLedger(alternate, true)?.close();
      const replacement = join(alternate, "codex-managed", "executions.sqlite");
      const source = stage === "removed directory at handoff" ? directory : db;
      const remove =
        stage === "removed directory at handoff" || stage === "removed file at handoff";
      const point = remove ? "handoff" : stage;
      let swapped = false;
      let injected = false;
      let committed = false;
      const restore = () => {
        if (!swapped) return;
        if (!remove) rmSync(db);
        renameSync(displaced, source);
        swapped = false;
      };
      try {
        await withDestination(
          f,
          transport,
          (when) => {
            if (stage === "same ledger") {
              if (when === "prepare" && !committed) {
                committed = true;
                changeUnrelatedRecord(f);
              }
              return;
            }
            if (when !== point || injected) return;
            injected = true;
            renameSync(source, displaced);
            swapped = true;
            if (!remove) renameSync(replacement, db);
            expect(readManagedRecord(f.root, f.summary.id, "no-wait")).toBeNull();
          },
          async (read) => {
            const result = await read(queuePath(f));
            if (stage === "same ledger") {
              expect(committed).toBe(true);
              expect(result).toMatchObject({
                status: 200,
                body: { paused: true, data: [{ text: originalEntry }] },
              });
              return;
            }
            expect(swapped).toBe(true);
            expect(result).toEqual({ status: 409, body: { error: "session-unavailable" } });
            restore();
            expect(await read(queuePath(f))).toMatchObject({
              status: 200,
              body: { paused: true, data: [{ text: originalEntry }] },
            });
          },
        );
      } finally {
        restore();
      }
    });

    it("keeps the execution directory refusal when a cold connection closes", async () => {
      const f = fixture();
      const cwd = join(f.workspace, "execution");
      const displaced = join(f.root, "displaced-directory");
      mkdirSync(cwd);
      f.setCwd(cwd);
      f.setServerUserAgent("agentkib/0.167.0");
      expect(await f.send()).toMatchObject({ accepted: true });
      const runner = f.servers.at(-1)!;
      runner.complete();
      await runner.close();
      await f.live();
      saveManagedRecord(f.root, { ...readManagedRecord(f.root, f.summary.id)!, released: false });
      let change = true;
      f.intercept((method, _params, reader) => {
        if (method !== "thread/queue/list") return;
        if (change) {
          change = false;
          reader.once("close", () => {
            renameSync(cwd, displaced);
            mkdirSync(cwd);
          });
        }
        return { data: [], nextCursor: null };
      });
      await withDestination(
        f,
        transport,
        () => {},
        async (read) => {
          expect(await read(queuePath(f))).toEqual({
            status: 409,
            body: { error: "session-unavailable", reason: "codex-session-directory-unverified" },
          });
          expect(change).toBe(false);
          rmSync(cwd, { recursive: true });
          renameSync(displaced, cwd);
          expect(await read(queuePath(f))).toMatchObject({ status: 200, body: { data: [] } });
        },
      );
    });
  },
);
