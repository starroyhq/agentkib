import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditFiles,
  auditTitlePattern,
  verifyConsumerAnchors,
} from "../test/fixtures/evidence-consumer-audit.mjs";

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL("..", import.meta.url));
const root = fileURLToPath(new URL("../../..", import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), "agentkib-evidence-audit-"));
const raw = join(temporary, "vitest.json");
const graph = join(temporary, "queue-transition-graph.json");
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
  const runner = spawnSync(
    process.execPath,
    [
      resolve(require.resolve("vitest/package.json"), "../vitest.mjs"),
      "run",
      "--project",
      "desktop",
      "--no-cache",
      "--no-fsModuleCache",
      "--reporter=json",
      `--outputFile=${raw}`,
      `--testNamePattern=${auditTitlePattern}`,
      ...auditFiles,
    ],
    {
      cwd: desktop,
      env: { ...process.env, AGENTKIB_QUEUE_TRANSITION_RECORD: graph },
      stdio: "inherit",
    },
  );
  if (runner.error) throw runner.error;
  const report = JSON.parse(readFileSync(raw, "utf-8"));
  const edges = verifyConsumerAnchors(report);
  if (runner.status !== 0 || !report.success)
    throw new Error("Vitest did not complete successfully");
  if (JSON.stringify(sourceIdentity()) !== JSON.stringify(identity))
    throw new Error("Source identity changed while the consumer audit was running");
  const traversal = JSON.parse(readFileSync(graph, "utf-8"));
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
  };
  if (output)
    writeFileSync(resolve(output), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
  console.log(
    `${record.actionCount} consumer boundaries, ${record.anchorReferences} anchor references, ${record.distinctCaseCount} distinct anchors and ${traversal.edges.length} queue transitions passed`,
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
