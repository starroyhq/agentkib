import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  captureBaseline,
  duplicateUiPrimitiveViolations,
  registryEntries,
  scanSource,
  tightenedBaseline,
  validateBaseline,
  violations,
} from "./check-architecture.mjs";

const app = "apps/desktop/src/session.tsx";
const empty = { agent: {}, large: {}, compatibility: {} };
const heading = "## Tracked branches\n";
const table = (rows) =>
  heading +
  "| 代码位置 | 标识符或注释片段 | 保留原因 | 支持版本 | 删除条件 |\n" +
  "| --- | --- | --- | --- | --- |\n" +
  rows;
const record = (file, marker, removal = "Delete after readers migrate") =>
  `| \`${file}\` | \`${marker}\` | Reads old data | Through 0.38.0 | ${removal} |\n`;
const lines = (amount) => "run();\r\n".repeat(amount);
const scan = (sources) =>
  new Map(
    Object.entries(sources).map(([file, source]) => [
      file,
      { source, ...scanSource(file, source) },
    ]),
  );

test("finds real Agent comparisons, including reversed, wrapped, loose and switch cases", () => {
  const source = [
    'if (agent === "codex") run();',
    "if ('claude-code' !== agent) run();",
    'if (agent == ("deepseek-harness" as const)) run();',
    'switch (agent) { case "devin": run(); }',
    "if (agent != `antigravity`) run();",
    'if (agent === /* split */\n "grok-build") run();',
    '// agent === "codex"',
    'const example = `agent === "devin"`;',
    'type Agent = "codex" | "devin";',
    'const identity = { "claude-code": "Claude Code" };',
    'const doc = <span>case "codex":</span>;',
    'if (agent === "native") run();',
  ].join("\n");
  const result = scanSource(app, source);
  assert.equal(result.agentJudgments.length, 6);
  assert.match(violations(scan({ [app]: source }), empty, new Map())[0], /session\.tsx:1/);
});

test("exempts Agent implementation directories and the central Provider declaration from comparisons", () => {
  const text = 'agent === "codex";\n// legacy bridge';
  assert.equal(
    scanSource("packages/backend/src/agents/codex/control.ts", text).agentJudgments.length,
    0,
  );
  assert.equal(
    scanSource("packages/session-ui/src/agents/claude-code/turn-notice.tsx", text).agentJudgments
      .length,
    0,
  );
  // Shared code under an agents/ folder still counts: the ACP layer, backend agents/ top-level
  // files, shared session-ui dispatch and the desktop Agents feature.
  for (const shared of [
    "packages/backend/src/agents/acp/native-launch.ts",
    "packages/backend/src/agents/project-agent-role-adapters.ts",
    "packages/session-ui/src/agents/session-approvals.ts",
    "apps/desktop/src/features/agents/agent-capabilities.ts",
  ])
    assert.equal(scanSource(shared, text).agentJudgments.length, 1, shared);
  assert.equal(
    scanSource("packages/runtime-protocol/src/session-providers.ts", text).agentJudgments.length,
    0,
  );
  assert.equal(
    scanSource("packages/session-ui/src/session-provider.ts", text).agentJudgments.length,
    1,
  );
  assert.equal(scanSource("packages/backend/src/agents/codex/control.ts", text).markers.size, 1);
});

test("ACP adapter code cannot import process creation around the launch boundary", () => {
  const folder = "packages/backend/src/agents/antigravity/";
  const checked = violations(
    scan({
      [folder + "direct.ts"]: 'import { spawn as start } from "node:child_process";',
      [folder + "lazy.ts"]: 'void import("child_process");',
      [folder + "required.ts"]: 'const start = require("cross-spawn");',
      [folder + "type.ts"]: 'import type { ChildProcess } from "node:child_process";',
      "packages/backend/src/agents/acp/native-launch.ts":
        'import { spawn } from "node:child_process";',
    }),
    empty,
    new Map(),
  );
  assert.deepEqual(
    checked.map((entry) => entry.split(":")[0]),
    [folder + "direct.ts", folder + "lazy.ts", folder + "required.ts"],
  );
});

test("uses each file's own comparison limit", () => {
  const source = 'agent === "codex";';
  const baseline = captureBaseline(scan({ [app]: source }));
  assert.deepEqual(violations(scan({ [app]: source }), baseline, new Map()), []);
  const changes = violations(
    scan({
      [app]: source + '\nagent === "devin";',
      "packages/backend/src/sessions/control.ts": source,
    }),
    baseline,
    new Map(),
  );
  assert.equal(changes.length, 2);
  assert.match(changes[0], /increased from 1 to 2/);
  assert.match(changes[1], /increased from 0 to 1/);
});

