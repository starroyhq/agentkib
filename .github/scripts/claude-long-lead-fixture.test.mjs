import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const generator = fileURLToPath(
  new URL("../../qa/fixtures/session-shapes/claude-long-lead.mjs", import.meta.url),
);
const leadNativeId = "d61a1654-a34a-46c0-9df5-33b7ac1518ae";
const bootstrap =
  JSON.stringify({ type: "user", uuid: leadNativeId, sessionId: leadNativeId, parentUuid: null }) +
  "\n";

function fixture(t) {
  const tmp = mkdtempSync(path.join(tmpdir(), "agentkib-long-lead-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "sandbox");
  const dataDir = path.join(root, "data");
  const workspace = path.join(root, "workspace");
  const projects = path.join(root, "home", ".claude", "projects");
  const project = path.join(projects, "fixture-project");
  const transcript = path.join(project, leadNativeId + ".jsonl");
  const evidenceDir = path.join(root, "sprint-evidence");
  const shape = path.join(evidenceDir, "shape.json");
  const marker = path.join(root, "sprint-fixture.json");
  for (const dir of [dataDir, workspace, project, evidenceDir]) mkdirSync(dir, { recursive: true });
  const seed = {
    dataDir,
    leadNativeId,
    realTerminalReady: true,
    terminatedAt: 1,
    initialBytes: bootstrap.length,
  };
  writeFileSync(marker, JSON.stringify(seed));
  writeFileSync(transcript, bootstrap);
  const run = () =>
    spawnSync(process.execPath, [generator, root, "--bytes", String(2 * 1024 ** 2)], {
      encoding: "utf8",
    });
  return { tmp, marker, projects, transcript, shape, run };
}

test("publishes evidence without altering a preexisting linked file", (t) => {
  const fixtureDir = fixture(t);
  const sentinel = path.join(fixtureDir.tmp, "original.txt");
  writeFileSync(sentinel, "keep this synthetic file\n");
  linkSync(sentinel, fixtureDir.shape);

  const completed = fixtureDir.run();
  assert.equal(readFileSync(sentinel, "utf8"), "keep this synthetic file\n");
  assert.equal(completed.status, 0, completed.stderr);
  assert.ok(JSON.parse(readFileSync(fixtureDir.shape, "utf8")).afterBytes >= 2 * 1024 ** 2);
});

test(
  "rejects a marker outside the sandbox before reading it",
  { skip: process.platform === "win32" },
  (t) => {
    const fixtureDir = fixture(t);
    const outside = path.join(fixtureDir.tmp, "marker.json");
    renameSync(fixtureDir.marker, outside);
    symlinkSync(outside, fixtureDir.marker, "file");

    const completed = fixtureDir.run();
    assert.equal(completed.status, 1);
    assert.match(completed.stderr, /sprint-fixture\.json.*outside the sandbox/);
    assert.equal(readFileSync(fixtureDir.transcript, "utf8"), bootstrap);
  },
);

test("rejects both the projects root and individual project directories outside the sandbox", (t) => {
  for (const root of [true, false]) {
    const fixtureDir = fixture(t);
    const outside = path.join(fixtureDir.tmp, "other-projects");
    mkdirSync(outside);
    if (root) rmSync(fixtureDir.projects, { recursive: true });
    symlinkSync(
      outside,
      root ? fixtureDir.projects : path.join(fixtureDir.projects, "another-project"),
      "junction",
    );

    const completed = fixtureDir.run();
    assert.equal(completed.status, 1);
    assert.match(completed.stderr, /projects?.*outside the sandbox/);
    if (!root) assert.equal(readFileSync(fixtureDir.transcript, "utf8"), bootstrap);
  }
});
