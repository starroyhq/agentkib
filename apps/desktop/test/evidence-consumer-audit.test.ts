// @vitest-environment node
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import {
  auditAnchors,
  auditFiles,
  auditTitlePattern,
  consumerEdges,
  verifyConsumerAnchors,
} from "./fixtures/evidence-consumer-audit.mjs";
import { resolveConsumerLocations } from "./fixtures/evidence-consumer-locations.mjs";
import {
  addConsumerMutationRecords,
  consumerMutations,
} from "./fixtures/evidence-consumer-mutations.mjs";

import {
  auditTransitionWritePorts,
  findTransitionWritePorts,
  readBackendTransitionFile,
} from "./fixtures/transition-write-port-inventory.mjs";
import { auditWorkerEffectPorts } from "./fixtures/worker-effect-obligations.mjs";
import { auditAcpRestartBoundary } from "./fixtures/worker-effect-acp-boundary.mjs";
import { auditClaudePhysicalBoundary } from "./fixtures/worker-effect-claude-boundary.mjs";
import { auditCodexWriteBoundary } from "./fixtures/worker-effect-codex-boundary.mjs";
import { auditDshEffectBoundary } from "./fixtures/worker-effect-dsh-boundary.mjs";
import { auditWorkerEffectPortOwners } from "./fixtures/worker-effect-port-boundary.mjs";
import { workerEffectPortMigrations } from "./fixtures/worker-effect-port-migrations.mjs";
import {
  migrateWorkerEffectPorts,
  originalWorkerEffectPorts,
  workerEffectPorts,
} from "./fixtures/worker-effect-ports.mjs";
import {
  auditSharedWorkerEffects,
  auditWorkerEffectTransfers,
  workerEffectTransferRoutes,
} from "./fixtures/worker-effect-transfers.mjs";
import {
  independentPhysicalPortOwners,
  licensedPhysicalPortOwners,
  workerEffectAnchors,
  workerEffectPhases,
  workerEffectTitlePattern,
  workerEffectWitnesses,
} from "./fixtures/worker-effect-witnesses.mjs";

it("rejects an unregistered mutation through an aliased report collection in a new module", () => {
  expect(
    findTransitionWritePorts(
      "new-module.ts",
      `
    export function remove(lead: { reportDeliveries: unknown[] }) {
      const reports = lead["reportDeliveries"];
      return reports.splice(0, 1);
    }
  `,
    ),
  ).toMatchObject([{ owner: "remove", expression: "reports.splice(0, 1)" }]);
});

it("reports static inventory drift for a duplicate write or a removed anchor", () => {
  const backend = fileURLToPath(new URL("../../../packages/backend/src", import.meta.url));
  const read = (file: string) => readFileSync(join(backend, file), "utf8");
  const reportWait = "orchestration/lead-report-wait.ts";
  const scan = (modify: (source: string) => string) =>
    auditTransitionWritePorts(
      (file: string) => {
        const source = read(file);
        return file === reportWait ? modify(source) : source;
      },
      { diagnosticOnly: true },
    );
  const base = scan((source) => source);
  expect(base.total).toBeGreaterThan(0);
  const duplicate = scan((source) =>
    source.replace("current.reportDeliveries!.splice(index, 1);", "$&\n$&"),
  );
  expect(duplicate.drift.missing).toHaveLength(base.drift.missing.length + 1);
  const removed = scan((source) => source.replaceAll("commitLeadReportEffect", "renamedEffect"));
  expect(removed.drift.missingPermits.length).toBeGreaterThan(base.drift.missingPermits.length);
});

it("matches observed Worker effect ports with their concrete declarations in both directions", () => {
  const inventory = auditWorkerEffectPorts();
  expect(originalWorkerEffectPorts).toHaveLength(279);
  expect(inventory.total).toBe(workerEffectPorts.length);
  expect(inventory.unregistered).toEqual([]);
  expect(inventory.stale).toEqual([]);
});