test("counts physical lines, enforces caps for old and new product files, and skips tests", () => {
  const old = "packages/backend/src/sessions/old.ts";
  const baseline = captureBaseline(scan({ [old]: lines(1502) }));
  const changes = violations(
    scan({
      [old]: lines(1503).trimEnd(),
      "packages/backend/src/sessions/new.ts": lines(1501),
      "packages/backend/src/sessions/exact.ts": lines(1500),
      "packages/backend/src/sessions/new.test.ts": lines(1501),
      "apps/desktop/test/fixture.ts": lines(1501),
      "apps/desktop/src/styles.css": "\r".repeat(1501),
      "docs/guide.md": lines(1501),
    }),
    baseline,
    new Map(),
  );
  assert.equal(changes.length, 3);
  assert.match(changes[0], /1503 lines.*1502-line budget/);
  assert.match(changes[1], /1501 lines.*1500-line budget/);
  assert.match(changes[2], /styles\.css/);
});

test("exempts generated contracts from Agent comparisons and line caps only", () => {
  const generatedTs = "packages/runtime-protocol/src/generated/remote-contract.ts";
  const generatedDart = "packages/runtime-protocol/generated/remote_protocol.g.dart";
  const handwritten = "packages/runtime-protocol/src/remote-contract.ts";
  const source = 'agent === "codex";\nconst legacyMode = 1;\n' + lines(1501);
  const baseline = captureBaseline(
    scan({ [generatedTs]: source, [generatedDart]: lines(1501), [handwritten]: source }),
  );
  assert.deepEqual(baseline.agent, { [handwritten]: 1 });
  assert.deepEqual(baseline.large, { [handwritten]: 1503 });
  assert.deepEqual(baseline.compatibility[generatedTs], { "identifier: legacyMode": 1 });
});

test("counts parsed identifiers and comments, including private names and multiline comments", () => {
  const file = "packages/backend/src/sessions/native.js";
  const source = [
    "const legacyMode = 1; const item = {legacyMode};",
    "class Reader { #compatPath() {} }",
    "/* Fallback to old settings.",
    " * Keep legacy settings readable. */",
    'const example = "fallback // legacy";',
  ].join("\n");
  const markers = scanSource(file, source).markers;
  assert.equal(markers.get("identifier: legacyMode").length, 2);
  assert.equal(markers.get("identifier: #compatPath").length, 1);
  assert.equal(markers.get("comment: Fallback to old settings.").length, 1);
  assert.equal(markers.get("comment: Keep legacy settings readable.").length, 1);
  assert.equal(markers.size, 4);
});

test("requires registration for new occurrences, tied to the path and exact marker", () => {
  const baseline = captureBaseline(scan({ [app]: "const legacyMode = 1;" }));
  const source = "const legacyMode = 1; use(legacyMode);\n// Fallback to old settings.";
  const files = scan({ [app]: source, "packages/backend/src/sessions/new.ts": source });
  const registry = registryEntries(
    table(record(app, "legacyMode") + record(app, "Fallback to old settings")),
  );
  const changes = violations(files, baseline, registry);
  assert.equal(changes.length, 2);
  assert.ok(changes.every((error) => error.startsWith("packages/backend/src/sessions/new.ts:")));
  const bad = registryEntries(table(record(app, "legacy")));
  assert.equal(violations(scan({ [app]: source }), baseline, bad).length, 2);
});

test("rejects malformed and duplicate registry entries", () => {
  assert.throws(() => registryEntries(table(record(app, "legacyMode", " "))), /Invalid/);
  assert.throws(() => registryEntries(table(record(app, "legacyMode").repeat(2))), /Duplicate/);
  assert.throws(() => registryEntries(table(record(app, "normalIdentifier"))), /Invalid/);
  assert.throws(() => registryEntries("## Another table"), /Missing/);
});

test("tightening lowers existing budgets, removes resolved files, and never accepts new entries", () => {
  const old = {
    agent: { [app]: 3, "missing.ts": 1 },
    large: { [app]: 2200, "other.ts": 1600 },
    compatibility: { [app]: { "identifier: legacyName": 5, "comment: fallback": 1 } },
  };
  const actual = {
    agent: { [app]: 2, "new.ts": 4 },
    large: { [app]: 1700, "new.ts": 4000 },
    compatibility: { [app]: { "identifier: legacyName": 4, "identifier: legacyNew": 1 } },
  };
  assert.deepEqual(tightenedBaseline(old, actual), {
    agent: { [app]: 2 },
    large: { [app]: 1700 },
    compatibility: { [app]: { "identifier: legacyName": 4 } },
  });
  assert.throws(() => validateBaseline({ ...old, large: { [app]: 0 } }), /Invalid/);
});

function gitFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "arch-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const script = fileURLToPath(new URL("./check-architecture.mjs", import.meta.url));
  const lint = (...args) =>
    spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8" });
  const baselineFile = "scripts/architecture-baseline.json";
  const registry = "docs/development/compat-registry.md";
  const write = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const writeBaseline = (baseline) => write(baselineFile, JSON.stringify(baseline));
  const commit = () => {
    git("add", ".");
    git(
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "user.name=Fixture",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD").trim();
  };
  git("init", "-q");
  mkdirSync(join(root, "apps/desktop/src"), { recursive: true });
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "docs/development"), { recursive: true });
  write(registry, table(""));
  return {
    lint,
    write,
    writeBaseline,
    commit,
    registry,
    readBaseline: () => JSON.parse(readFileSync(join(root, baselineFile), "utf8")),
  };
}

test("CLI uses the trusted Git tree for adoption and blocks raised limits or removed registry rows", (t) => {
  const { lint, write, writeBaseline, commit, registry, readBaseline } = gitFixture(t);
  write(app, 'check(é === "devin");');
  const initial = commit();
  writeBaseline({ ...empty, agent: { [app]: 2 } });
  assert.match(lint("--base", initial).stderr, /baseline grew/);
  writeBaseline({ ...empty, agent: { [app]: 1 } });
  const adoption = lint("--base", initial);
  assert.equal(adoption.status, 0, adoption.stderr);
  const admitted = commit();

  write(app, "const legacyMode = 1;");
  const rejected = lint("--tighten", "--base", admitted);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /register identifier: legacyMode/);
  write(registry, table(record(app, "legacyMode")));
  const tightened = lint("--tighten", "--base", admitted);
  assert.equal(tightened.status, 0, tightened.stderr);
  assert.deepEqual(readBaseline(), empty);
  const shrunk = commit();
  writeBaseline({ ...empty, agent: { [app]: 1 } });
  assert.match(lint("--base", shrunk).stderr, /baseline grew/);
  writeBaseline(empty);
  write(registry, table(""));
  assert.match(lint("--base", shrunk).stderr, /register identifier: legacyMode/);
});

test("CLI adoption admits Agent comparisons the ownership rule newly counts, and no more", (t) => {
  const { lint, write, writeBaseline, commit } = gitFixture(t);
  const feature = "apps/desktop/src/features/agents/agent-policy.ts";
  write(feature, 'if (agent === "codex") open();');
  writeBaseline(empty);
  const base = commit();
  const dependencies = {
    packageDirection: {},
    desktopRuntime: {},
    backendCycles: [],
    agentCoupling: {},
    backendTopLevel: 0,
  };
  writeBaseline({ ...empty, ...dependencies, agent: { [feature]: 1 } });
  const adopted = lint("--base", base);
  assert.equal(adopted.status, 0, adopted.stderr);
  writeBaseline({ ...empty, ...dependencies, agent: { [feature]: 2 } });
  assert.match(lint("--base", base).stderr, /baseline grew/);
});

test("CLI rejects raising any counted dependency section over the base", (t) => {
  const { lint, write, writeBaseline, commit } = gitFixture(t);
  const coupled = "packages/backend/src/sessions/quota.ts";
  const renderer = "apps/desktop/src/status.ts";
  const protocol = "packages/runtime-protocol/src/bridge.ts";
  write("packages/backend/src/agents/claude/limits.ts", "export const read = 1;");
  write(coupled, 'import { read } from "../agents/claude/limits";');
  write("apps/desktop/electron/main/codes.ts", "export const codes = 1;");
  write(renderer, 'import { codes } from "../electron/main/codes";');
  write("packages/claude-bridge-plugin/src/frame.ts", "export const frame = 1;");
  write(protocol, 'import { frame } from "../../claude-bridge-plugin/src/frame";');
  const recorded = {
    ...empty,
    packageDirection: { [`${protocol} -> packages/claude-bridge-plugin`]: 1 },
    desktopRuntime: { [renderer]: 1 },
    backendCycles: [],
    agentCoupling: { [`${coupled} -> agents/claude`]: 1 },
    backendTopLevel: 0,
  };
  writeBaseline(recorded);
  const base = commit();
  assert.equal(lint("--base", base).status, 0);
  for (const [section, key] of [
    ["agentCoupling", `${coupled} -> agents/claude`],
    ["packageDirection", `${protocol} -> packages/claude-bridge-plugin`],
    ["desktopRuntime", renderer],
  ]) {
    writeBaseline({ ...recorded, [section]: { ...recorded[section], [key]: 2 } });
    assert.match(lint("--base", base).stderr, /baseline grew/, section);
  }
});

