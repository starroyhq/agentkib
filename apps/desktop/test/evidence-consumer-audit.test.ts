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
  auditClaudeSourceCapture,
  claudeSourceCaptureRegistrations,
  readClaudeSourceCaptureFile,
} from "./fixtures/claude-source-capture-obligations.mjs";
import {
  auditClaudePageCapture,
  claudePageCaptureRegistrations,
  readClaudePageCaptureFile,
} from "./fixtures/claude-page-capture-obligations.mjs";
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

it("accounts for Claude's actual source samples against the original binding in both directions", () => {
  const { matched, excluded, ...difference } = auditClaudeSourceCapture();
  expect(matched.length).toBeGreaterThan(100);
  expect(excluded.every(({ reason }) => reason)).toBe(true);
  expect(difference).toEqual({
    missing: [],
    additional: [],
    misplaced: [],
    missingRegistrations: [],
  });
});

it("accounts for Claude snapshot capture and every page, cursor, and cache handoff", () => {
  const { matched, ...difference } = auditClaudePageCapture();
  expect(matched.length).toBeGreaterThan(50);
  expect(difference).toEqual({
    missing: [],
    additional: [],
    outOfOrder: [],
    missingRegistrations: [],
  });
});

it.each([
  [
    "the observed window",
    "observeWindow({ position, bytes }, true)",
    "observeWindow({ position, bytes: Buffer.alloc(0) }, true)",
    "missing",
  ],
  [
    "the fingerprint-only retention decision",
    "fingerprint && observeWindow",
    "observeWindow",
    "missing",
  ],
  [
    "the original snapshot",
    "dependency.snapshot = snapshot",
    "dependency.snapshot = input?.state.snapshot",
    "missing",
  ],
  ["the awaited close", "await fd.close();\n      }", "void fd.close();\n      }", "outOfOrder"],
  ["the final check", "      check();", "", "outOfOrder"],
  [
    "an asynchronous gap after the last page check",
    "      check();",
    "      check();\n      await Promise.resolve();",
    "outOfOrder",
  ],
  [
    "the producer on cache refill",
    "this.#cachePage(delivery.cache, page, delivery.dependency)",
    "this.#cachePage(delivery.cache, page)",
    "missing",
  ],
  [
    "a bare cursor publication through an alias",
    "    this.#states.set(next, {",
    "    const tickets = this.#states; tickets.set(next, state);\n    this.#states.set(next, {",
    "additional",
  ],
] as const)(
  "detects drift at %s in the production page census",
  (_name, original, changed, proof) => {
    const file = "session-paging.ts";
    const source = readClaudePageCaptureFile(file);
    expect(source.split(original)).toHaveLength(2);
    const result = auditClaudePageCapture({
      read: (path: string) =>
        path === file ? source.replace(original, changed) : readClaudePageCaptureFile(path),
    });
    expect(result[proof]).not.toHaveLength(0);
  },
);