it("requires each retired R19 slot to have an audited replacement", () => {
  const migrated = migrateWorkerEffectPorts();
  expect(migrated.retired.size).toBeGreaterThan(0);
  expect(() =>
    migrateWorkerEffectPorts([...workerEffectPortMigrations, workerEffectPortMigrations[0]]),
  ).toThrow("Invalid or repeated effect migration");

  const expected = migrateWorkerEffectPorts(workerEffectPortMigrations.slice(1)).expected;
  const missingMigration = auditWorkerEffectPorts({ expected });
  expect(missingMigration.stale).toContainEqual(
    expect.objectContaining({ file: "agents/acp/frame-write.ts", method: "deliverEffect" }),
  );
  expect(missingMigration.unregistered).toContainEqual(
    expect.objectContaining({ file: "agents/acp/frame-write.ts", method: "enter" }),
  );
});

it("classifies each shared primitive call by its supported permission sources", () => {
  const inventory = auditWorkerEffectPorts();
  const routes = auditSharedWorkerEffects(inventory.actual);
  expect(routes.unclassified).toEqual([]);
  expect(routes.stale).toEqual([]);
  expect(new Set(routes.actual.flatMap(({ sources }) => sources))).toEqual(
    new Set(["L", "R", "G", "Q", "person", "system", "read", "report", "settlement"]),
  );
  const duplicate = { ...routes.actual[0], owner: "unclassifiedEffect" };
  expect(auditSharedWorkerEffects([...inventory.actual, duplicate]).unclassified).toEqual([
    duplicate,
  ]);
});

it("matches independently required Worker source and target transfers against production AST", () => {
  const { matches, ...drift } = auditWorkerEffectTransfers({ routes: workerEffectTransferRoutes });
  expect(drift).toEqual({
    missing: [],
    mismatched: [],
    extra: [],
    missingRoutes: [],
    extraRoutes: [],
    routeDrift: [],
  });
  expect(matches.length).toBeGreaterThan(0);
});

it("closes ACP restart declarations, issuance, process ownership and the physical write", () => {
  expect(auditAcpRestartBoundary()).toEqual({
    undeclaredRoutes: [],
    missingRoutes: [],
    misplaced: [],
    missingOwners: [],
  });
});

it("requires the registered Claude, Codex, DSH and common sealed port boundaries", () => {
  expect(auditClaudePhysicalBoundary()).toMatchObject({
    missing: [],
    duplicate: [],
    unexpected: [],
    invalidRegistry: [],
  });
  expect(auditCodexWriteBoundary().errors).toEqual([]);
  expect(auditDshEffectBoundary()).toEqual({
    undeclaredRoutes: [],
    missingRoutes: [],
    misplaced: [],
    missingOwners: [],
  });
  expect(auditWorkerEffectPortOwners()).toEqual({ extra: [], missing: [], incomplete: [] });
});

