import { readFileSync } from "node:fs";
import { REMOTE_ROUTE } from "@agentkib/runtime-protocol";
import { parseAst } from "vite";
import { expect, it } from "vitest";
import { preservesCapabilityResponse } from "./session-read-routes";

// This is the capability exception list for both 6-5 guards. Other operations
// still have their rollout paths until they adopt the scoped exit.
const capabilityExceptions = [
  { route: "/codex/capabilities", tier: "allowlist" },
  { route: "/managed/capabilities", tier: "allowlist" },
];
const tiers = ["allowlist", "full", "lan"] as const;

type Node = {
  type: string;
  name?: string;
  operator?: string;
  start: number;
  end: number;
  argument?: Node;
  arguments?: Node[];
  body?: Node | Node[];
  callee?: Node;
  id?: Node;
  init?: Node;
  key?: Node;
  left?: Node;
  object?: Node;
  property?: Node;
  right?: Node;
  test?: Node;
  value?: Node;
};

function parse(file: string) {
  return parseAst(readFileSync(new URL(file, import.meta.url), "utf8"), { lang: "ts" }, file);
}

function matchingNodes(value: unknown, matches: (node: Node) => boolean): Node[] {
  if (Array.isArray(value)) return value.flatMap((child) => matchingNodes(child, matches));
  if (!value || typeof value !== "object" || !("type" in value)) return [];
  const node = value as Node;
  return [
    ...(matches(node) ? [node] : []),
    ...Object.values(node).flatMap((child) => matchingNodes(child, matches)),
  ];
}

function callsTo(node: Node, name: string, receiver: string) {
  const { callee } = node;
  return (
    node.type === "CallExpression" &&
    callee?.type === "MemberExpression" &&
    callee.property?.name === name &&
    (receiver === "this"
      ? callee.object?.type === "ThisExpression"
      : callee.object?.name === receiver)
  );
}

function conjunctions(node: Node): Node[] {
  if (node.type === "LogicalExpression" && node.operator === "&&" && node.left && node.right)
    return [...conjunctions(node.left), ...conjunctions(node.right)];
  return [node];
}

const projection = parse("session-projection.ts");
const capabilityHandler = matchingNodes(
  projection,
  (node) => node.type === "FunctionDeclaration" && node.id?.name === "readSessionCapabilities",
)[0];

it("exempts exactly two allowlist GETs from the scoped capability response", () => {
  const routes = [
    ...new Set([...Object.values(REMOTE_ROUTE), "/unknown", "/managed/capabilities/"]),
  ];
  const exemptions = routes
    .sort()
    .flatMap((route) =>
      tiers
        .filter((tier) => preservesCapabilityResponse(route, tier))
        .map((tier) => ({ route, tier })),
    );
  expect(exemptions).toEqual(capabilityExceptions);

  const selector = (node: Node) => callsTo(node, "preservesCapabilityResponse", "sessionReads");
  const selected = matchingNodes(projection, selector);
  expect(selected).toHaveLength(1);
  const pending = matchingNodes(
    capabilityHandler,
    (node) => node.type === "VariableDeclarator" && node.id?.name === "pending",
  )[0]?.init;
  expect(pending).toBeDefined();
  const gate = conjunctions(pending!);
  const bypassAt = gate.findIndex(
    (node) =>
      node.type === "UnaryExpression" && node.operator === "!" && node.argument === selected[0],
  );
  const scopedAt = gate.findIndex((node) => callsTo(node, "scopedSessionRead", "svc"));
  expect(bypassAt).toBeGreaterThanOrEqual(0);
  expect(scopedAt).toBeGreaterThan(bypassAt);
});

it("selects the capability route without a backend lookup and keeps old lookups after the scoped exit", () => {
  const selector = matchingNodes(
    parse("session-read-routes.ts"),
    (node) =>
      node.type === "FunctionDeclaration" && node.id?.name === "preservesCapabilityResponse",
  );
  expect(selector).toHaveLength(1);
  expect(matchingNodes(selector[0].body, (node) => node.type === "CallExpression")).toEqual([]);

  // Only the two listed allowlist GETs keep these checks when the new path is
  // available. Backend lookups must stay off the scoped response branch.
  const scopedBranch = matchingNodes(
    capabilityHandler,
    (node) => node.type === "IfStatement" && node.test?.name === "scoped",
  );
  const authorization = matchingNodes(
    capabilityHandler,
    (node) =>
      ["catalogSession", "workspaceAllowed"].some((name) => callsTo(node, name, "svc")) ||
      (node.type === "CallExpression" &&
        node.callee?.name === "lanCodexScopeAllowed" &&
        node.arguments?.[0]?.name === "svc"),
  );
  expect(scopedBranch).toHaveLength(1);
  expect(authorization.length).toBeGreaterThan(0);
  expect(authorization.every((node) => node.start > scopedBranch[0].end)).toBe(true);
});