it.each([
  [
    "bind the actual source and epoch",
    "      read,\n      page,\n      bytesCurrent,",
    "      read: anotherRead,\n      page,\n      bytesCurrent,",
  ],
  [
    "retention keeps the original dependency",
    "dependency && !context.rollout",
    "dependency && cursor === null && !context.rollout",
  ],
  [
    "native window forwards the original reader's bytes",
    "this.#observePageWindow(dependency, window, physical, cursor !== null || retain)",
    "this.#observePageWindow(anotherDependency, window, physical, cursor !== null || retain)",
  ],
  [
    "only fingerprints can request window retention",
    "fingerprint && observeWindow",
    "observeWindow",
  ],
  [
    "first page fingerprints the descriptor's length",
    "fingerprint(length, false, rollout)",
    "fingerprint(0, false, rollout)",
  ],
  [
    "validation fingerprints the original EOF",
    "fingerprint(snapshot.length, fresh, rollout)",
    "fingerprint(Number(metadata.size), fresh, rollout)",
  ],
  [
    "fingerprint marks each yielded range for observation",
    "yield { ...range, fresh, fingerprint: true }",
    "yield { ...range, fresh }",
  ],
  [
    "fresh reads retain each completed fingerprint segment",
    "observeRead?.(position + filled - bytesRead, buffer.subarray(filled - bytesRead, filled));",
    "",
  ],
  [
    "whole-window evidence does not claim a physical read",
    "observeWindow?.({ position, bytes: buffer }, false)",
    "observeWindow?.({ position, bytes: buffer }, true)",
  ],
  [
    "invalidate the original reader's epoch",
    "if (dependency.read.invalidatePages()) invalidateBytes();",
    "if (anotherRead.invalidatePages()) invalidateBytes();",
  ],
  [
    "input ticket stays on its original page generation",
    "if (input && input.dependency?.page !== dependency?.page)",
    "if (input && input.dependency?.page === dependency?.page)",
  ],
  [
    "failed comparison-window copy releases its reservation",
    "this.#pageBytes -= bytes;",
    "this.#cursorBytes -= bytes;",
  ],
  [
    "final check includes the original input ticket",
    "(input && this.#activeCursor(cursor) !== input)",
    "false",
  ],
  [
    "drop only tickets of the rejected page",
    "if (record.dependency?.page === page) this.#forgetCursor(key);",
    "if (record.dependency?.page !== page) this.#forgetCursor(key);",
  ],
  [
    "advance foreground LRU only for unpinned tickets",
    "const candidates = [...this.#states].filter(([, record]) => !record.pins);",
    "const candidates = [...this.#states];",
  ],
  [
    "unpin the original ticket after handoff",
    "if (input) this.#unpinCursor(cursor, input);\n      read?.release();",
    "if (input) this.#unpinCursor(cursor, latest);\n      read?.release();",
  ],
  ["coalesced waiter awaits the original producer", "await active.pending", "await load()"],
  [
    "first page binds its original empty snapshot",
    "bindSnapshot?.(snapshot)",
    "bindSnapshot?.(anotherSnapshot)",
  ],
  [
    "initial page metadata belongs to its actual descriptor",
    "next = page.next(fd.opened)",
    "next = page.next(otherFd.opened)",
  ],
  [
    "register original dependency as version consumer",
    "page.dependencies.add(dependency)",
    "page.dependencies.add(anotherDependency)",
  ],
  [
    "source scope comes from the original reader",
    "const scope = read.scope;",
    "const scope = otherRead.scope;",
  ],
  [
    "generation selection compares the original reader epoch",
    "if (!page || page.version !== read.pageVersion)",
    "if (!page || page.version !== otherRead.pageVersion)",
  ],
  [
    "replacement generation keeps the original scope and epoch",
    "version: read.pageVersion,",
    "version: otherRead.pageVersion,",
  ],
  [
    "retained fragment is copied before lasting storage",
    "Buffer.from(part.bytes)",
    "Buffer.from(window.bytes)",
  ],
  [
    "retention page comes from the dependency",
    "const { page } = dependency;\n    let uncovered = [window];",
    "const { page } = anotherDependency;\n    let uncovered = [window];",
  ],
  [
    "compare all retained windows of the original page",
    "for (const previous of page.windows) {\n      if (!windowsConflict(previous, window)) continue;",
    "for (const previous of dependency.windows) {\n      if (!windowsConflict(previous, window)) continue;",
  ],
  [
    "stored fragment belongs to the current consumer",
    "this.#holdWindow(dependency, part)",
    "this.#holdWindow(anotherDependency, part)",
  ],
  [
    "version rejection compares the exact original snapshot",
    "candidate.modified === snapshot.modified",
    "candidate.modified === latest.modified",
  ],
  [
    "version mismatch rejects matching active consumers",
    "if (matches(dependency.snapshot)) dependency.versionRejected = true;",
    "if (matches(anotherDependency.snapshot)) dependency.versionRejected = true;",
  ],
  [
    "temporary coalesced reference retains the original producer",
    "const releaseShared = active.dependency && this.#retainPageEvidence(active.dependency);",
    "const releaseShared = active.dependency && this.#retainPageEvidence(dependency);",
  ],
  [
    "handoff releases the original producer reference",
    "delivery?.releaseShared?.();",
    "anotherDelivery?.releaseShared?.();",
  ],
  [
    "fresh cache comparison is bound before the original read",
    "fresh && observeRead ? fd.compareCachedRead() : undefined",
    "fresh && observeRead ? otherFd.compareCachedRead() : undefined",
  ],
  [
    "fresh cache comparison observes only the completed segment",
    "compareCache?.(position + filled - bytesRead, buffer.subarray(filled - bytesRead, filled))",
    "compareCache?.(position, buffer.subarray(0, filled))",
  ],
] as const)("matches the required production slot for %s", (stage, expression, replacement) => {
  const file = "session-paging.ts";
  const source = readClaudePageCaptureFile(file);
  expect(source.split(expression)).toHaveLength(2);
  const result = auditClaudePageCapture({
    read: (path: string) =>
      path === file ? source.replace(expression, replacement) : readClaudePageCaptureFile(path),
  });
  expect(result.missing).toContainEqual(expect.objectContaining({ stage, file }));
  expect(result.missingRegistrations).toEqual([]);
});