it.each([
  {
    file: "sessions/dsh-queued-effect.ts",
    original: "combineEffectSources(check, report)",
    changed: "combineEffectSources(check, undefined)",
    routes: ["RAgyReportWire"],
  },
  {
    file: "sessions/serial-queue-reservation.ts",
    original: "serialQueueReportCustody(database, scope, item, authority, false, origin).effect",
    changed: "serialQueueReportCustody(database, scope, item, authority, false).effect",
    routes: ["RAgyReportWire"],
  },
  {
    file: "sessions/serial-session-queue.ts",
    original: "refused: observeCustodyRefusal",
    changed: "refused: () => undefined",
    routes: ["RAgyReportWire"],
  },
  {
    file: "orchestration-service.ts",
    original: "issueDelegatedAcpRestart(request, acpHost, source)",
    changed: "issueDelegatedAcpRestart(request, acpHost, undefined)",
    routes: ["LRestartDevinCancel", "LRestartAgyClose", "LRestartAgyResume", "LRestartAgyRestore"],
  },
  {
    file: "agents/devin/devin-managed-runner.ts",
    original: "acp.cancelForRestart(session, grant, beforeDispatch, originalTurn,",
    changed: "acp.cancelForRestart(session, undefined, beforeDispatch, originalTurn,",
    routes: ["LRestartDevinCancel"],
  },
  {
    file: "agents/antigravity/acp-restart-actions.ts",
    original: 'step: "agy-close",',
    changed: 'step: "agy-resume",',
    routes: ["LRestartAgyClose"],
  },
  {
    file: "agents/antigravity/antigravity-acp.ts",
    original:
      'await this.#write(\n      route,\n      { jsonrpc: "2.0", id: request, method, params },',
    changed:
      'await this.#write(\n      "ordinary",\n      { jsonrpc: "2.0", id: request, method, params },',
    routes: ["LRestartAgyClose", "LRestartAgyResume", "LRestartAgyRestore"],
  },
  {
    file: "agents/antigravity/antigravity-acp.ts",
    original: "acknowledgeAcpRestartClose(pending.restartClose, this.#restartPort);",
    changed: "acknowledgeAcpRestartClose(undefined, this.#restartPort);",
    routes: ["LRestartAgyResume"],
  },
])(
  "rejects a changed ACP restart binding in $file for $routes",
  ({ file, original, changed, routes }) => {
    const source = readBackendTransitionFile(file);
    expect(source).toContain(original);
    const result = auditWorkerEffectTransfers({
      routes: workerEffectTransferRoutes,
      read: (at: string) =>
        at === file ? source.replace(original, changed) : readBackendTransitionFile(at),
    });
    expect([...new Set(result.mismatched.map(({ id }) => id))]).toEqual(routes);
  },
);

it.each([
  "LRestartDevinCancel",
  "LRestartAgyClose",
  "LRestartAgyResume",
  "LRestartAgyRestore",
] as const)("rejects removing the independent ACP obligation %s", (id) => {
  const routes = { ...workerEffectTransferRoutes };
  delete (routes as Partial<typeof routes>)[id];
  expect(auditWorkerEffectTransfers({ routes }).missingRoutes).toEqual([id]);
});

it.each([
  {
    file: "agents/antigravity/antigravity-acp.ts",
    original: "  get compatibility()",
    changed: "  get frameTransport() { return this.#writer; }\n  get compatibility()",
    message: "raw ACP writer escape",
  },
  {
    file: "agents/antigravity/antigravity-acp.ts",
    original: "options.onSpawn?.(client, client.#process.observe())",
    changed: "options.onSpawn?.(client, child)",
    message: "non-observational ACP process exposure",
  },
  {
    file: "orchestration-service.ts",
    original: "  async #restart(lead:",
    changed:
      "  alternateIssuer(request, acpHost, source) { return issueDelegatedAcpRestart(request, acpHost, source); }\n  async #restart(lead:",
    message: "#alternateIssuer: issueDelegatedAcpRestart",
  },
  {
    file: "orchestration-service.ts",
    original: "  async #restart(lead:",
    changed: "  restartIssuer() { return issueDelegatedAcpRestart; }\n  async #restart(lead:",
    message: "escaped ACP capability issueDelegatedAcpRestart",
  },
  {
    file: "agents/acp/frame-write.ts",
    original: "write({ bytes: encoded, acknowledge, entered }, true);",
    changed: "nextTick(); write({ bytes: encoded, acknowledge, entered }, true);",
    message: "restart write does not immediately follow its frame consumption",
  },
])("rejects an ACP capability boundary change in $file", ({ file, original, changed, message }) => {
  const source = readBackendTransitionFile(file);
  expect(source).toContain(original);
  const result = auditAcpRestartBoundary({
    read: (at: string) =>
      at === file ? source.replace(original, changed) : readBackendTransitionFile(at),
  });
  expect(result.misplaced).toEqual(expect.arrayContaining([expect.stringContaining(message)]));
});

it("refuses a newly declared restart provider without an accountable transport mode", () => {
  const source = readFileSync(
    new URL("../../../packages/runtime-protocol/src/session-providers.ts", import.meta.url),
    "utf8",
  );
  const original = 'projectAgentWorkerActions: ["send", "queue", "steer", "stop"],';
  expect(source).toContain(original);
  expect(
    auditAcpRestartBoundary({
      files: [],
      providers: source.replace(
        original,
        'projectAgentWorkerActions: ["send", "queue", "steer", "stop", "restart"],',
      ),
    }).undeclaredRoutes,
  ).toEqual(["deepseek-harness:unclassified"]);
});

