// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAst } from "vite";
import { expect, it, vi } from "vitest";
import {
  assertProjectedCapability,
  readDeliveryNow,
  readProtectedCapability,
} from "../../../packages/backend/src/sessions/read-delivery-capability";
import {
  readDeliveryObservation,
  readDeliveryObservationCurrent,
  requireReadDeliveryObservation,
  type ReadDeliveryObservation,
} from "../../../packages/backend/src/sessions/read-delivery-observation";
import {
  openQueueReadWorld,
  queueReadFactsChanged,
} from "../../../packages/backend/src/sessions/queue-read-world";

type Node = {
  type: string;
  name?: string;
  start: number;
  end: number;
  source?: { value?: string };
  object?: Node;
  property?: Node;
  computed?: boolean;
  importKind?: string;
  callee?: Node;
  arguments?: Node[];
  consequent?: Node;
  typeAnnotation?: Node;
  test?: Node;
  argument?: Node;
};

function readSource(file: string) {
  const url = new URL(`../../../packages/backend/src/agents/codex/${file}`, import.meta.url);
  const code = readFileSync(url, "utf8");
  return {
    tree: parseAst(code, { lang: "ts" }, file) as Node,
    text: (node?: Node) => (node ? code.slice(node.start, node.end) : undefined),
  };
}

function walk(value: unknown, inspect: (node: Node) => void | false): void {
  if (!value || typeof value !== "object") return;
  if ("type" in value && inspect(value as Node) === false) return;
  for (const child of Object.values(value)) walk(child, inspect);
}

it("allows no resource or arbitrary callback in the Codex capability projection", () => {
  const imports = ["@agentkib/runtime-protocol", "./codex-goal-capabilities"];
  const calls =
    /^(?:Object\.(?:freeze|assign|fromEntries|values)|Array\.isArray|Boolean|String|codex\w+|coldCodexFeatures|followerUnavailableFeatures|restrictCodexQueueFeatures|follower|inactive|resident|isObject|isDesktopUnavailable|set|feature|[a-zA-Z.]*(?:\.includes|\.some|\.map))$/;
  for (const name of ["codex-capability-projection.ts", "codex-goal-capabilities.ts"]) {
    const { tree, text } = readSource(name);
    walk(tree, (node) => {
      if (node.type === "ImportDeclaration" && node.importKind !== "type")
        expect(imports).toContain(node.source?.value);
      if (node.type === "CallExpression") {
        const arrayFunction =
          node.callee?.type === "MemberExpression" &&
          !node.callee.computed &&
          node.callee.object?.type === "ArrayExpression" &&
          ["includes", "map", "some"].includes(node.callee.property?.name ?? "");
        if (!arrayFunction) expect(text(node.callee)).toMatch(calls);
        expect(node.arguments?.some((arg) => arg.type === "SpreadElement")).toBe(false);
      }
      if (node.type === "Identifier")
        expect([
          "Date",
          "performance",
          "process",
          "globalThis",
          "fetch",
          "eval",
          "Function",
          "Reflect",
        ]).not.toContain(node.name);
      if (node.type === "TSAsExpression") expect(text(node.typeAnnotation)).toBe("const");
      expect([
        "AwaitExpression",
        "NewExpression",
        "ThisExpression",
        "TSNonNullExpression",
      ]).not.toContain(node.type);
    });
  }
});

it("projects all three Codex capability branches through the protected constructor", () => {
  const { tree, text } = readSource("session-provider.ts");
  let projected = 0;
  let sealed = 0;
  walk(tree, (node) => {
    if (node.type === "CallExpression" && text(node.callee) === "readProtectedCapability") {
      expect(text(node.arguments?.[0])).toBe("witness");
      expect(text(node.arguments?.[1])).toBe("sessionId");
      sealed++;
      return;
    }
    if (node.type !== "IfStatement" || text(node.test) !== 'request.operation === "capabilities"')
      return;
    if (!text(node.consequent)?.includes("const queues = captureCodexQueueCapabilities")) return;
    walk(node.consequent, (child) => {
      if (child.type === "ArrowFunctionExpression" || child.type === "FunctionExpression")
        return false;
      if (child.type !== "ReturnStatement") return;
      expect(child.argument?.type).toBe("CallExpression");
      expect(text(child.argument?.callee)).toBe("projectCodexCapability");
      projected++;
    });
  });
  expect(projected).toBe(3);
  expect(sealed).toBe(1);
});