test("CLI reads package manifests to resolve backend subpath imports", (t) => {
  const { lint, write, writeBaseline } = gitFixture(t);
  write(
    "packages/backend/package.json",
    JSON.stringify({ exports: { "./limits": "./src/agents/claude/limits.ts" } }),
  );
  write("packages/backend/src/agents/claude/limits.ts", "export const read = 1;");
  write("apps/desktop/electron/main/menu.ts", 'import { read } from "@agentkib/backend/limits";');
  const dependencies = {
    packageDirection: {},
    desktopRuntime: {},
    backendCycles: [],
    agentCoupling: {},
    backendTopLevel: 0,
  };
  writeBaseline({ ...empty, ...dependencies });
  const reached = lint();
  assert.equal(reached.status, 1);
  assert.match(
    reached.stderr,
    /^apps\/desktop\/electron\/main\/menu\.ts:1: .* -> agents\/claude reaches/m,
  );
  writeBaseline({
    ...empty,
    ...dependencies,
    agentCoupling: { "apps/desktop/electron/main/menu.ts -> agents/claude": 1 },
  });
  assert.equal(lint().status, 0);
});

const moved = "apps/desktop/src/session-tools.ts";
const comparison = 'if (agent === "codex") dispatch();';
const marker = "// Fallback for older clients.";
const markerBudget = { ["comment: " + marker.slice(3)]: 1 };

test("new files can receive Agent and compatibility budgets actually released by source files", (t) => {
  const { lint, write, writeBaseline, commit, registry, readBaseline } = gitFixture(t);
  write(app, comparison + "\n" + marker);
  writeBaseline({ ...empty, agent: { [app]: 1 }, compatibility: { [app]: markerBudget } });
  write(registry, table(record(app, marker.slice(3))));
  const base = commit();

  write(app, "");
  write(moved, comparison + "\n" + marker);
  const movedBudget = {
    ...empty,
    agent: { [moved]: 1 },
    compatibility: { [moved]: markerBudget },
  };
  writeBaseline(movedBudget);
  assert.match(lint("--base", base).stderr, /session-tools.ts:2: register comment/);
  write(registry, table(record(moved, marker.slice(3))));
  const check = lint("--base", base, "--tighten");
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(readBaseline(), movedBudget);
});

test("new files cannot receive more counts than the base contained", (t) => {
  const { lint, write, writeBaseline, commit } = gitFixture(t);
  write(app, comparison);
  writeBaseline({ ...empty, agent: { [app]: 1 } });
  const base = commit();
  write(app, "");
  write(moved, comparison.repeat(2));
  writeBaseline({ ...empty, agent: { [moved]: 2 } });
  assert.match(lint("--base", base).stderr, /claim 2 agent counts, but originals released only 1/);

  write(moved, marker);
  writeBaseline({ ...empty, compatibility: { [moved]: markerBudget } });
  assert.match(
    lint("--base", base).stderr,
    /claim 1 compatibility counts, but originals released only 0/,
  );
});

test("a transfer cannot borrow spare ceiling from another existing file", (t) => {
  const { lint, write, writeBaseline, commit, registry } = gitFixture(t);
  const other = "apps/desktop/src/existing.ts";
  write(app, comparison + "\n" + marker);
  write(other, "");
  writeBaseline({
    ...empty,
    agent: { [app]: 1, [other]: 1 },
    compatibility: { [app]: markerBudget, [other]: markerBudget },
  });
  write(registry, table(record(app, marker.slice(3)) + record(other, marker.slice(3))));
  const base = commit();
  write(app, "");
  write(other, comparison + "\n" + marker);
  write(moved, 'if (agent === "devin") dispatch();');
  writeBaseline({ ...empty, agent: { [other]: 1, [moved]: 1 } });
  assert.match(lint("--base", base).stderr, /claim 1 agent counts, but originals released only 0/);

  write(moved, marker);
  writeBaseline({
    ...empty,
    agent: { [other]: 1 },
    compatibility: { [other]: markerBudget, [moved]: markerBudget },
  });
  write(registry, table(record(other, marker.slice(3)) + record(moved, marker.slice(3))));
  assert.match(
    lint("--base", base).stderr,
    /claim 1 compatibility counts, but originals released only 0/,
  );
});

test("spare ceilings and previously existing files do not qualify as transfers", (t) => {
  const { lint, write, writeBaseline, commit } = gitFixture(t);
  const other = "apps/desktop/src/existing.ts";
  write(other, "");
  write(app, comparison);
  writeBaseline({ ...empty, agent: { [app]: 2 } });
  const base = commit();

  write(moved, comparison);
  writeBaseline({ ...empty, agent: { [app]: 1, [moved]: 1 } });
  assert.match(lint("--base", base).stderr, /claim 1 agent counts, but originals released only 0/);

  write(app, "");
  write(moved, "");
  write(other, comparison);
  writeBaseline({ ...empty, agent: { [other]: 1 } });
  assert.match(lint("--base", base).stderr, /baseline grew compared with the base commit/);
});