it("rejects loss of a whole transfer obligation even with unchanged production calls", () => {
  const routes = { ...workerEffectTransferRoutes };
  expect(Object.hasOwn(routes, "LRestartInterrupt")).toBe(true);
  delete routes.LRestartInterrupt;
  const result = auditWorkerEffectTransfers({ routes });
  expect(result.missingRoutes).toEqual(["LRestartInterrupt"]);
  expect(result.extraRoutes).toEqual([]);
});

it("rejects loss of a required argument slot even with unchanged production calls", () => {
  const original = workerEffectTransferRoutes.RWaitFinalRead;
  const method = "ownerWaitBindingReason";
  const steps = original.steps.map((step) =>
    step.method === method ? { ...step, slots: step.slots.slice(0, -1) } : step,
  );
  expect(steps).not.toEqual(original.steps);
  const result = auditWorkerEffectTransfers({
    routes: { ...workerEffectTransferRoutes, RWaitFinalRead: { ...original, steps } },
  });
  expect(result.routeDrift).toMatchObject([{ id: "RWaitFinalRead" }]);
});

it.each([
  {
    file: "agents/codex/session-provider.ts",
    old: "ownerWaitDispatch?.source,",
    replacement: "undefined,",
    route: "RWaitSource",
    slot: "effectSource",
  },
  {
    file: "agents/codex/session-provider.ts",
    old: "ownerWaitDispatch?.markBusinessDispatch(effectSource)",
    replacement: "ownerWaitDispatch?.markBusinessDispatch(undefined)",
    route: "RWaitBusinessCommit",
    slot: "markBusinessDispatch",
  },
  {
    file: "agents/codex/session-provider.ts",
    old: "ownerWaitBindingReason(entry, latest,",
    replacement: "ownerWaitBindingReason(entry, record,",
    route: "RWaitFinalRead",
    slot: "ownerWaitBindingReason",
  },
  {
    file: "index.ts",
    old: "claude.restartWorker(request, verify, source)",
    replacement: "claude.restartWorker(request, verify)",
    route: "LRestartClaudeProvider",
    slot: "restartWorker",
  },
  {
    file: "agents/claude/claude-managed-runner.ts",
    old: "this.#stopActiveProcess(false, handoff)",
    replacement: "this.#stopActiveProcess(false)",
    route: "LRestartClaudeSignal",
    slot: "stopActiveProcess",
  },
  {
    file: "orchestration-service.ts",
    old: "this.#restart(lead, input, options.callerWait)",
    replacement: "this.#restart(lead, input)",
    route: "LRestartIngress",
    slot: "restart",
  },
  {
    file: "orchestration-registry.ts",
    old: "if (source) stageEffectPermission(database, source);",
    replacement: "void source;",
    route: "LRestartCommit",
    slot: "stageEffectPermission",
    absent: true,
  },
  {
    file: "agents/codex/session-provider.ts",
    old: "source: workerRestart.source,",
    replacement: "source: undefined,",
    route: "LRestartReattach",
    slot: "resume",
  },
  {
    file: "orchestration-service.ts",
    old: "captureCodexFollowerStop(lane.sessionId, live)",
    replacement: "captureCodexFollowerStop(lane.sessionId, current)",
    route: "LStopFollowerSelection",
    slot: "captureCodexFollowerStop",
  },
  {
    file: "agents/codex/follower-approval-selection.ts",
    old: "state.settingsWriteScope !== selection.generation",
    replacement: "state.settingsWriteScope !== state.settingsWriteScope",
    route: "LStopFollowerSelection",
    slot: "state.settingsWriteScope",
  },
])("detects an altered production transfer for $route/$slot", (mutation) => {
  const original = readBackendTransitionFile(mutation.file);
  expect(original.split(mutation.old)).toHaveLength(2);
  const result = auditWorkerEffectTransfers({
    routes: workerEffectTransferRoutes,
    read: (file) =>
      file === mutation.file
        ? original.replace(mutation.old, mutation.replacement)
        : readBackendTransitionFile(file),
  });
  const findings = mutation.absent ? result.missing : result.mismatched;
  expect(findings).toContainEqual(
    expect.objectContaining({
      id: mutation.route,
      step: expect.objectContaining({ method: mutation.slot }),
    }),
  );
});

