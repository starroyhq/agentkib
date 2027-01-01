// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readBackendTransitionFile } from "./fixtures/transition-write-port-inventory.mjs";
import { auditDshEffectBoundary, dshEffectSlots } from "./fixtures/worker-effect-dsh-boundary.mjs";

const dsh = "agents/dsh/";
const bridge = dsh + "dsh-bridge.ts";
const batch = dsh + "dsh-command-delivery.ts";
const idle = dsh + "dsh-idle-admission.ts";
const provider = dsh + "session-provider.ts";

function replaceOne(source: string, expression: string, replacement: string) {
  expect(source.split(expression)).toHaveLength(2);
  return source.replace(expression, replacement);
}

describe("DSH effect boundary", () => {
  it("matches the DSH provider and physical response owners in both directions", () => {
    expect(auditDshEffectBoundary()).toEqual({
      undeclaredRoutes: [],
      missingRoutes: [],
      misplaced: [],
      missingOwners: [],
    });
  });

  it.each([
    {
      file: "index.ts",
      expression: "this.#dshSessionProvider.orchestrationRequest(request, !intent, beforeDispatch)",
      replacement: "this.#dshSessionProvider.orchestrationRequest(request, !intent)",
      id: "worker-provider",
    },
    {
      file: provider,
      expression: "this.hostQueue?.(value, origin)",
      replacement: 'this.hostQueue?.(value, { kind: "person" })',
      id: "provider-host-forward",
    },
    {
      file: bridge,
      expression: 'this.#control(value, id, nativeId, { kind: "delegated", source })',
      replacement: 'this.#control(value, id, nativeId, { kind: "person" })',
      id: "delegated-control",
    },
    {
      file: bridge,
      expression: "waitForDshCommand(runtime, command, timeoutMs, admission)",
      replacement: 'waitForDshCommand(runtime, command, timeoutMs, { kind: "direct" })',
      id: "register-command",
    },
    {
      file: batch,
      expression: "[assertPoll, ...checks, assertWaiters]",
      replacement: "[assertPoll, assertWaiters]",
      id: "poll-ticket",
    },
    {
      file: idle,
      expression: "[this.dependencies.target, this.dependencies.drain, waiter, valid]",
      replacement: "[this.dependencies.target, waiter, valid]",
      id: "idle-checks",
    },
    {
      file: idle,
      expression: "admission?.authorize(permit, response, waiter)",
      replacement: "admission?.authorize(permit, response, () => {})",
      id: "idle-forward",
    },
    {
      file: idle,
      expression: "port.seal('{\"authorized\":true}', checks)",
      replacement: "port.seal('{\"authorized\":true}', [this.dependencies.target, waiter, valid])",
      id: "idle-ticket",
    },
    {
      file: dsh + "dsh-host-queue.ts",
      expression:
        "provider().reportRequest(\n        { ...value, sessionId: value.sessionId },\n        report,\n      )",
      replacement:
        "provider().orchestrationRequest({ ...value, sessionId: value.sessionId }, false)",
      id: "report-provider",
    },
    {
      file: dsh + "dsh-host-queue.ts",
      expression: "serial.control(input, delegated, report)",
      replacement: "serial.control(input, delegated)",
      id: "queue-item",
    },
    {
      file: "sessions/serial-session-queue.ts",
      expression: "stageEffectPermission(database, () => beforeQueueWithdrawal(database, item));",
      replacement: "",
      id: "report-withdrawal-commit",
    },
    {
      file: "sessions/serial-session-queue.ts",
      expression: "stageEffectPermission(database, () => report?.beforeDispatch());",
      replacement: "report?.beforeDispatch();",
      id: "report-update-commit",
    },
    {
      file: "sessions/serial-provider-dispatch.ts",
      expression: "providers.dsh.dispatch(value, mark, item, drain)",
      replacement: "providers.dsh.dispatch(value, mark, item, undefined)",
      id: "schedule-provider",
    },
    {
      file: "sessions/serial-session-queue.ts",
      expression:
        "verifyBeforeMark,\n          { authority: this.queuedReports?.(), refused: observeCustodyRefusal },",
      replacement: "verifyBeforeMark,",
      id: "capture-drain",
    },
    {
      file: "agents/claude/claude-host-state.ts",
      expression: "reportEffect = captureDshQueuedReportEffect(",
      replacement: "reportEffect = undefined; captureDshQueuedReportEffect(",
      id: "capture-ordinary-report",
    },
    {
      file: "sessions/dsh-queued-effect.ts",
      expression: "combineEffectSources(check, report, dshReport)",
      replacement: "combineEffectSources(check, report)",
      id: "compose-ordinary-report-drain",
    },
    {
      file: "sessions/serial-queue-reservation.ts",
      expression: "dshQueuedReportVerdict(current, scope, selected, reports, origin ?? undefined)",
      replacement: "dshQueuedReportVerdict(current, scope, selected, reports)",
      id: "match-ordinary-report-custody",
    },
    {
      file: "sessions/serial-queue-reservation.ts",
      expression: "...Array.from(new Set(origin.routing.sourceLaneIds), (lane) =>",
      replacement: "...Array.from(new Set<string>(), (lane) =>",
      id: "join-ordinary-report-source-lanes",
    },
    {
      file: "sessions/serial-queue-reservation.ts",
      expression: "return item.workerReportIds?.length ||",
      replacement: "return",
      id: "hold-marked-report-without-origin",
    },
    {
      file: "sessions/serial-session-queue.ts",
      expression: "nativeEffect?.check ?? assertCurrent,",
      replacement: "assertCurrent,",
      id: "forward-drain",
    },
    {
      file: "index.ts",
      expression: "owner.dshQueueRequest(...args)",
      replacement: "owner.dshQueueRequest(args[0])",
      id: "backend-host-forward",
    },
  ])("rejects a changed DSH transfer slot $id", ({ file, expression, replacement, id }) => {
    const result = auditDshEffectBoundary({
      read(path: string) {
        const source = readBackendTransitionFile(path);
        return path === file ? replaceOne(source, expression, replacement) : source;
      },
    });
    expect(result.missingOwners).toContain(id);
  });

  it.each([
    {
      file: batch,
      expression: "response.end(body);",
      replacement: "const escaped = response; escaped.end(body);",
      owner: "offerDshCommands",
      finding: "raw DSH response escape",
      id: "poll-physical",
    },
    {
      file: idle,
      expression: "response.end(body);",
      replacement: "const emit = response.end; emit(body);",
      owner: "authorize",
      finding: "unowned DSH response write",
      id: "idle-physical",
    },
  ])(
    "rejects a raw DSH response writer escaping $owner",
    ({ file, expression, replacement, owner, finding, id }) => {
      const result = auditDshEffectBoundary({
        read(path: string) {
          const source = readBackendTransitionFile(path);
          return path === file ? replaceOne(source, expression, replacement) : source;
        },
      });
      expect(result.misplaced).toContain(`${file}#${owner}: ${finding}`);
      expect(result.missingOwners).toContain(id);
    },
  );

  it("rejects a provider declaration with no DSH effect route", () => {
    const declarations = readFileSync(
      new URL("../../../packages/runtime-protocol/src/session-providers.ts", import.meta.url),
      "utf8",
    );
    const changed = replaceOne(
      declarations,
      'projectAgentWorkerActions: ["send", "queue", "steer", "stop"],',
      'projectAgentWorkerActions: ["send", "queue", "steer", "restart"],',
    );
    expect(auditDshEffectBoundary({ providers: changed })).toEqual({
      undeclaredRoutes: ["restart"],
      missingRoutes: ["stop"],
      misplaced: [],
      missingOwners: [],
    });
  });

  it("rejects removed DSH registrations even when the production code still matches", () => {
    const removed = new Set([
      "provider-delegated",
      "compose-ordinary-report-drain",
      "join-ordinary-report-source-lanes",
      "poll-ticket",
      "idle-ticket",
    ]);
    const registrations = dshEffectSlots.filter(({ id }) => !removed.has(id));
    expect(auditDshEffectBoundary({ registrations }).missingOwners).toEqual([...removed]);
    expect(auditDshEffectBoundary({ registrations: [] }).missingOwners).toEqual(
      expect.arrayContaining(dshEffectSlots.map(({ id }) => id)),
    );
  });

  it("rejects a duplicate physical response inside the registered batch writer", () => {
    const result = auditDshEffectBoundary({
      read(path: string) {
        const source = readBackendTransitionFile(path);
        return path === batch
          ? replaceOne(source, "response.end(body);", "response.end(body); response.end(body);")
          : source;
      },
    });
    expect(result.missingOwners).toContain("poll-physical");
  });
});
