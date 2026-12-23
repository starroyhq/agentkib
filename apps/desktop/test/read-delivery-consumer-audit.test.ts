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
  matchConsumerAnchors,
} from "./fixtures/read-delivery-consumer-audit.mjs";

it("binds covered delivery consumers to current production sites and both outcomes", () => {
  expect(new Set(consumerEdges.map(({ id }) => id)).size).toBe(consumerEdges.length);
  expect(new Set(consumerEdges.map(({ dimension }) => dimension))).toEqual(
    new Set(["A", "I", "G", "S", "R", "P", "N", "T"]),
  );
  for (const { id, consumer, binding, onLoss, exception, anchors } of consumerEdges) {
    const contents = readFileSync(new URL(`../../../${consumer.path}`, import.meta.url), "utf-8");
    expect(contents, id).toContain(consumer.site);
    expect(binding.trim(), id).not.toBe("");
    expect(onLoss.trim(), id).not.toBe("");
    if (exception !== undefined) expect(exception.trim(), id).not.toBe("");
    expect(
      anchors.map(({ effect }) => effect),
      id,
    ).toEqual(["allow", "withhold"]);
    expect(new Set(anchors.map(({ file, name }) => `${file} > ${name}`)).size, id).toBe(2);
  }
});

it("collects every delivery audit anchor in the ordinary desktop project", async () => {
  const require = createRequire(import.meta.url);
  const directory = mkdtempSync(join(tmpdir(), "agentkib-read-delivery-audit-"));
  const listing = join(directory, "tests.json");
  try {
    await promisify(execFile)(
      process.execPath,
      [
        resolve(require.resolve("vitest/package.json"), "../vitest.mjs"),
        "list",
        "--no-staticParse",
        "--project=desktop",
        "--no-cache",
        "--no-fsModuleCache",
        `--json=${listing}`,
        `--testNamePattern=${auditTitlePattern}`,
        ...auditFiles,
      ],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), timeout: 30_000 },
    );
    const listed = JSON.parse(readFileSync(listing, "utf-8")) as {
      projectName: string;
      file: string;
      name: string;
    }[];
    for (const { file, name } of auditAnchors) {
      const matched = listed.filter(
        (item) =>
          item.projectName === "desktop" &&
          item.file.replaceAll("\\", "/").endsWith(`/apps/desktop/${file}`) &&
          item.name === name,
      );
      expect(matched, `${file} > ${name}`).toHaveLength(1);
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}, 35_000);

it.each(["missing", "skipped", "failed", "ambiguous"] as const)(
  "cannot publish a delivery audit with %s reported execution",
  (fault) => {
    const [edge] = consumerEdges;
    const [allow, withhold] = edge.anchors.map(({ file, name }) => ({
      file: `/checkout/apps/desktop/${file}`,
      name,
      status: "passed",
    }));
    expect(matchConsumerAnchors([allow, withhold], [edge])).toHaveLength(1);
    const invalid =
      fault === "missing"
        ? []
        : fault === "ambiguous"
          ? [withhold, withhold]
          : [{ ...withhold, status: fault }];
    expect(() => matchConsumerAnchors([allow, ...invalid], [edge])).toThrow(edge.id);
  },
);