const sampleTransfer = `
function route(snapshot: Snapshot, current: Snapshot) {
  const original = capture(snapshot);
  deliver(command, original);
}
`;
const sampleRoute = {
  LStop: {
    evidence: {
      origin: "terminal",
      admission: "L",
      action: "stop",
      target: "follower",
      stage: "wire",
      identity: "original endpoint",
    },
    steps: [
      {
        file: "test.ts",
        owner: "route",
        kind: "call",
        method: "capture",
        slots: [{ path: [0], expression: "snapshot" }],
      },
      {
        file: "test.ts",
        owner: "route",
        kind: "call",
        method: "deliver",
        closed: true,
        afterPrevious: true,
        slots: [{ path: [1], expression: "original", initializer: "capture(snapshot)" }],
      },
    ],
  },
};

const sampleObligations = {
  LStop: ["terminal / L / stop / follower / wire", "capture(0) deliver(1)"],
};

it("accepts a Worker transfer only with the original local binding", () => {
  const scan = auditWorkerEffectTransfers({
    routes: sampleRoute,
    obligations: sampleObligations,
    read: () => sampleTransfer,
  });
  expect(scan.missing).toEqual([]);
  expect(scan.mismatched).toEqual([]);
  expect(scan.extra).toEqual([]);
  expect(scan.missingRoutes).toEqual([]);
  expect(scan.extraRoutes).toEqual([]);
  expect(scan.routeDrift).toEqual([]);
  expect(scan.matches).toHaveLength(2);
});

it.each([
  ["drops the evidence argument", "deliver(command, original)", "deliver(command)", "mismatched"],
  ["reselects the target", "capture(snapshot)", "capture(current)", "mismatched"],
  [
    "moves capture until after the handoff",
    "const original = capture(snapshot);\n  deliver(command, original);",
    "deliver(command, original);\n  const original = capture(snapshot);",
    "mismatched",
  ],
  ["loses the independent stage", "deliver(command, original);", "", "missing"],
  [
    "adds a second effect on the same route",
    "deliver(command, original);",
    "deliver(command, original); deliver(command, original);",
    "extra",
  ],
  [
    "adds another caller of the closed handoff",
    "}\n",
    "}\nfunction elsewhere() { const send = deliver; send(command, current); }\n",
    "extra",
  ],
] as const)(
  "reports transfer drift when a route %s",
  (_description, original, replacement, failure) => {
    expect(sampleTransfer).toContain(original);
    expect(
      auditWorkerEffectTransfers({
        routes: sampleRoute,
        obligations: sampleObligations,
        read: () => sampleTransfer.replace(original, replacement),
      })[failure].length,
    ).toBeGreaterThan(0);
  },
);

it("reports new physical writers while following local receiver and bound method aliases", () => {
  const scan = auditWorkerEffectPorts({
    files: ["agents/dsh/extra.ts"],
    expected: [],
    read: () => `export function handoff(stdin: Writable, bytes: Buffer) {
      const output = stdin;
      output.write(bytes);
      const flush = output.write.bind(output);
      flush(bytes);
    }`,
  });
  expect(scan.unregistered).toMatchObject([
    { file: "agents/dsh/extra.ts", owner: "handoff", effect: "write", method: "write" },
    { file: "agents/dsh/extra.ts", owner: "handoff", effect: "write", method: "write" },
  ]);
});

