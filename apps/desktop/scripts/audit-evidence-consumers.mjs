import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConsumerLocations } from "../test/fixtures/evidence-consumer-locations.mjs";
import { addConsumerMutationRecords } from "../test/fixtures/evidence-consumer-mutations.mjs";
import { auditTransitionWritePorts } from "../test/fixtures/transition-write-port-inventory.mjs";
import {
  auditFiles,
  auditTitlePattern,
  reportGraphAnchors,
  verifyConsumerAnchors,
  verifyPrivateEvidenceTransitions,
} from "../test/fixtures/evidence-consumer-audit.mjs";

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL("..", import.meta.url));
const root = fileURLToPath(new URL("../../..", import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), "agentkib-evidence-audit-"));
const raw = join(temporary, "vitest.json");
const graph = join(temporary, "queue-transition-graph.json");
const reportGraph = join(temporary, "report-graph");
mkdirSync(reportGraph);
const output = process.argv[2];
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf-8" }).trim();
function sourceIdentity() {
  return {
    head: git("rev-parse", "HEAD"),
    tree: git("rev-parse", "HEAD^{tree}"),
    status: git("status", "--porcelain"),
  };
}
try {
  const identity = sourceIdentity();
  if (output && identity.status) throw new Error("A saved audit record requires a clean checkout");
  const writePortAudit = auditTransitionWritePorts(undefined, { diagnosticOnly: true });
  const { missing, stale, missingPermits } = writePortAudit.drift;
  if (missing.length || stale.length || missingPermits.length)
    console.warn(
      `Static mutation inventory drift: ${missing.length} unregistered, ${stale.length} stale, ${missingPermits.length} moved or missing anchors. The inventory is a warning, not a runtime authorization check.`,
    );
  const runner = spawnSync(
    process.execPath,
    [
      resolve(require.resolve("vitest/package.json"), "../vitest.mjs"),
      "run",
      "--project",
      "desktop",
      "--project",
      "filesystem",
      "--no-cache",
      "--no-fsModuleCache",
      "--reporter=json",
      `--outputFile=${raw}`,
      `--testNamePattern=${auditTitlePattern}`,
      ...auditFiles,
    ],
    {
      cwd: desktop,
      env: {
        ...process.env,
        AGENTKIB_QUEUE_TRANSITION_RECORD: graph,
        AGENTKIB_REPORT_TRANSITION_RECORD: reportGraph,
      },
      stdio: "inherit",
    },
  );
  if (runner.error) throw runner.error;
  const report = JSON.parse(readFileSync(raw, "utf-8"));
  const edges = addConsumerMutationRecords(
    resolveConsumerLocations(verifyConsumerAnchors(report), (file) =>
      readFileSync(join(root, file), "utf-8"),
    ),
    report,
  );
  if (runner.status !== 0 || !report.success)
    throw new Error("Vitest did not complete successfully");
  const verificationPaths = ["packages/backend/src", "apps/desktop/test"];
  const changedByHead = new Map();
  for (const { id, mutation } of edges) {
    let changed = changedByHead.get(mutation.measuredHead);
    if (changed === undefined) {
      changed = git(
        "diff",
        "--name-only",
        mutation.measuredHead,
        identity.head,
        "--",
        ...verificationPaths,
      );
      changedByHead.set(mutation.measuredHead, changed);
    }
    const invalidatingFiles = changed.split("\n").filter((file) => {
      if (!file) return false;
      // Changes to metadata or to another test file do not change this measured witness.
      return file === mutation.source || file === `apps/desktop/test/${mutation.file}`;
    });
    if (invalidatingFiles.length)
      throw new Error(
        `${id}: remeasure mutation at ${identity.head} after ${invalidatingFiles.join(", ")} changed`,
      );
  }
  if (JSON.stringify(sourceIdentity()) !== JSON.stringify(identity))
    throw new Error("Source identity changed while the consumer audit was running");
  const privateEvidence = verifyPrivateEvidenceTransitions(report);
  const traversal = JSON.parse(readFileSync(graph, "utf-8"));
  const frozenReportEdges = reportGraphAnchors.flatMap(({ title }) => {
    const state = title.match(/^AGY report scope reads (.+) without withdrawing or waking$/)?.[1];
    if (!state) throw new Error(`Unknown report graph anchor ${title}`);
    const file = join(reportGraph, `${state.replaceAll(" ", "-")}.json`);
    const edges = JSON.parse(readFileSync(file, "utf-8"));
    const expected = new Set(
      [0, 1].flatMap((restart) =>
        ["observe", "recheck", "withdraw"].map((action) => `${restart}/${action}`),
      ),
    );
    for (const { restart, from, action, to, effects } of edges) {
      if (
        !expected.delete(`${restart}/${action}`) ||
        from !== state ||
        to !== state ||
        effects.controls !== 0 ||
        effects.nativeWrites !== 0 ||
        effects.notifications !== 0 ||
        effects.queueChanged !== false ||
        effects.reportChanged !== false ||
        effects.turns !== 0
      )
        throw new Error(
          `Invalid frozen report transition ${JSON.stringify({ restart, from, action, to, effects })}`,
        );
    }
    if (expected.size)
      throw new Error(`Missing frozen report transition ${state}: ${[...expected]}`);
    return edges;
  });
  const record = {
    head: identity.head,
    tree: identity.tree,
    clean: !identity.status,
    actionCount: edges.length,
    anchorReferences: edges.reduce((count, { anchors }) => count + anchors.length, 0),
    distinctCaseCount: new Set(
      edges.flatMap(({ anchors }) => anchors.map(({ case: name }) => name)),
    ).size,
    edges,
    traversal,
    frozenReportEdges,
    privateEvidence,
    writePortAudit,
  };
  if (output)
    writeFileSync(resolve(output), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
  console.log(
    `${record.actionCount} consumer boundaries, ${writePortAudit.total} registered mutation write sites, ${record.anchorReferences} anchor references, ${record.distinctCaseCount} distinct anchors and ${traversal.edges.length} queue transitions and ${frozenReportEdges.length} frozen report transitions and ${privateEvidence.reduce((total, { outcomes }) => total + outcomes.length, 0)} private transition cases passed`,
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