test("forbids duplicate UI primitives across packages/ui, desktop, and web while allowing tests", () => {
  assert.deepEqual(
    duplicateUiPrimitiveViolations([
      "packages/ui/src/button.tsx",
      "apps/desktop/src/components/ui/button.test.tsx",
      "apps/desktop/src/components/ui/switch.tsx",
      "apps/web/src/features/conversation/components/dialog.test.tsx",
    ]),
    [],
  );

  const dupErrors = duplicateUiPrimitiveViolations([
    "packages/ui/src/button.tsx",
    "apps/desktop/src/components/ui/button.tsx",
    "apps/web/src/features/conversation/components/ui/button.tsx",
    "apps/desktop/src/components/ui/switch.tsx",
    "apps/web/src/components/ui/switch.tsx",
  ]);
  assert.equal(dupErrors.length, 4);
  assert.ok(
    dupErrors.some(
      (e) =>
        e.includes("apps/desktop/src/components/ui/button.tsx") &&
        e.includes("packages/ui/src/button.tsx"),
    ),
  );
  assert.ok(
    dupErrors.some(
      (e) =>
        e.includes("apps/web/src/features/conversation/components/ui/button.tsx") &&
        e.includes("packages/ui/src/button.tsx"),
    ),
  );
  assert.ok(
    dupErrors.some(
      (e) =>
        e.includes("apps/web/src/components/ui/switch.tsx") &&
        e.includes("apps/desktop/src/components/ui/switch.tsx"),
    ),
  );
});

const none = (sources, baseline = empty) => violations(scan(sources), baseline, new Map());

test("keeps package dependencies pointing down and allows only the recorded reverse imports", () => {
  const protocol = "packages/runtime-protocol/src/bridge.ts";
  const reverse = 'import { frame } from "../../claude-bridge-plugin/src/frame.js";\n';
  const sources = { [protocol]: reverse, "packages/claude-bridge-plugin/src/frame.ts": "" };
  const baseline = captureBaseline(scan(sources));
  assert.deepEqual(baseline.packageDirection, {
    [`${protocol} -> packages/claude-bridge-plugin`]: 1,
  });
  assert.deepEqual(none(sources, baseline), []);
  const added = none({ ...sources, [protocol]: reverse + reverse }, baseline);
  assert.equal(added.length, 1);
  assert.match(
    added[0],
    /bridge\.ts:2: packages\/runtime-protocol must not depend on packages\/claude-bridge-plugin/,
  );
  assert.match(added[0], /--tighten/);

  // Allowed directions, by package name or relative path.
  assert.deepEqual(
    none({
      "packages/web-client/src/client.ts": 'import { codes } from "@agentkib/runtime-protocol";',
      "packages/session-ui/src/view.tsx": 'import { client } from "@agentkib/web-client";',
      "packages/backend/src/sessions/read.ts":
        'import type { X } from "@agentkib/runtime-protocol";',
      "packages/backend/src/sessions/read.test.ts": 'import { App } from "@agentkib/desktop";',
    }),
    [],
  );
  const wrong = none({
    "packages/session-catalog/src/rows.ts": 'import { card } from "@agentkib/ui";',
    "packages/session-ui/src/view.tsx":
      'import { backend } from "@agentkib/backend/claude-sessions";',
    "packages/backend/src/sessions/read.ts": 'import type { Row } from "@agentkib/session-ui";',
    "packages/ui/src/button.tsx": 'import { codes } from "@agentkib/runtime-protocol";',
  });
  assert.equal(wrong.length, 4);
});

test("counts runtime imports between the desktop renderer and main process, not type imports", () => {
  const renderer = "apps/desktop/src/features/remote/status.ts";
  const main = "apps/desktop/electron/main/web/admin-errors.ts";
  const sources = {
    [main]: "export const codes = [];",
    [renderer]: 'import type { Code } from "../../../electron/main/web/admin-errors";',
  };
  assert.deepEqual(none(sources), []);
  const runtime = 'import { codes } from "../../../electron/main/web/admin-errors";\n';
  const baseline = captureBaseline(scan({ ...sources, [renderer]: runtime }));
  assert.deepEqual(baseline.desktopRuntime, { [renderer]: 1 });
  assert.deepEqual(none({ ...sources, [renderer]: runtime }, baseline), []);
  const more = none(
    {
      ...sources,
      [renderer]: runtime,
      "apps/desktop/electron/main/menu.ts": 'import en from "../../src/locales/en.json";',
    },
    baseline,
  );
  assert.equal(more.length, 1);
  assert.match(more[0], /electron\/main\/menu\.ts:1: runtime import across apps\/desktop\/src/);
});