it.each([
  ["fingerprint marks each yielded range for observation", "fingerprint", "yield"],
  ["native window forwards the original reader's bytes", "readTranscriptPage", "call"],
  ["retention keeps the original dependency", "readTranscriptPage", "binding"],
  ["bind the actual source and epoch", "capturePageDependency", "binding"],
  ["advance foreground LRU only for unpinned tickets", "reservePageBytes", "binding"],
  ["drop only tickets of the rejected page", "retirePageGeneration", "guard"],
  ["first page binds its original empty snapshot", "readPage", "call"],
  ["register original dependency as version consumer", "capturePageDependency", "call"],
  ["retained fragment is copied before lasting storage", "observePageWindow", "binding"],
  ["compare all retained windows of the original page", "observePageBytes", "loop-source"],
  ["version mismatch rejects matching active consumers", "invalidateSnapshotVersion", "guard"],
] as const)("rejects deletion of the %s registration", (stage, method, kind, ...placement) => {
  const expected = claudePageCaptureRegistrations.filter((slot) => slot.stage !== stage);
  const result = auditClaudePageCapture({ expected });
  expect(expected).toHaveLength(claudePageCaptureRegistrations.length - 1);
  expect(result.missingRegistrations).toEqual([[stage, method, kind, ...placement]]);
  expect(result.additional).toContainEqual(expect.objectContaining({ method, kind }));
});

it.each([
  [
    "preserve the original page observer without a fingerprint callback",
    ": (observePageBytes ?? observeRead);",
    ": observeRead;",
  ],
  [
    "only actual bytes reach the physical observer",
    "observeRead?.(position + start, bytes.subarray(start, filled))",
    "observeRead?.(position + start, bytes.subarray(0, filled))",
  ],
  [
    "original log version still owns cache discard",
    "if (compared && this.#version === compared)",
    "if (compared)",
  ],
  [
    "new cache discard uses the checked descriptor bytes",
    "this.#discardDisprovedBlocks(compared, position, bytes)",
    "this.#discardDisprovedBlocks(this.#version, position, bytes)",
  ],
  [
    "append head probe observes with the original observer and baseline",
    "readBytes(fd, first.position, first.bytes.length, observer, compareProbe(first))",
    "readBytes(fd, first.position, first.bytes.length, observer, compareProbe(last))",
  ],
  [
    "fallback physical block read keeps its observer",
    "if (version.discardedBlocks.has(key))\n      return readBytes(fd, position, length, observer, observeRead);",
    "if (version.discardedBlocks.has(key))\n      return readBytes(fd, position, length, observer);",
  ],
] as const)("checks the original file bytes at %s", (stage, original, changed) => {
  const file = "session-log-reader.ts";
  const source = readClaudePageCaptureFile(file);
  expect(source.split(original)).toHaveLength(2);
  const result = auditClaudePageCapture({
    read: (path: string) =>
      path === file ? source.replace(original, changed) : readClaudePageCaptureFile(path),
  });
  expect(result.missing).toContainEqual(expect.objectContaining({ stage, file }));
});

it("rejects deletion of the ordinary physical observer registration", () => {
  const file = "session-log-reader.ts";
  const stage = "preserve the original page observer without a fingerprint callback";
  const expected = claudePageCaptureRegistrations.filter((slot) => slot.stage !== stage);
  expect(expected).toHaveLength(claudePageCaptureRegistrations.length - 1);
  const result = auditClaudePageCapture({ expected });
  expect(result.missingRegistrations).toEqual([[stage, "acquire", "binding", undefined, file]]);
  expect(result.additional).toContainEqual(
    expect.objectContaining({ file, method: "acquire", kind: "binding" }),
  );
});

it("still scans a publication module when all its registrations are removed", () => {
  const file = "session-history-errors.ts";
  const expected = claudePageCaptureRegistrations.filter((slot) => slot.file !== file);
  const result = auditClaudePageCapture({ expected });
  expect(result.additional).toContainEqual(
    expect.objectContaining({ file, method: "readSessionHistory", name: "requireHistoryDelivery" }),
  );
});