it.each([
  {
    file: "orchestration-service.ts",
    label: "drops this Worker stop's caller wait",
    original: "this.#stop(lead, input, options.callerWait)",
    changed: "this.#stop(lead, input)",
    port: "stop",
  },
  {
    file: "agents/codex/owner-wait.ts",
    label: "bypasses the owner-wait cancellation transaction permission",
    original: "applyManagedEffect(db, source, () => remove.run(...key).changes === 1)",
    changed: "remove.run(...key).changes === 1",
    port: "applyManagedEffect",
    missing: true,
  },
  {
    file: "agents/codex/codex-account-model-access.ts",
    label: "swaps the actual stop source and early model reply callback",
    original: "session.request(method, params, write, timeout, source, onResult)",
    changed: "session.request(method, params, write, timeout, onResult, source)",
    port: "request",
  },
  {
    file: "agents/codex/codex-app-server.ts",
    label: "drops early arrival of a native model reply",
    original: "onResult(value.result)",
    changed: "void value.result",
    port: "onResult",
    missing: true,
  },
  {
    file: "agents/codex/codex-native-attachment.ts",
    label: "drops authorization at the original attachment ledger stage",
    original: "if (source) stageEffectPermission(database, source)",
    changed: "void source",
    port: "stageEffectPermission",
    missing: true,
  },
  {
    file: "orchestration-service.ts",
    label: "loses the original selection before the audit",
    original: "captureCodexFollowerApproval(lane.sessionId, live, approval)",
    changed: "captureCodexFollowerApproval(lane.sessionId, current, approval)",
    port: "captureCodexFollowerApproval",
  },
  {
    file: "orchestration/worker-effect.ts",
    label: "drops the individual request lifetime while composing the effect",
    original: "combineEffectSources(authority, caller?.assertSource, caller?.assertWaiting)",
    changed: "combineEffectSources(authority, caller?.assertSource)",
    port: "withEffectPreparation",
  },
  {
    file: "agents/claude/claude-bridge.ts",
    label: "omits a turn retirement observation",
    original: "connection.steerTurn?.invalidate();",
    changed: "void connection.steerTurn;",
    port: "invalidate",
    missing: true,
  },
  {
    file: "agents/dsh/dsh-command-delivery.ts",
    label: "duplicates a physical handoff",
    original: "response.end(body);",
    changed: "response.end(body); response.end(body);",
    port: "end",
    extra: true,
  },
  {
    file: "agents/dsh/dsh-idle-admission.ts",
    label: "keeps the same final call while dropping the pause dependency",
    original: "[this.dependencies.target, this.dependencies.drain, waiter, valid]",
    changed: "[this.dependencies.target, waiter, valid]",
    port: "checks",
  },
  {
    file: "agents/dsh/dsh-command-delivery.ts",
    label: "accepts a physical write as an already-evaluated argument",
    original:
      "port.enter(port.seal({ body, offers: batch }, [assertPoll, ...checks, assertWaiters]));",
    changed: "response.end(body);",
    port: "enter",
    missing: true,
  },
  {
    file: "agents/dsh/dsh-command-delivery.ts",
    label: "waits inside the synchronous handoff callback",
    original: "({ body, offers }) => {",
    changed: "async ({ body, offers }) => { await wait();",
    port: "createEffectPort",
  },
])(
  "detects static effect drift when a route $label",
  ({ file, original, changed, port, missing, extra }) => {
    const expected = workerEffectPorts.filter(([expectedFile]) => expectedFile === file);
    const source = readBackendTransitionFile(file);
    expect(source).toContain(original);
    const scan = auditWorkerEffectPorts({
      files: [file],
      expected,
      read: () => source.replace(original, changed),
    });
    if (!extra) expect(scan.stale).toContainEqual(expect.objectContaining({ method: port }));
    if (!missing)
      expect(scan.unregistered).toContainEqual(expect.objectContaining({ method: port }));
  },
);