test("allows the recorded backend runtime cycles and reports any other", () => {
  const a = "packages/backend/src/mcp.ts";
  const b = "packages/backend/src/mcp-oauth.ts";
  const c = "packages/backend/src/sessions/c.ts";
  const sources = {
    [a]: 'import { b } from "./mcp-oauth";',
    [b]: 'import { a } from "./mcp.js";',
    [c]: 'import type { A } from "../mcp"; const later = () => import("../mcp");',
  };
  const baseline = captureBaseline(scan(sources));
  assert.deepEqual(baseline.backendCycles, [[b, a]]);
  assert.deepEqual(none(sources, baseline), []);
  const grown = none(
    {
      ...sources,
      [c]: 'import { a } from "../mcp";',
      [a]: 'import "./mcp-oauth"; import "./sessions/c";',
    },
    baseline,
  );
  assert.equal(grown.filter((error) => /new runtime import cycle/.test(error)).length, 1);
  assert.match(
    grown.find((error) => /cycle/.test(error)),
    /mcp-oauth\.ts <-> packages\/backend\/src\/mcp\.ts <-> packages\/backend\/src\/sessions\/c\.ts/,
  );
  // A cycle that splits keeps only the remaining part.
  assert.deepEqual(
    tightenedBaseline(
      { ...empty, backendCycles: [[a, b, c]] },
      { ...empty, backendCycles: [[b, a]] },
    ).backendCycles,
    [[b, a]],
  );
});

test("limits one Agent reaching into another and shared code reaching into an Agent", () => {
  const devin = "packages/backend/src/agents/devin/devin-executable.ts";
  const codex = "packages/backend/src/agents/codex/executable.ts";
  const shared = "packages/backend/src/sessions/web-read.ts";
  const entry = "packages/backend/src/index.ts";
  const registry = "packages/backend/src/sessions/providers.ts";
  const sources = {
    [codex]: "export const find = 1;",
    [devin]: 'import { find } from "../codex/executable";',
    "packages/backend/src/agents/codex/other.ts": 'import { find } from "./executable";',
    "packages/backend/src/agents/codex/session-provider.ts": "export class Provider {}",
    [entry]:
      'import { Provider } from "./agents/codex/session-provider";\nimport { find } from "./agents/codex/executable";',
    [registry]: 'import { find } from "../agents/codex/executable";',
    [shared]: 'import type { Find } from "../agents/codex/executable";',
  };
  const baseline = captureBaseline(scan(sources));
  assert.deepEqual(baseline.agentCoupling, {
    [`${devin} -> agents/codex`]: 1,
    [`${entry} -> agents/codex`]: 1,
  });
  assert.deepEqual(none(sources, baseline), []);
  // Re-exporting an Agent's code through either assembly file counts.
  const forwarded = none(
    {
      ...sources,
      [registry]: 'export { find } from "../agents/codex/executable";',
      [entry]: sources[entry] + '\nexport * from "./agents/codex/session-provider";',
    },
    baseline,
  );
  assert.equal(forwarded.length, 2);
  assert.match(forwarded.join("\n"), /providers\.ts:1: .* -> agents\/codex reaches/);
  assert.match(forwarded.join("\n"), /index\.ts:3: .* -> agents\/codex imports a whole module/);
  const reached = none(
    { ...sources, [shared]: 'import { find } from "../agents/codex/executable";' },
    baseline,
  );
  assert.equal(reached.length, 1);
  assert.match(
    reached[0],
    /web-read\.ts:1: .* -> agents\/codex reaches into another Agent's implementation/,
  );
});

test("counts each runtime name, app imports through backend subpaths, and not the shared ACP layer", () => {
  const shared = "packages/backend/src/quota.ts";
  const desktop = "apps/desktop/electron/main/index.ts";
  const launch = "packages/backend/src/agents/acp/launch.ts";
  const sources = {
    "packages/backend/package.json": JSON.stringify({
      exports: {
        "./claude-limits": "./src/agents/claude/limits.ts",
        "./quota": { default: "./src/quota.ts" },
      },
    }),
    "packages/backend/src/agents/claude/limits.ts":
      "export const read = 1, write = 2; export type Limit = number;",
    [shared]: 'import { read, type Limit } from "./agents/claude/limits";',
    [desktop]:
      'import type { Limit } from "@agentkib/backend/claude-limits";\nimport { quota } from "@agentkib/backend/quota";',
    "packages/backend/src/agents/acp/client.ts": "export const connect = 1;",
    "packages/backend/src/agents/devin/runner.ts": 'import { connect } from "../acp/client";',
    [launch]: 'import { read } from "../claude/limits";',
  };
  const baseline = captureBaseline(scan(sources));
  assert.deepEqual(baseline.agentCoupling, {
    [`${launch} -> agents/claude`]: 1,
    [`${shared} -> agents/claude`]: 1,
  });
  assert.deepEqual(none(sources, baseline), []);
  const widened = none(
    { ...sources, [shared]: 'import { read, write, type Limit } from "./agents/claude/limits";' },
    baseline,
  );
  assert.equal(widened.length, 1);
  assert.match(widened[0], /quota\.ts:1: .* -> agents\/claude reaches into/);
  const app = none(
    { ...sources, [desktop]: 'import { read } from "@agentkib/backend/claude-limits";' },
    baseline,
  );
  assert.equal(app.length, 1);
  assert.match(app[0], /^apps\/desktop\/electron\/main\/index\.ts:1: .* -> agents\/claude/);
});

