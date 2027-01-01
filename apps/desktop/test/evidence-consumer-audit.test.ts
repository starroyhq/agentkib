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
    "observeWindow?.(witnessFor, { position, bytes })",
    "observeWindow?.(witnessFor, { position, bytes: Buffer.alloc(0) })",
    "missing",
  ],
  [
    "the original snapshot",
    "bindSnapshot?.(state.snapshot)",
    "bindSnapshot?.(latest.snapshot)",
    "missing",
  ],
  ["the awaited close", "await fd.close()", "void fd.close()", "outOfOrder"],
  ["the final check", "      check();", "", "outOfOrder"],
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
    "initial fingerprint receives the opening witness",
    "fingerprint(length, false, rollout, opening, retainOpening)",
    "fingerprint(length, false, rollout)",
  ],
  [
    "first collected window joins the original witness",
    "retainOpening?.(pageWitness, count * ranges.length)",
    "retainOpening?.(pageWitness, count)",
  ],
  [
    "opening witness belongs to the original dependency with reserved bytes",
    "this.#registerWitness(samples, dependency.scope, dependency, bytes)",
    "this.#registerWitness(samples, dependency.scope, undefined, bytes)",
  ],
  [
    "comparison receives the observed windows",
    "comparePageWitness(witness, observedSnapshot, windows)",
    "comparePageWitness(witness, observedSnapshot, undefined)",
  ],
  [
    "fingerprint yields the original snapshot",
    "witnessFor: pageWitness?.snapshot",
    "witnessFor: undefined",
  ],
  [
    "Claude pages collect evidence independently of input tickets",
    "const collectWitness = claudeBlockSource !== undefined && !rollout;",
    "const collectWitness = false;",
  ],
  [
    "coalesced waiter takes the original witness",
    "this.#retainPageWitness(dependency, active.dependency)",
    "this.#retainPageWitness(dependency, undefined)",
  ],
  [
    "ordinary reads construct the original window observer",
    "witnessFor && observeWindow\n",
    "fresh && witnessFor && observeWindow\n",
  ],
  [
    "ordinary reads receive the observer before fresh-only sampling",
    "const { bytesRead } = fresh\n",
    "const { bytesRead } = !fresh\n",
  ],
  [
    "consumer records the original witness owner",
    "consumer.sharedWitnessOwner = owner;",
    "consumer.sharedWitnessOwner = consumer;",
  ],
  [
    "borrow counts against the original owner",
    "owner.joinedReaders++;",
    "consumer.joinedReaders++;",
  ],
  [
    "release selects the recorded witness owner",
    "const owner = dependency.sharedWitnessOwner;",
    "const owner = dependency;",
  ],
  [
    "release decrements the original owner",
    "owner.joinedReaders--;",
    "dependency.joinedReaders--;",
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
  ["fingerprint yields the original snapshot", "fingerprint", "yield"],
  ["initial fingerprint receives the opening witness", "readPage", "witness-call"],
  ["first collected window joins the original witness", "fingerprint", "call"],
  ["comparison receives the observed windows", "recordPrefixEvidence", "witness-call"],
  ["ordinary reads construct the original window observer", "readExactAsync", "binding"],
  ["borrow counts against the original owner", "retainPageWitness", "update"],
  ["release decrements the original owner", "releasePageWitness", "update"],
] as const)("rejects deletion of the %s registration", (stage, method, kind) => {
  const expected = claudePageCaptureRegistrations.filter((slot) => slot.stage !== stage);
  const result = auditClaudePageCapture({ expected });
  expect(expected).toHaveLength(claudePageCaptureRegistrations.length - 1);
  expect(result.missingRegistrations).toEqual([[stage, method, kind]]);
  expect(result.additional).toContainEqual(expect.objectContaining({ method, kind }));
});

it("still scans a publication module when all its registrations are removed", () => {
  const file = "session-history-errors.ts";
  const expected = claudePageCaptureRegistrations.filter((slot) => slot.file !== file);
  const result = auditClaudePageCapture({ expected });
  expect(result.additional).toContainEqual(
    expect.objectContaining({ file, method: "readSessionHistory", name: "requireHistoryDelivery" }),
  );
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
