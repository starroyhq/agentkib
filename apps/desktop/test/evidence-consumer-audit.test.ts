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
} from "./fixtures/transition-write-port-inventory.mjs";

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
        `--testNamePattern=${auditTitlePattern}`,
        ...auditFiles,
      ],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), timeout: 30_000 },
    );
    const cases = JSON.parse(readFileSync(listing, "utf-8")) as {
      file: string;
      name: string;
    }[];
    for (const { file, title } of auditAnchors) {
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