test("a whole-module import counts as reaching all of an Agent, however it is written", () => {
  const shared = "packages/backend/src/sessions/web-read.ts";
  const target = "packages/backend/src/agents/claude/claude-host-state.ts";
  const sources = {
    [target]: "export const hostState = 1, boot = 2;",
    [shared]: 'import { hostState, boot } from "../agents/claude/claude-host-state";',
  };
  const baseline = captureBaseline(scan(sources));
  assert.deepEqual(baseline.agentCoupling, { [`${shared} -> agents/claude`]: 2 });
  for (const source of [
    'import * as c from "../agents/claude/claude-host-state";',
    'import boot, * as c from "../agents/claude/claude-host-state";',
    'export * from "../agents/claude/claude-host-state";',
    'export * as c from "../agents/claude/claude-host-state";',
    'const c = await import("../agents/claude/claude-host-state");',
    "const c = await import(`../agents/claude/claude-host-state`);",
    'const c = require("../agents/claude/claude-host-state");',
  ]) {
    const files = scan({ ...sources, [shared]: source });
    const errors = violations(files, baseline, new Map());
    assert.equal(errors.length, 1, source);
    assert.match(errors[0], /web-read\.ts:1: .* -> agents\/claude imports a whole module/, source);
    // Tightening cannot turn the switch into recorded progress.
    const tightened = tightenedBaseline(baseline, captureBaseline(files));
    assert.equal(violations(files, tightened, new Map()).length, 1, source);
  }
  assert.deepEqual(
    none({ ...sources, [shared]: 'import type * as C from "../agents/claude/claude-host-state";' }),
    [],
  );
});

test("assembly files hand on imported Agent code only as counted exports", () => {
  const executable = "packages/backend/src/agents/codex/executable.ts";
  const registry = "packages/backend/src/sessions/providers.ts";
  const entry = "packages/backend/src/index.ts";
  const sources = {
    [executable]: "export const find = 1;",
    "packages/backend/src/agents/claude/session-provider.ts": "export class Provider {}",
    [registry]: 'import { find } from "../agents/codex/executable";\nregister(find);',
    [entry]: 'import { Provider } from "./agents/claude/session-provider";\nstart(Provider);',
  };
  const topLevel = { ...empty, backendTopLevel: 1 };
  assert.deepEqual(none(sources, topLevel), []);
  for (const [file, source] of [
    [registry, 'import { find } from "../agents/codex/executable";\nexport { find };'],
    [registry, 'import { find as f } from "../agents/codex/executable";\nexport { f as find };'],
    [
      registry,
      'import { find } from "../agents/codex/executable";\nexport const findCodex = find;',
    ],
    [
      registry,
      'import * as codex from "../agents/codex/executable";\nexport const find = codex.find;',
    ],
    [registry, 'import { find } from "../agents/codex/executable";\nexport default find;'],
    [entry, 'import { Provider } from "./agents/claude/session-provider";\nexport { Provider };'],
  ]) {
    const errors = none({ ...sources, [file]: source }, topLevel);
    assert.equal(errors.length, 1, source);
    assert.match(errors[0], /:2: .* -> agents\/(codex|claude) /, source);
  }
  // Public files count both the import and the export of that runtime name.
  const shared = "packages/backend/src/sessions/web-read.ts";
  const forwarded = 'import { find } from "../agents/codex/executable";\nexport { find };';
  assert.deepEqual(captureBaseline(scan({ ...sources, [shared]: forwarded })).agentCoupling, {
    [`${shared} -> agents/codex`]: 2,
  });
});

test("counts assembly exports through one local const binding", () => {
  const target = "packages/backend/src/agents/codex/executable.ts";
  const registry = "packages/backend/src/sessions/providers.ts";
  const sources = { [target]: "export const find = 1;" };

  for (const [importLine, binding] of [
    ['import { find } from "../agents/codex/executable";', "const alias = (find as number);"],
    ['import * as codex from "../agents/codex/executable";', "const alias = codex.find;"],
    ['import * as codex from "../agents/codex/executable";', "const { find: alias } = codex;"],
  ]) {
    const local = `${importLine}\n${binding}`;
    assert.deepEqual(none({ ...sources, [registry]: local }), []);
    const errors = none({ ...sources, [registry]: `${local}\nexport { alias };` });
    assert.equal(errors.length, 1, local);
    assert.match(errors[0], /providers\.ts:3: .* -> agents\/codex reaches/, local);
  }
});

