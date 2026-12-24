import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createOpenCodeArtifactObserver,
  observeOpenCodeArtifact,
} from "../../../packages/backend/src/agents/opencode/artifacts";
import {
  assertOpenCodeBindingObservation,
  captureOpenCodeBinding,
  recheckOpenCodeBinding,
  type OpenCodeBindingInputs,
} from "../../../packages/backend/src/agents/opencode/binding";
import { inspectOpenCodePath } from "../../../packages/backend/src/agents/opencode/physical";

const fakeRuntime = { platform: "darwin", arch: "arm64" } as const;
const artifactBytes = Buffer.alloc(64);
artifactBytes.writeUInt32LE(0xfeedfacf, 0);
artifactBytes.writeUInt32LE(0x0100000c, 4);
const testArtifact = {
  ...fakeRuntime,
  source: "fixture",
  distribution: "fixture-release",
  releaseDigest: "synthetic distribution",
  executableDigest: createHash("sha256").update(artifactBytes).digest("hex"),
  version: "1.18.32",
  supported: true,
};
const observeTestArtifact = createOpenCodeArtifactObserver([testArtifact], fakeRuntime);

describe.runIf(process.platform !== "win32")("OpenCode P0/P1 binding", () => {
  let root: string;
  let current: OpenCodeBindingInputs;
  let database: string;
  let modelConfig: string;
  let readCurrent: () => OpenCodeBindingInputs;

  function directory(path: string) {
    mkdirSync(path, { recursive: true });
    return inspectOpenCodePath(path, "preview-required")!.identity;
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ak-opencode-binding-")));
    const home = join(root, "home");
    const project = join(root, "project");
    const config = join(root, "config");
    const data = join(root, "data");
    const parent = directory(join(data, "opencode"));
    const artifact = join(root, "opencode");
    const temp = join(root, "tmp");
    database = join(parent.path, "opencode.db");
    modelConfig = join(config, "opencode", "config.json");
    directory(join(config, "opencode"));
    directory(join(project, ".git", "objects"));
    directory(join(project, ".git", "refs"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    directory(home);
    directory(temp);
    writeFileSync(
      modelConfig,
      JSON.stringify({ model: "fixture/model-a", autoupdate: false, plugin: [] }),
    );
    writeFileSync(
      join(project, ".git", "config"),
      "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n",
    );
    writeFileSync(artifact, artifactBytes, { mode: 0o700 });
    current = {
      artifact: { path: artifact, ...testArtifact },
      cwd: project,
      environment: {
        HOME: home,
        XDG_CONFIG_HOME: config,
        XDG_DATA_HOME: data,
        TMPDIR: temp,
        OPENCODE_DB: database,
      },
      workspace: {
        registeredId: "registered",
        archiveWorkspaceId: "archive",
        project,
        roots: [project],
      },
      intent: {
        sourceSessionId: "source",
        target: "opencode",
        action: "import",
        includePreCompactionHistory: true,
      },
      authorization: {
        registeredId: "registered",
        active: true,
        scopeEpoch: "epoch-a",
        scopeDigest: "a".repeat(64),
        target: { kind: "database", path: database, parent },
        actions: ["import"],
      },
      configurationFacts: { noActiveOrganization: true, username: "fixture" },
    };
    readCurrent = () => current;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("captures a stable binding without initializing the target or environment directories", () => {
    const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    expect(before.model).toEqual({ providerId: "fixture", modelId: "model-a" });
    expect(before.database.file).toBeNull();
    expect(recheckOpenCodeBinding(before, readCurrent, observeTestArtifact).fingerprint).toBe(
      before.fingerprint,
    );
    expect(existsSync(database)).toBe(false);
    expect(existsSync(join(root, "home", ".local", "state"))).toBe(false);
  });

  it("keeps irrelevant cwd and channel changes out of an absolute database binding", () => {
    const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    const cwd = directory(join(current.cwd, "child")).path;
    current = {
      ...current,
      cwd,
      environment: { ...current.environment, OPENCODE_CHANNEL: "fixture-other" },
    };
    expect(recheckOpenCodeBinding(before, readCurrent, observeTestArtifact).fingerprint).toBe(
      before.fingerprint,
    );
  });

  it("does not infer data-root authorization from a path with the same prefix", () => {
    const parent = directory(join(root, "data-other"));
    const unauthorized = join(parent.path, "opencode.db");
    const approved = directory(join(root, "data"));
    current = {
      ...current,
      environment: { ...current.environment, OPENCODE_DB: unauthorized },
      authorization: {
        ...current.authorization,
        target: { kind: "data-root", root: approved, parent },
      },
    };
    expect(() => captureOpenCodeBinding(readCurrent, observeTestArtifact)).toThrow(
      "physical-target-unverified",
    );
    expect(existsSync(unauthorized)).toBe(false);
  });

  it("invalidates same-value reauthorization", () => {
    const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    current = { ...current, authorization: { ...current.authorization, scopeEpoch: "epoch-b" } };
    expect(() => recheckOpenCodeBinding(before, readCurrent, observeTestArtifact)).toThrow(
      "preview-required",
    );
  });

  it("resamples current authority after configuration", () => {
    const revoked = { ...current, authorization: { ...current.authorization, active: false } };
    const read = vi.fn(readCurrent).mockReturnValueOnce(current).mockReturnValueOnce(revoked);
    expect(() => captureOpenCodeBinding(read, observeTestArtifact)).toThrow("preview-required");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("rejects same-byte replacement of the selected file", () => {
    writeFileSync(database, "same");
    const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    renameSync(database, database + ".old");
    copyFileSync(database + ".old", database);
    expect(() => recheckOpenCodeBinding(before, readCurrent, observeTestArtifact)).toThrow(
      "physical-target-unverified",
    );
  });

  it("rejects changing the approved parent even when the exact file stays", () => {
    writeFileSync(database, "database");
    const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    const previous = join(root, "previous-parent");
    renameSync(before.database.parent.path, previous);
    mkdirSync(before.database.parent.path);
    renameSync(join(previous, "opencode.db"), database);
    expect(() => captureOpenCodeBinding(readCurrent, observeTestArtifact)).toThrow(
      "physical-target-unverified",
    );
    expect(() => recheckOpenCodeBinding(before, readCurrent, observeTestArtifact)).toThrow(
      "physical-target-unverified",
    );
  });

  it("rejects a changed effective model in the same library", () => {
    const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    writeFileSync(
      modelConfig,
      JSON.stringify({ model: "fixture/model-b", autoupdate: false, plugin: [] }),
    );
    expect(() => recheckOpenCodeBinding(before, readCurrent, observeTestArtifact)).toThrow(
      "configuration-unverified",
    );
    expect(existsSync(database)).toBe(false);
  });

  it("binds the launch directory when the pinned build uses relative XDG data", () => {
    const parent = directory(join(current.cwd, "relative-data", "opencode"));
    const relativeDatabase = join(parent.path, "opencode.db");
    current = {
      ...current,
      environment: {
        ...current.environment,
        OPENCODE_DB: undefined,
        XDG_DATA_HOME: "relative-data",
      },
      authorization: {
        ...current.authorization,
        target: { kind: "database", path: relativeDatabase, parent },
      },
      configurationFacts: { username: "fixture" },
    };
    const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    expect(before.selector).toMatchObject({ path: relativeDatabase, cwd: current.cwd });
    const newCwd = directory(join(current.cwd, "child")).path;
    current = { ...current, cwd: newCwd };
    expect(() => recheckOpenCodeBinding(before, readCurrent, observeTestArtifact)).toThrow(
      "physical-target-unverified",
    );
    expect(existsSync(join(newCwd, "relative-data"))).toBe(false);
  });

  it("rejects a new library before initializing it", () => {
    const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    const alternate = join(before.database.parent.path, "alternate.db");
    current = { ...current, environment: { ...current.environment, OPENCODE_DB: alternate } };
    expect(() => recheckOpenCodeBinding(before, readCurrent, observeTestArtifact)).toThrow(
      "physical-target-unverified",
    );
    expect(existsSync(alternate)).toBe(false);
  });

  it("requires a current organization fact without reading a library as configuration", () => {
    const config = JSON.stringify({ model: "fixture/model-a", autoupdate: false, plugin: [] });
    writeFileSync(database, config);
    current = { ...current, configurationFacts: {} };
    expect(() => captureOpenCodeBinding(readCurrent, observeTestArtifact)).toThrow(
      "configuration-unverified",
    );
    current = {
      ...current,
      configurationFacts: { noActiveOrganization: true, username: "fixture" },
      environment: { ...current.environment, OPENCODE_CONFIG: database },
    };
    expect(() => captureOpenCodeBinding(readCurrent, observeTestArtifact)).toThrow(
      "configuration-unverified",
    );
  });

  it("detects a changed selector within the same grant even before configuration starts", () => {
    const parent = current.authorization.target.parent;
    current = {
      ...current,
      authorization: {
        ...current.authorization,
        target: { kind: "data-root", root: parent, parent },
      },
    };
    const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    const alternate = join(parent.path, "alternate.db");
    current = {
      ...current,
      configurationFacts: {},
      environment: { ...current.environment, OPENCODE_DB: alternate },
    };
    expect(() => recheckOpenCodeBinding(before, readCurrent, observeTestArtifact)).toThrow(
      "environment-changed",
    );
    expect(existsSync(alternate)).toBe(false);
  });

  it("detects a changed executable even with identical bytes and release metadata", () => {
    const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    renameSync(current.artifact.path, current.artifact.path + ".old");
    writeFileSync(current.artifact.path, artifactBytes, { mode: 0o700 });
    expect(() => recheckOpenCodeBinding(before, readCurrent, observeTestArtifact)).toThrow(
      "unverified-artifact",
    );
  });

  it("binds the registered identity, archive, and caller's intent independently", () => {
    const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    const cases: OpenCodeBindingInputs[] = [
      { ...current, workspace: { ...current.workspace, archiveWorkspaceId: "other-archive" } },
      { ...current, workspace: { ...current.workspace, registeredId: "other-owner" } },
      { ...current, intent: { ...current.intent, sourceSessionId: "another-source" } },
      { ...current, intent: { ...current.intent, action: "launch" } },
      { ...current, intent: { ...current.intent, includePreCompactionHistory: false } },
    ];
    for (const changed of cases) {
      expect(() => recheckOpenCodeBinding(before, () => changed, observeTestArtifact)).toThrow(
        "preview-required",
      );
    }
  });

  it("rejects an unsupported build before reading configuration or accepting an intent", () => {
    const blocked = createOpenCodeArtifactObserver(
      [{ ...testArtifact, version: "2.5.1", supported: false }],
      fakeRuntime,
    );
    current = { ...current, environment: { OPENCODE_CONFIG_CONTENT: "unproved inline input" } };
    expect(() => captureOpenCodeBinding(readCurrent, blocked)).toThrow(
      "unsupported-service-version",
    );
    expect(existsSync(database)).toBe(false);
  });

  it("rejects the synthetic executable against the production record and rejects a wrapper against a matching digest", () => {
    expect(() =>
      observeOpenCodeArtifact({
        path: current.artifact.path,
        source: "anomalyco/opencode",
        distribution: "github-release:579999982:opencode-darwin-arm64.zip",
        releaseDigest: "fa643f93401c13508d8d513780e54ce9cc01203d501114be9b88d62408b8101f",
      }),
    ).toThrow("unverified-artifact");
    const otherBuild = createOpenCodeArtifactObserver(
      [{ ...testArtifact, executableDigest: "b".repeat(64) }],
      fakeRuntime,
    );
    expect(() => otherBuild(current.artifact)).toThrow("unverified-artifact");
    const wrapper = "#!/bin/sh\nprintf '1.18.32\\n'\n";
    writeFileSync(current.artifact.path, wrapper);
    chmodSync(current.artifact.path, 0o700);
    const observeWrapper = createOpenCodeArtifactObserver(
      [{ ...testArtifact, executableDigest: createHash("sha256").update(wrapper).digest("hex") }],
      fakeRuntime,
    );
    expect(() => observeWrapper(current.artifact)).toThrow("unverified-artifact");
  });
});

describe("OpenCode binding observation product", () => {
  const baseline = {
    artifact: "artifact",
    selector: "selector",
    physical: "physical",
    configuration: "configuration",
  };
  const stages = ["P0", "after P1", "before effect", "after effect", "before delivery"];
  const values = ["same", "changed", "missing"];
  function sample(kind: string, expected: string) {
    return kind === "same" ? expected : kind === "changed" ? "changed" : null;
  }
  const cases = stages.flatMap((stage) =>
    values.flatMap((artifact) =>
      values.flatMap((selector) =>
        values.flatMap((physical) =>
          values.map((result) => ({ stage, artifact, selector, physical, result })),
        ),
      ),
    ),
  );
  expect(cases).toHaveLength(405);

  it.each(cases)(
    "$stage: $artifact / $selector / $physical / $result",
    ({ artifact, selector, physical, result }) => {
      const current = {
        artifact: sample(artifact, baseline.artifact),
        selector: sample(selector, baseline.selector),
        physical: sample(physical, baseline.physical),
        configuration: sample(result, baseline.configuration),
      };
      const expected = [
        [artifact, "unverified-artifact"],
        [selector, "environment-changed"],
        [physical, "physical-target-unverified"],
        [result, "configuration-unverified"],
      ].find(([status]) => status !== "same")?.[1];
      const check = () => assertOpenCodeBindingObservation(baseline, current);
      if (expected) expect(check).toThrow(expected);
      else expect(check).not.toThrow();
    },
  );
});
