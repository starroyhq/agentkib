import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditAnchors,
  auditFiles,
  auditTitlePattern,
  matchConsumerAnchors,
} from "../test/fixtures/read-delivery-consumer-audit.mjs";

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL("..", import.meta.url));
const root = resolve(desktop, "../..");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf-8" }).trim();
const source = () => ({
  head: git("rev-parse", "HEAD"),
  tree: git("rev-parse", "HEAD^{tree}"),
  status: git("status", "--porcelain"),
});
const output = process.argv[2];
const before = source();
if (output && before.status) throw new Error("A saved audit record requires a clean checkout");

const directory = mkdtempSync(join(tmpdir(), "agentkib-read-delivery-record-"));
try {
  const listing = join(directory, "results.json");
  const launch = spawnSync(
    process.execPath,
    [
      resolve(require.resolve("vitest/package.json"), "../vitest.mjs"),
      "run",
      "--project=desktop",
      "--no-cache",
      "--no-fsModuleCache",
      "--maxWorkers=2",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${listing}`,
      `--testNamePattern=${auditTitlePattern}`,
      ...auditFiles,
    ],
    { cwd: desktop, stdio: "inherit" },
  );
  if (launch.error) throw launch.error;
  if (launch.status !== 0) throw new Error("Delivery audit execution failed");
  const report = JSON.parse(readFileSync(listing, "utf-8"));
  const cases = report.testResults.flatMap(({ name: file, assertionResults }) =>
    assertionResults.map(({ ancestorTitles, title, status }) => ({
      file,
      name: [...ancestorTitles, title].join(" > "),
      status,
    })),
  );
  const edges = matchConsumerAnchors(cases);
  if (!report.success) throw new Error("Delivery audit report did not pass");
  if (JSON.stringify(source()) !== JSON.stringify(before))
    throw new Error("Source identity changed while the consumer audit was running");
  const record = {
    head: before.head,
    tree: before.tree,
    clean: before.status === "",
    consumerCount: edges.length,
    anchorReferences: edges.reduce((count, { anchors }) => count + anchors.length, 0),
    distinctAnchorCount: auditAnchors.length,
    edges,
  };
  if (output)
    writeFileSync(resolve(output), JSON.stringify(record, null, 2) + "\n", { flag: "wx" });
  console.log(
    `${record.consumerCount} consumer boundaries, ${record.anchorReferences} references and ${record.distinctAnchorCount} distinct audit cases passed`,
  );
} finally {
  rmSync(directory, { force: true, recursive: true });
}
