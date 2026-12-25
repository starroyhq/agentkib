// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { consumerEdges, matchConsumerAnchors } from "./fixtures/read-delivery-consumer-audit.mjs";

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