it("requires an epoch check before advancing the shared Claude page epoch", () => {
  const file = "agents/claude/claude-log-continuity.ts";
  const source = readClaudePageCaptureFile(file);
  const original = "if (!this.pagesCurrent()) return false;";
  expect(source.split(original)).toHaveLength(2);
  const result = auditClaudePageCapture({
    read: (path: string) =>
      path === file
        ? source.replace(original, "if (!this.current()) return false;")
        : readClaudePageCaptureFile(path),
  });
  expect(result.missing).toContainEqual(
    expect.objectContaining({
      file,
      stage: "only the holder of the current source epoch can invalidate it",
    }),
  );
  expect(result.additional).toContainEqual(
    expect.objectContaining({ file, method: "invalidatePages", kind: "guard" }),
  );
});

it("does not allow the retired per-ticket witness or compatibility escape in paging", () => {
  const file = "session-paging.ts";
  const source = readClaudePageCaptureFile(file);
  const stale = `function retired(ticket: any) {
    return ticket.sharedWitnessOwner?.witness?.status === "compatible";
  }`;
  const retired = (read: (path: string) => string) =>
    auditClaudePageCapture({ read }).additional.filter(({ kind }) => kind === "retired-witness");
  expect(retired(readClaudePageCaptureFile)).toEqual([]);
  expect(
    retired((path) => (path === file ? `${source}\n${stale}` : readClaudePageCaptureFile(path))),
  ).toEqual([
    expect.objectContaining({ method: "retired", name: "sharedWitnessOwner" }),
    expect.objectContaining({ method: "retired", name: "compatible" }),
  ]);
});

it.each([
  [
    "agents/claude/claude-native-bridge-target.ts",
    "discoverClaudeNativeBridgeTarget",
    'sessions.list("claude-code", registeredWorkspace)',
    'sessions.list("claude-code", activeWorkspace ?? registeredWorkspace)',
    "observeClaudeLookup",
  ],
  [
    "agents/claude/claude-bridge.ts",
    "displayLive",
    "this.options.observeDisplay?.(row.target, read)",
    "this.options.observeDisplay?.(row.target, async () => {})",
    "observeDisplay",
  ],
] as const)("matches the bound bridge arguments in %s", (file, owner, original, changed, call) => {
  const source = readClaudeSourceCaptureFile(file);
  expect(source.split(original)).toHaveLength(2);
  const result = auditClaudeSourceCapture({
    read: (path: string) =>
      path === file ? source.replace(original, changed) : readClaudeSourceCaptureFile(path),
  });
  expect(result.missing).toContainEqual(
    expect.objectContaining({ file, signature: expect.stringMatching(`^${owner} ${call}[(]`) }),
  );
});

it("matches the original workspace when binding a terminal display source", () => {
  const file = "session-readers.ts";
  const owner = "observeClaudeWorkspaceLookup";
  const signature = `${owner} pathIdentity(workspace)`;
  const source = readClaudeSourceCaptureFile(file);
  const original = "const root = pathIdentity(workspace);";
  const methodStart = source.indexOf(`${owner}<T>(`);
  expect(methodStart).toBeGreaterThanOrEqual(0);
  const before = source.slice(0, methodStart);
  const method = source.slice(methodStart);
  expect(
    method.startsWith(
      `${owner}<T>(nativeRef: string, workspace: string, read: () => T): T {\n    ${original}`,
    ),
  ).toBe(true);
  const result = auditClaudeSourceCapture({
    read: (path: string) =>
      path === file
        ? before + method.replace(original, "const root = pathIdentity(nativeRef);")
        : readClaudeSourceCaptureFile(path),
  });
  expect(result.missing).toContainEqual(expect.objectContaining({ file, signature }));
  expect(result.additional).toContainEqual(
    expect.objectContaining({ file, signature: `${owner} pathIdentity(nativeRef)` }),
  );
  expect(result.missingRegistrations).toEqual([]);
});

it("rejects deletion of the display workspace registration with unchanged production", () => {
  const file = "session-readers.ts";
  const owner = "observeClaudeWorkspaceLookup";
  const signature = `${owner} pathIdentity(workspace)`;
  const expected = new Map(claudeSourceCaptureRegistrations);
  const entries = expected.get(file)!;
  const retained = entries.filter((entry) => entry !== signature);
  expect(retained).toHaveLength(entries.length - 1);
  expected.set(file, retained);
  const result = auditClaudeSourceCapture({ expected });
  expect(result.missingRegistrations).toContainEqual([file, owner, "pathIdentity"]);
  expect(result.additional).toContainEqual(expect.objectContaining({ file, signature }));
});