it("classifies first change, root commit and Provider entry as separate test witnesses", () => {
  const keys = workerEffectWitnesses.map(({ file, title }) => `${file}:${title}`);
  expect(new Set(keys).size).toBe(keys.length);
  expect(
    workerEffectWitnesses
      .filter(({ obligation }) => obligation.startsWith("L1"))
      .map(({ stage }) => stage),
  ).toEqual(["first-change", "root-commit", "provider-entry"]);
  for (const members of Map.groupBy(workerEffectWitnesses, (item) => item.obligation).values()) {
    const [first] = members;
    expect(members.some(({ verdict }) => verdict === "withhold")).toBe(true);
    if (first && !first.obligation.startsWith("L1"))
      expect(members.some(({ verdict }) => verdict === "allow")).toBe(true);
  }
});

it("declares the required call sites for each apply phase independently of the reverse census", () => {
  for (const [obligation, selectors] of Object.entries(workerEffectPhases)) {
    for (const [file, owner, method, receiver, argument] of selectors) {
      expect(
        workerEffectPorts.filter(
          ([path, scope, , name, object, args]) =>
            path === file &&
            scope === owner &&
            name === method &&
            (receiver === undefined || object === receiver) &&
            (argument === undefined ||
              (Array.isArray(argument)
                ? args[Number(argument[0])] === argument[1]
                : args.includes(argument))),
        ),
        `${obligation}: ${file}#${owner}.${method}`,
      ).toHaveLength(1);
    }
  }
});

it("classifies raw physical ports by a registered handoff or independent owner", () => {
  const expected = new Set([
    ...independentPhysicalPortOwners.keys(),
    ...licensedPhysicalPortOwners,
  ]);
  const found = new Set<string>();
  for (const [file, owner, effect, , , , handoff] of workerEffectPorts) {
    if (effect !== "write" || handoff) continue;
    const key = `${file}#${owner}`;
    expect(expected.has(key), key).toBe(true);
    found.add(key);
  }
  expect(found).toEqual(expected);
});

it("collects every named evidence anchor across the desktop and filesystem projects", async () => {
  const require = createRequire(import.meta.url);
  const directory = mkdtempSync(join(tmpdir(), "agentkib-audit-collect-"));
  const listing = join(directory, "tests.json");
  try {
    // Collection expands test.each and omits explicit skips without re-running the suite.
    await promisify(execFile)(
      process.execPath,
      [
        resolve(require.resolve("vitest/package.json"), "../vitest.mjs"),
        "list",
        "--no-staticParse",
        "--project",
        "desktop",
        "--project",
        "filesystem",
        "--no-cache",
        "--no-fsModuleCache",
        `--json=${listing}`,
        `--testNamePattern=${auditTitlePattern}|${workerEffectTitlePattern}`,
        ...new Set([...auditFiles, ...workerEffectAnchors.map(({ file }) => `test/${file}`)]),
      ],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), timeout: 30_000 },
    );
    const cases = JSON.parse(readFileSync(listing, "utf-8")) as {
      file: string;
      name: string;
    }[];
    for (const { file, title } of [...auditAnchors, ...workerEffectAnchors]) {
      expect(
        cases.filter(
          (item) =>
            item.file.replaceAll("\\", "/").endsWith(`/test/${file}`) &&
            (item.name === title || item.name.endsWith(` > ${title}`)),
        ),
        `${file}: ${title}`,
      ).toHaveLength(1);
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}, 35_000);

it("binds each adjudication consumer to explicit healthy and withholding assertions", () => {
  expect(new Set(consumerEdges.map(({ id }) => id)).size).toBe(consumerEdges.length);
  expect(new Set(consumerEdges.map(({ effect }) => effect))).toEqual(
    new Set([
      "admit",
      "publish",
      "prepare",
      "replay",
      "edit",
      "reorder",
      "dispatch",
      "settle",
      "withdraw",
      "clear",
      "wake",
      "release",
      "renumber",
    ]),
  );
  expect(
    new Set(consumerEdges.flatMap(({ exception }) => (exception ? [exception.name] : []))),
  ).toEqual(
    new Set([
      "exact-original-receipt-replay",
      "original-attempt-only-legacy-withdrawal",
      "synchronous-pre-registration-refusal",
      "historical-v4-with-proven-predecessor",
      "historical-v4-read-preserving",
      "legacy-pre-activation-request-envelope",
      "unedited-native-migration-original",
    ]),
  );
  for (const edge of consumerEdges) {
    expect(edge.binding.trim(), edge.id).not.toBe("");
    expect(edge.onUncertain.trim(), edge.id).not.toBe("");
    expect(
      edge.anchors.map(({ expected }) => expected),
      edge.id,
    ).toEqual(["allow", "withhold"]);
    expect(new Set(edge.anchors.map(({ title }) => title)).size, edge.id).toBe(2);
    if (edge.exception) expect(edge.exception.meaning.trim(), edge.id).not.toBe("");
  }
});