test("an Agent's session-provider exports only the Provider class it declares", () => {
  const file = "packages/backend/src/agents/claude/session-provider.ts";
  const valid = [
    'import { boot } from "./claude-host-state";',
    "export type ProviderOptions = { boot: typeof boot };",
    "export interface ProviderState { ready: boolean }",
    "export class ClaudeSessionProvider {}",
  ].join("\n");
  assert.deepEqual(scanSource(file, valid).providerExports, []);
  for (const [extra, problem] of [
    ["export function helper() {}", /may only export its Provider class/],
    ['export { boot } from "./claude-host-state";', /must not re-export other modules/],
    ["export { boot };", /may only export its Provider class, declared with export class/],
    ['export * from "./claude-host-state";', /must not re-export other modules/],
    ["export const helper = boot;", /may only export its Provider class/],
    ["export default boot;", /may only export its Provider class/],
  ]) {
    const errors = violations(scan({ [file]: `${valid}\n${extra}` }), empty, new Map());
    assert.equal(errors.length, 1, extra);
    assert.match(errors[0], /session-provider\.ts:5: an Agent's session-provider /, extra);
    assert.match(errors[0], problem, extra);
  }
  const none = violations(
    scan({ [file]: valid.replace("export class", "class") }),
    empty,
    new Map(),
  );
  assert.equal(none.length, 1);
  assert.match(none[0], /must export exactly one Provider class, found 0/);
  // Only the registration module itself is held to this; tests and other files are not.
  assert.deepEqual(
    scanSource(
      "packages/backend/src/agents/claude/session-provider.test.ts",
      `${valid}\nexport const x = 1;`,
    ).providerExports,
    [],
  );
});

test("tightening lowers the counted dependency sections to what is left", () => {
  const baseline = {
    ...empty,
    packageDirection: {
      "packages/ui/src/a.ts -> packages/web-client": 3,
      "packages/ui/src/b.ts -> packages/backend": 1,
    },
    desktopRuntime: { "apps/desktop/src/a.ts": 2, "apps/desktop/src/b.ts": 1 },
    agentCoupling: {
      "packages/backend/src/a.ts -> agents/codex": 4,
      "packages/backend/src/b.ts -> agents/claude": 2,
    },
  };
  const actual = {
    ...empty,
    packageDirection: { "packages/ui/src/a.ts -> packages/web-client": 1 },
    desktopRuntime: { "apps/desktop/src/a.ts": 1 },
    agentCoupling: {
      "packages/backend/src/a.ts -> agents/codex": 2,
      "packages/backend/src/c.ts -> agents/dsh": 5,
    },
  };
  const tightened = tightenedBaseline(baseline, actual);
  assert.deepEqual(tightened.packageDirection, {
    "packages/ui/src/a.ts -> packages/web-client": 1,
  });
  assert.deepEqual(tightened.desktopRuntime, { "apps/desktop/src/a.ts": 1 });
  assert.deepEqual(tightened.agentCoupling, { "packages/backend/src/a.ts -> agents/codex": 2 });
});

test("backend and session-ui must not depend on the apps", () => {
  for (const [file, source] of [
    [
      "packages/backend/src/sessions/read.ts",
      'import { App } from "../../../../apps/desktop/src/App";',
    ],
    ["packages/session-ui/src/view.tsx", 'import { route } from "@agentkib/web";'],
  ]) {
    const errors = none({ [file]: source, "apps/desktop/src/App.tsx": "export const App = 1;" });
    assert.equal(errors.length, 1, file);
    assert.match(errors[0], /must not depend on apps\//, file);
  }
});

test("caps the number of top-level backend files", () => {
  const sources = {
    "packages/backend/src/one.ts": "",
    "packages/backend/src/sessions/two.ts": "",
    "packages/backend/src/one.test.ts": "",
  };
  const baseline = captureBaseline(scan(sources));
  assert.equal(baseline.backendTopLevel, 1);
  assert.deepEqual(none(sources, baseline), []);
  const grown = none({ ...sources, "packages/backend/src/three.ts": "" }, baseline);
  assert.equal(grown.length, 1);
  assert.match(
    grown[0],
    /2 top-level files exceed the 1-file budget\. Put new files in a directory/,
  );
  assert.equal(tightenedBaseline(baseline, { ...baseline, backendTopLevel: 0 }).backendTopLevel, 0);
  assert.throws(() => validateBaseline({ ...baseline, backendTopLevel: -1 }), /Invalid/);
  assert.throws(() => validateBaseline({ ...baseline, extra: {} }), /unknown or missing/);
});