it("rejects deletion of a bridge source registration with unchanged production", () => {
  const file = "agents/claude/claude-bridge.ts";
  const expected = new Map(claudeSourceCaptureRegistrations);
  expect(expected.delete(file)).toBe(true);
  const result = auditClaudeSourceCapture({ expected });
  expect(result.missingRegistrations).toContainEqual([file, "displayLive", "observeDisplay"]);
  expect(result.additional).toContainEqual(
    expect.objectContaining({ file, signature: "displayLive observeDisplay(row.target,read)" }),
  );
});

it("detects a new bare candidate sample and a lookup rebind in Claude's production inventory", () => {
  const file = "agents/claude/claude-sessions.ts";
  const source = readClaudeSourceCaptureFile(file);
  const original = "lstatSync(file, { bigint: true, throwIfNoEntry: false })";
  expect(source.split(original)).toHaveLength(2);
  const result = auditClaudeSourceCapture({
    read: (path: string) =>
      path === file
        ? source.replace(original, "lstatSync(otherFile, { bigint: true, throwIfNoEntry: false })")
        : readClaudeSourceCaptureFile(path),
  });
  expect(result.missing).not.toHaveLength(0);
  expect(result.additional).not.toHaveLength(0);
});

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
    file: "sessions/serial-session-queue.ts",
    original: "beforeScheduledControlWrite(assertBoundPermit, recordLocalRefusal)",
    changed: "beforeScheduledControlWrite(assertPermit, recordLocalRefusal)",
    routes: ["RAgyReportWire"],
  },
  {
    file: "sessions/dsh-queued-effect.ts",
    original: "combineEffectSources(check, report, dshReport)",
    changed: "combineEffectSources(check, report, undefined)",
    routes: ["RDshOrdinaryReport"],
  },
  {
    file: "sessions/serial-session-queue.ts",
    original: "combineEffectSources(assertPermit, permit.workerEffect)",
    changed: "combineEffectSources(assertPermit, undefined)",
    routes: ["RCodexNativeQueue"],
  },
  {
    file: "agents/codex/codex-host-queue.ts",
    original: 'args[0] === "thread/queue/add" || args[0] === "thread/queue/start"',
    changed: 'args[0] === "thread/queue/add"',
    routes: ["RCodexNativeQueue"],
  },
  {
    file: "agents/codex/codex-host-queue-native.ts",
    original: 'session.request("thread/queue/delete", { threadId, queuedSubmissionId })',
    changed: 'session.request("thread/queue/start", { threadId, queuedSubmissionId })',
    routes: ["RCodexNativeQueue"],
  },
  {
    file: "agents/codex/session-provider.ts",
    original: "runWithCodexWorkerStop(request.turnId, beforeControlDispatch, apply)",
    changed: "runWithCodexWorkerStop(request.turnId, undefined, apply)",
    routes: ["LStopCodexSource"],
  },
  {
    file: "agents/codex/worker-stop-authority.ts",
    original:
      'method === "turn/interrupt"\n      ? "turnId"\n      : method === "thread-follower-interrupt-turn"',
    changed: 'method === "thread-follower-interrupt-turn"',
    routes: ["LStopCodexSource"],
  },
  {
    file: "sessions/serial-queue-reservation.ts",
    original: "...Array.from(new Set(origin.routing.sourceLaneIds), (lane) =>",
    changed: "...Array.from(new Set<string>(), (lane) =>",
    routes: ["RDshOrdinaryReport"],
  },
  {
    file: "sessions/dsh-queued-effect.ts",
    original: "combineEffectSources(check, report, dshReport)",
    changed: "combineEffectSources(check, undefined, dshReport)",
    routes: ["RAgyReportWire", "RDshOrdinaryReport"],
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
  "rejects a changed production binding in $file for $routes",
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
  "RCodexNativeQueue",
  "LStopCodexSource",
  "RDshOrdinaryReport",
] as const)("rejects removing the independent transfer obligation %s", (id) => {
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

it.each([
  ["RWaitFinalRead", "ownerWaitBindingReason"],
  ["RCodexNativeQueue", "guardedSession"],
  ["LStopCodexSource", "key"],
  ["RDshOrdinaryReport", "combineEffectSources"],
] as const)("rejects loss of a required %s slot in %s with unchanged production", (id, method) => {
  const original = workerEffectTransferRoutes[id];
  const index = original.steps.findIndex((step) => step.method === method);
  expect(index).toBeGreaterThanOrEqual(0);
  const step = original.steps[index]!;
  const steps = original.steps.with(index, { ...step, slots: step.slots.slice(0, -1) });
  const result = auditWorkerEffectTransfers({
    routes: { ...workerEffectTransferRoutes, [id]: { ...original, steps } },
  });
  expect(result.routeDrift).toMatchObject([{ id }]);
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