it("resolves the actual implementation gates for all evidence consumers", () => {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  const readSource = (file: string) => readFileSync(join(root, file), "utf-8");
  const located = resolveConsumerLocations(consumerEdges, readSource);
  for (const edge of located) {
    expect(edge.implementation.length, edge.id).toBeGreaterThan(0);
    for (const { file, line, statement } of edge.implementation) {
      expect(readSource(file).split(/\r?\n/)[line - 1]?.trim(), edge.id).toBe(statement);
    }
  }
});

it.each(["missing", "ambiguous"])(
  "rejects a %s implementation gate when recording an action",
  (status) => {
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const readSource = (file: string) => readFileSync(join(root, file), "utf-8");
    const first = resolveConsumerLocations(consumerEdges, readSource)[0]!.implementation[0]!;
    const edited = (file: string) => {
      const source = readSource(file);
      if (file !== first.file) return source;
      return status === "missing"
        ? source.replace(first.statement, "")
        : `${source}\n${first.statement}\n`;
    };
    expect(() => resolveConsumerLocations(consumerEdges, edited)).toThrow("private.admit");
  },
);

it("binds each mutation observation to a regular passing witness for its evidence edge", () => {
  expect(consumerEdges.map(({ id }) => id).sort()).toEqual(Object.keys(consumerMutations).sort());

  const resultByFile = new Map<string, Set<string>>();
  for (const { file, title } of Object.values(consumerMutations)) {
    const previous = resultByFile.get(file) ?? new Set<string>();
    previous.add(title);
    resultByFile.set(file, previous);
  }
  const report = {
    testResults: Array.from(resultByFile, ([file, titles]) => ({
      name: `/desktop/test/${file}`,
      assertionResults: Array.from(titles, (title) => ({ title, status: "passed" })),
    })),
  };
  for (const { mutation } of addConsumerMutationRecords(consumerEdges, report)) {
    expect(mutation?.message).toMatch(/AssertionError|expected|Error:/i);
    expect(mutation?.log).toMatch(/\.(log|json)$/);
    expect(mutation?.measuredHead).toMatch(/^[a-f0-9]{40}$/);
  }
  expect(() => addConsumerMutationRecords(consumerEdges, { testResults: [] })).toThrow(
    "mutation witness did not pass",
  );
});

// A stale selector, a skipped case, an ambiguous case and a failed case must
// all prevent publication of the action's evidence record.
it.each(["missing", "skipped", "failed", "ambiguous"])(
  "rejects %s evidence when recording an action",
  (status) => {
    const edge = consumerEdges.find(({ id }) => id === "report.ordinary-settle")!;
    const [allow, withhold] = edge.anchors.map(({ title }) => ({
      title,
      fullName: title,
      status: "passed",
    }));
    const results = (assertionResults: (typeof allow)[]) => ({
      testResults: [{ name: `/desktop/test/${edge.anchors[0].file}`, assertionResults }],
    });
    expect(verifyConsumerAnchors(results([allow!, withhold!]), [edge])).toMatchObject([
      { id: edge.id, anchors: [{ status: "passed" }, { status: "passed" }] },
    ]);
    const invalid =
      status === "missing"
        ? []
        : status === "ambiguous"
          ? [withhold!, withhold!]
          : [{ ...withhold!, status }];
    expect(() => verifyConsumerAnchors(results([allow!, ...invalid]), [edge])).toThrow(edge.id);
  },
);