it("binds the capability projection's controls fact to the request", () => {
  const code = readFileSync(
    new URL("../../../packages/backend/src/agents/codex/session-provider.ts", import.meta.url),
    "utf8",
  );
  expect(code).toContain("const controls = request.experimentalEnabled === true;");
  expect(code).not.toMatch(/const controls = .*?(?:process|globalThis|environment|env)/);
});

async function withObservation(
  run: (ctx: {
    root: string;
    world: ReturnType<typeof openQueueReadWorld>;
    observation: ReadDeliveryObservation;
  }) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "capability-construction-"));
  const world = openQueueReadWorld(root);
  const observation: ReadDeliveryObservation = {};
  try {
    await readDeliveryObservation.run(observation, () => run({ root, world, observation }));
  } finally {
    world.close();
    rmSync(root, { recursive: true, force: true });
  }
}

it("admits only the exact capability result produced by the original observation", () =>
  withObservation(async ({ world, observation }) => {
    const result = await readProtectedCapability(world.read("fixture"), "fixture", async () => ({
      sessionId: "fixture",
      features: { send: { available: true } },
    }));
    expect(assertProjectedCapability(observation, result, false)).toBeUndefined();
    expect(assertProjectedCapability(observation, { result }, true)).toBeUndefined();
    expect(() => assertProjectedCapability(observation, { ...result }, false)).toThrow();
    expect(() => assertProjectedCapability(observation, { result: { ...result } }, true)).toThrow();
    await expect(
      readProtectedCapability(world.read("fixture"), "fixture", async () => result),
    ).rejects.toThrow();
  }));

it("refuses a required capability produced outside the constructor", () =>
  withObservation(async ({ observation }) => {
    requireReadDeliveryObservation("capabilities");
    expect(() =>
      assertProjectedCapability(
        observation,
        { sessionId: "fixture", features: { send: { available: true } } },
        false,
      ),
    ).toThrow("session-unavailable");
  }));

it("checks the retained capability epoch without rereading its source", () =>
  withObservation(async ({ root, world, observation }) => {
    const source = vi.fn(() => true);
    const witness = world.read("fixture");
    await readProtectedCapability(witness, "fixture", async () => ({
      sessionId: "fixture",
      enabled: witness.read("ledger", source, Boolean),
    }));
    source.mockClear();
    expect(readDeliveryObservationCurrent(observation, true)).toBe(true);
    expect(source).not.toHaveBeenCalled();
    source.mockReturnValue(false);
    queueReadFactsChanged(root, "ledger", ["fixture"]);
    expect(source).toHaveBeenCalledOnce();
    expect(readDeliveryObservationCurrent(observation, true)).toBe(false);
    expect(source).toHaveBeenCalledOnce();
  }));

it("retains same-meaning commits and retires pending capability reads across two published changes", () =>
  withObservation(async ({ root, world }) => {
    let state = { enabled: true, revision: 1 };
    const witness = world.read("fixture");
    const settled = Promise.withResolvers<void>();
    const recorded = Promise.withResolvers<void>();
    const read = readProtectedCapability(witness, "fixture", async () => {
      const first = witness.read(
        "ledger",
        () => state,
        ({ enabled }) => enabled,
      );
      recorded.resolve();
      await settled.promise;
      return { sessionId: "fixture", enabled: first.enabled };
    });
    await recorded.promise;
    state = { enabled: true, revision: 2 };
    queueReadFactsChanged(root, "ledger", ["fixture"]);
    expect(witness.retained()).toBe(true);
    state = { enabled: false, revision: 3 };
    queueReadFactsChanged(root, "ledger", ["fixture"]);
    state = { enabled: true, revision: 4 };
    queueReadFactsChanged(root, "ledger", ["fixture"]);
    settled.resolve();
    await expect(read).rejects.toThrow("session-unavailable");
  }));

it("expires the capability observation before a slow native result can seal it", () =>
  withObservation(async ({ world, observation }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      observation.collectionDeadline = readDeliveryNow() + 50;
      const native = Promise.withResolvers<{ sessionId: string }>();
      const witness = world.read("fixture");
      const read = readProtectedCapability(witness, "fixture", () => native.promise);
      const refused = expect(read).rejects.toThrow("session-unavailable");
      await vi.advanceTimersByTimeAsync(60);
      await refused;
      native.resolve({ sessionId: "fixture" });
      expect(witness.retained()).toBe(false);
      expect(observation.capability?.output).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  }));
