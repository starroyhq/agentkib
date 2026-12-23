import assert from "node:assert/strict";
import { it } from "vitest";
import {
  projectAgentRetryRemaining,
  projectWorkerAdmission,
} from "../../../../../packages/session-ui/src/project-agent-worker-admission";

type Input = Parameters<typeof projectWorkerAdmission>[0];
type Worker = NonNullable<Input["worker"]>;
const surfaces = ["desktop-panel", "paired-panel", "drawer"] as const;
const truth = [false, true] as const;
const states = [
  ["running", "running"],
  ["starting", "running"],
  ["awaiting-approval", "approval"],
  ["waiting-approval", "approval"],
  ["waiting-input", "input"],
  ["idle", "idle"],
  ["unavailable", "unavailable"],
  ["unrecognized", "unavailable"],
] as const;
const refusalReasons = [
  "session-open-elsewhere",
  "antigravity-trajectory-record",
] as const satisfies readonly NonNullable<Worker["stateReason"]>[];
const start = { hostTime: 100_000, receivedAt: 10 };

it("enumerates the Stop entry for each host proof, permission, activity and surface", () => {
  let checked = 0;
  for (const surface of surfaces)
    for (const [status, activity] of states)
      for (const stopEnabled of [false, true, undefined])
        for (const stop of [undefined, false, true, null])
          for (const mayStop of truth)
            for (const controlsDisabled of truth) {
              const available = { available: true } as const;
              const eligibility = {
                actions: { stop },
                availability: available,
                executionSide: null,
              };
              const worker = { status, stopEnabled, eligibility };
              const actual = projectWorkerAdmission({
                surface,
                worker,
                mayStop,
                controlsDisabled,
                now: 10,
              });
              // First decide whether the surface has any right to present Stop.
              // An explicit host negative supersedes catalog activity and action declarations.
              const inferred =
                surface === "drawer"
                  ? activity === "running" && stop !== false
                  : stop !== undefined;
              const discovered = stopEnabled ?? inferred;
              const expected =
                mayStop && discovered
                  ? controlsDisabled || stop === false || stop === null
                    ? "disabled"
                    : "enabled"
                  : "hidden";
              assert.equal(
                actual.stop,
                expected,
                JSON.stringify({ surface, status, stopEnabled, stop, mayStop, controlsDisabled }),
              );
              checked++;
            }
  assert.equal(checked, 1152);
});

it("enumerates passive countdown and refusal against catalog activity, host reasons and clocks", () => {
  const deadlines = [
    { clock: start, retryAt: 160_000, elapsed: 0, ticking: true },
    { clock: start, retryAt: 160_000, elapsed: 59_999, ticking: true },
    { clock: start, retryAt: 160_000, elapsed: 60_000, ticking: false },
    { clock: start, retryAt: 160_000, elapsed: 60_001, ticking: false },
    { clock: start, retryAt: 99_999, elapsed: 0, ticking: false },
    { clock: undefined, retryAt: 160_000, elapsed: 0, ticking: false },
    { clock: start, retryAt: undefined, elapsed: 0, ticking: false },
    { clock: start, retryAt: 160_000.5, elapsed: 0, ticking: false },
    { clock: { hostTime: -1, receivedAt: 10 }, retryAt: 160_000, elapsed: 0, ticking: false },
  ];
  let checked = 0;
  for (const surface of surfaces)
    for (const [status, activity] of states)
      for (const reason of [undefined, ...refusalReasons])
        for (const externalRunning of truth)
          for (const { clock, retryAt, elapsed, ticking } of deadlines) {
            const actual = projectWorkerAdmission({
              surface,
              worker: {
                status,
                eligibility: reason && {
                  availability: { available: false, reason },
                  executionSide: "external",
                  actions: { stop: false },
                },
                admissionRetryAt: retryAt,
              },
              externalRunning,
              mayStop: true,
              controlsDisabled: false,
              clock,
              now: 10 + elapsed,
            });
            // The drawer keeps the live activity indicator for an external
            // turn. The project panel gives precedence to the refusal reason.
            const workerActive = ["running", "approval", "input"].includes(activity);
            const visibleStatus =
              surface !== "drawer"
                ? reason
                  ? "unavailable"
                  : activity
                : workerActive
                  ? activity
                  : externalRunning
                    ? "running"
                    : reason || status === "unavailable"
                      ? "unavailable"
                      : "idle";
            const unavailable = visibleStatus === "unavailable";
            assert.deepEqual(
              [actual.activity, actual.reason, actual.refusal, actual.retryAt],
              [
                visibleStatus,
                reason,
                unavailable ? (reason ? "detailed" : "generic") : "none",
                unavailable && ticking ? retryAt : undefined,
              ],
              JSON.stringify({ surface, status, reason, externalRunning, clock, retryAt, elapsed }),
            );
            checked++;
          }
  assert.equal(checked, 1296);
  assert.equal(projectAgentRetryRemaining(3, { hostTime: 0, receivedAt: 0 }, 2), 1);
});

it("enumerates manual recheck with local scope, current evidence and host capability", () => {
  let checked = 0;
  for (const surface of surfaces)
    for (const [status] of states)
      for (const recoveryRecheck of [undefined, true as const])
        for (const currentRecheck of truth) {
          const actual = projectWorkerAdmission({
            surface,
            worker: { status, recoveryRecheck },
            mayStop: false,
            controlsDisabled: false,
            currentRecheck,
            now: 10,
          });
          assert.equal(
            actual.recheck,
            surface !== "paired-panel" && currentRecheck && recoveryRecheck === true,
            JSON.stringify({ surface, status, recoveryRecheck, currentRecheck }),
          );
          assert.equal(actual.stop, "hidden");
          checked++;
        }
  assert.equal(checked, 96);
});

it("uses catalog activity only as the drawer's Stop proof when the host omits the flag", () => {
  const catalog = {
    catalogStatus: "running",
    mayStop: true,
    controlsDisabled: false,
    now: 10,
  };
  for (const surface of surfaces)
    assert.equal(
      projectWorkerAdmission({ surface, ...catalog }).stop,
      surface === "drawer" ? "enabled" : "hidden",
    );
  const fresh = projectWorkerAdmission({
    surface: "drawer",
    ...catalog,
    worker: { status: "unavailable", stateReason: "session-open-elsewhere", stopEnabled: false },
  });
  assert.deepEqual(
    [fresh.activity, fresh.refusal, fresh.stop],
    ["unavailable", "detailed", "hidden"],
  );
});
