import { spawnSync } from "node:child_process";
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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
import {
  openCodeLaunchEnvironment,
  selectOpenCodeDatabase,
} from "../../../packages/backend/src/agents/opencode/selection";
import { o1bCases, o1bEnvironment, o1bRoot } from "./fixtures/opencode-1x-o1b";

const commandAttempt = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("unexpected native command in binding test");
  }),
);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  exec: commandAttempt,
  execFile: commandAttempt,
  execSync: commandAttempt,
  execFileSync: commandAttempt,
  fork: commandAttempt,
  spawn: commandAttempt,
  spawnSync: commandAttempt,
}));

vi.mock("../../../packages/backend/src/agents/opencode/selection", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../packages/backend/src/agents/opencode/selection")
    >();
  return { ...actual, openCodeLaunchEnvironment: vi.fn(actual.openCodeLaunchEnvironment) };
});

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

  function initProject(project: string) {
    directory(join(project, ".git", "objects"));
    directory(join(project, ".git", "refs"));
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(project, ".git", "config"),
      "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n",
    );
  }

  beforeEach(() => {
    commandAttempt.mockClear();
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
    initProject(project);
    directory(home);
    directory(temp);
    writeFileSync(
      modelConfig,
      JSON.stringify({ model: "fixture/model-a", autoupdate: false, plugin: [] }),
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
  afterEach(() => {
    vi.mocked(openCodeLaunchEnvironment).mockReset();
    rmSync(root, { recursive: true, force: true });
  });

  it("records a native command attempt before it can execute", () => {
    expect(() => spawnSync("unused-probe")).toThrow("unexpected native command in binding test");
    expect(commandAttempt).toHaveBeenCalledTimes(1);
  });

  it.each(o1bCases)("reconciles O1b $name against the initial target and current grant", (row) => {
    for (const label of ["P", "Q"]) {
      const project = join(root, label);
      initProject(project);
      writeFileSync(
        join(project, "opencode.json"),
        JSON.stringify({
          autoupdate: false,
          instructions: [`${label}.md`],
        }),
      );
      writeFileSync(join(project, `${label}.md`), "synthetic instruction\n");
    }
    for (const name of [
      "home",
      "home2",
      "data",
      "data2",
      "config",
      "config2",
      "state",
      "cache",
      "tmp",
      "selected",
    ]) {
      directory(join(root, "B", name));
    }
    const staticModel = (file: string, model: string) => {
      directory(dirname(file));
      writeFileSync(file, JSON.stringify({ model, autoupdate: false, plugin: [] }));
    };
    staticModel(join(root, "B/config/opencode/opencode.json"), "fixture/model-b");
    staticModel(join(root, "B/config2/opencode/opencode.json"), "fixture/xdg-config");
    staticModel(join(root, "B/selected/opencode.json"), "fixture/other-config");
    if (row.kind === "file") {
      for (const [file, body] of row.fileEdits ?? []) {
        writeFileSync(join(root, file), body.replaceAll(o1bRoot, root));
      }
    }

    const cwd = row.kind === "file" && row.cwd ? row.cwd.replace(o1bRoot, root) : join(root, "P");
    const environment = {
      ...Object.fromEntries(
        Object.entries({ ...o1bEnvironment, ...(row.kind === "file" ? row.changed : {}) }).map(
          ([key, value]) => [key, value?.replace(o1bRoot, root)],
        ),
      ),
      TMPDIR: join(root, "B/tmp"),
      ...(row.kind === "memory" ? { OPENCODE_DB: row.opened } : {}),
    };
    const databasePathOptions = row.kind === "arguments" ? [row.flag] : undefined;
    current = {
      ...current,
      cwd,
      environment,
      databasePathOptions,
      workspace: { ...current.workspace, project: cwd, roots: [cwd] },
    };

    if (row.kind === "file") {
      const target = join(root, row.opened);
      const parentPath = dirname(target);
      const initialParent = inspectOpenCodePath(parentPath, "physical-target-unverified")?.identity;
      expect(initialParent?.kind ?? null).toBe(row.parentPresent ? "directory" : null);
      expect(selectOpenCodeDatabase(environment, cwd)).toMatchObject({
        path: target,
        branch: row.branch ?? "xdg",
      });

      // Model a previously granted parent without leaving additional folders in the O1b initial layout.
      const firstCreated = mkdirSync(parentPath, { recursive: true });
      const parent = inspectOpenCodePath(parentPath, "physical-target-unverified")!.identity;
      if (firstCreated) rmSync(firstCreated, { recursive: true });
      current = {
        ...current,
        authorization: {
          ...current.authorization,
          active: false,
          target: { kind: "data-root", root: directory(root), parent },
        },
      };
      expect(() => captureOpenCodeBinding(readCurrent, observeTestArtifact)).toThrow(
        "preview-required",
      );
      current = { ...current, authorization: { ...current.authorization, active: true } };
      if (row.parentPresent) {
        const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
        expect(before.selector.path).toBe(target);
        expect(before.database).toEqual({ parent, file: null });
        expect(recheckOpenCodeBinding(before, readCurrent, observeTestArtifact).fingerprint).toBe(
          before.fingerprint,
        );
      } else {
        expect(() => captureOpenCodeBinding(readCurrent, observeTestArtifact)).toThrow(
          "physical-target-unverified",
        );
        expect(existsSync(parentPath)).toBe(false);
      }
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        expect(existsSync(target + suffix)).toBe(false);
      }
    } else {
      // O1b's memory/argument cases never selected a physical file.
      expect(() => selectOpenCodeDatabase(environment, cwd, databasePathOptions)).toThrow(
        "physical-target-unverified",
      );
      expect(() => captureOpenCodeBinding(readCurrent, observeTestArtifact)).toThrow(
        "physical-target-unverified",
      );
      current = { ...current, authorization: { ...current.authorization, active: false } };
      expect(() => captureOpenCodeBinding(readCurrent, observeTestArtifact)).toThrow(
        "preview-required",
      );
      expect(existsSync(join(root, "B/data/opencode"))).toBe(false);
      expect(existsSync(join(root, "B/selected/argv-file.db"))).toBe(false);
    }
    expect(commandAttempt).toHaveBeenCalledTimes(0);
  });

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

  describe.each(["capture", "recheck"] as const)("%s environment snapshot", (operation) => {
    function checkSecondRound(secondRound: OpenCodeBindingInputs) {
      const original = captureOpenCodeBinding(readCurrent, observeTestArtifact);
      const read = vi.fn(readCurrent).mockReturnValueOnce(current).mockReturnValueOnce(secondRound);
      const result =
        operation === "capture"
          ? captureOpenCodeBinding(read, observeTestArtifact)
          : recheckOpenCodeBinding(original, read, observeTestArtifact);
      expect(read).toHaveBeenCalledTimes(2);
      expect(result.fingerprint).toBe(original.fingerprint);
      expect(result.database).toEqual(original.database);
      expect(result.selector.path).toBe(database);
      expect(selectOpenCodeDatabase(result.environment, result.cwd).path).toBe(database);
      return result;
    }

    it("rechecks a stable environment", () => {
      writeFileSync(database, "same contents");
      checkSecondRound({ ...current, environment: { ...current.environment } });
    });

    it("refuses a change already present at the start of the second round", () => {
      writeFileSync(database, "same contents");
      const alternate = join(dirname(database), "other.db");
      copyFileSync(database, alternate);
      expect(() =>
        checkSecondRound({
          ...current,
          environment: { ...current.environment, OPENCODE_DB: alternate },
        }),
      ).toThrow("physical-target-unverified");
    });

    it.each(["environment reference", "database value", "live environment"] as const)(
      "keeps the verified database when the %s changes within the second round",
      (change) => {
        writeFileSync(database, "same contents");
        const alternate = join(dirname(database), "other.db");
        copyFileSync(database, alternate);
        const environment = { ...current.environment, OPENCODE_DB: database };
        const alternateEnvironment = { ...environment, OPENCODE_DB: alternate };
        const target = current.authorization.target;
        const readDatabase = vi.fn().mockReturnValueOnce(database).mockReturnValue(alternate);
        const readEnvironment = vi
          .fn()
          .mockReturnValueOnce(environment)
          .mockReturnValue(alternateEnvironment);
        const observeGrantParent = vi.fn(() => {
          environment.OPENCODE_DB = alternate;
          return target.parent;
        });
        let secondRound: OpenCodeBindingInputs = { ...current, environment };

        if (change === "environment reference") {
          Object.defineProperty(secondRound, "environment", { get: readEnvironment });
        } else if (change === "database value") {
          Object.defineProperty(environment, "OPENCODE_DB", {
            get: readDatabase,
            enumerable: true,
          });
        } else {
          secondRound = {
            ...secondRound,
            authorization: {
              ...current.authorization,
              target: Object.defineProperty({ ...target }, "parent", { get: observeGrantParent }),
            },
          };
        }
        const result = checkSecondRound(secondRound);
        expect(result.environment.OPENCODE_DB).toBe(database);
        if (change === "environment reference") expect(readEnvironment).toHaveBeenCalledTimes(1);
        if (change === "database value") expect(readDatabase).toHaveBeenCalledTimes(1);
        if (change === "live environment") {
          expect(observeGrantParent).toHaveBeenCalled();
          expect(environment.OPENCODE_DB).toBe(alternate);
        }
      },
    );

    it.each([
      "cannot acquire",
      "cannot enumerate",
      "cannot read",
      "key removed",
      "key added",
      "non-string value",
      "inherited launch value",
    ])("refuses an incomplete environment snapshot when the source %s", (failure) => {
      const environment = { ...current.environment };
      const sourceFailure = () => {
        throw new Error("private snapshot input");
      };
      if (failure === "inherited launch value") {
        Object.setPrototypeOf(environment, { OPENCODE_CHANNEL: "inherited-channel" });
      } else if (failure === "cannot read") {
        Object.defineProperty(environment, "OPENCODE_CHANNEL", {
          get: sourceFailure,
          enumerable: true,
        });
      } else if (failure === "non-string value") {
        Object.defineProperty(environment, "OPENCODE_CHANNEL", { value: null, enumerable: true });
      } else if (failure === "key added" || failure === "key removed") {
        Object.defineProperty(environment, "FIXTURE_ENV_CHANGE", {
          enumerable: true,
          get() {
            if (failure === "key added") environment.FIXTURE_ADDED_AFTER_COPY = "fixture";
            else delete environment.OPENCODE_DB;
            return "fixture";
          },
        });
      }
      const secondRound: OpenCodeBindingInputs = {
        ...current,
        environment:
          failure === "cannot enumerate"
            ? new Proxy(environment, { ownKeys: sourceFailure })
            : environment,
      };
      if (failure === "cannot acquire") {
        Object.defineProperty(secondRound, "environment", { get: sourceFailure });
      }
      expect(() => checkSecondRound(secondRound)).toThrow(
        expect.objectContaining({ name: "OpenCodeBindingError", reason: "environment-changed" }),
      );
    });
  });

  describe.each(["inherited key", "throwing key", "changing inventory"] as const)(
    "binding refusal priority with a %s",
    (failure) => {
      function brokenEnvironment() {
        const environment = { ...current.environment };
        if (failure === "inherited key") {
          Object.setPrototypeOf(environment, { OPENCODE_CHANNEL: "fixture" });
        } else {
          Object.defineProperty(environment, "OPENCODE_CHANNEL", {
            enumerable: true,
            get() {
              if (failure === "throwing key") throw new Error("synthetic snapshot error");
              environment.FIXTURE_NEW_KEY = "fixture";
              return "fixture";
            },
          });
        }
        return environment;
      }

      function replaceDatabase() {
        renameSync(database, database + ".old");
        copyFileSync(database + ".old", database);
      }

      it("rejects a known unsupported path option before acquiring the environment", () => {
        const readEnvironment = vi.fn(brokenEnvironment);
        const input = { ...current, databasePathOptions: ["--db"] };
        Object.defineProperty(input, "environment", { get: readEnvironment });
        expect(() => captureOpenCodeBinding(() => input, observeTestArtifact)).toThrow(
          "physical-target-unverified",
        );
        expect(readEnvironment).not.toHaveBeenCalled();
      });

      it("reports replacement of the previously verified file without resolving a new path", () => {
        writeFileSync(database, "same bytes");
        const original = captureOpenCodeBinding(readCurrent, observeTestArtifact);
        const readBroken = () => ({ ...current, environment: brokenEnvironment() });
        expect(() => recheckOpenCodeBinding(original, readBroken, observeTestArtifact)).toThrow(
          "environment-changed",
        );
        replaceDatabase();
        expect(() => recheckOpenCodeBinding(original, readBroken, observeTestArtifact)).toThrow(
          "physical-target-unverified",
        );
      });

      it("reports replacement between P0 rounds even when the second snapshot fails", () => {
        writeFileSync(database, "same bytes");
        const input = { ...current, environment: brokenEnvironment() };
        const read = vi
          .fn(readCurrent)
          .mockImplementationOnce(readCurrent)
          .mockImplementationOnce(() => {
            replaceDatabase();
            return input;
          });
        expect(() => captureOpenCodeBinding(read, observeTestArtifact)).toThrow(
          "physical-target-unverified",
        );
        expect(read).toHaveBeenCalledTimes(2);
      });

      it("reports an environment failure without an earlier verified target", () => {
        const environment = brokenEnvironment();
        environment.OPENCODE_DB = join(dirname(database), "unverified-sibling.db");
        expect(() =>
          captureOpenCodeBinding(() => ({ ...current, environment }), observeTestArtifact),
        ).toThrow("environment-changed");
      });
    },
  );

  it.each([
    ["capture", 1],
    ["capture", 2],
    ["recheck", 1],
    ["recheck", 2],
  ] as const)("rejects a valid alternate launch path on %s round %i", (operation, round) => {
    const original = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    const projected = vi.mocked(openCodeLaunchEnvironment);
    projected.mockClear();
    if (round === 2) projected.mockReturnValueOnce(original.environment);
    const alternate = join(dirname(database), "other.db");
    const altered = { ...original.environment, OPENCODE_DB: alternate };
    expect(selectOpenCodeDatabase(altered, original.cwd).path).toBe(alternate);
    projected.mockReturnValueOnce(altered);
    const check = () =>
      operation === "capture"
        ? captureOpenCodeBinding(readCurrent, observeTestArtifact)
        : recheckOpenCodeBinding(original, readCurrent, observeTestArtifact);
    expect(check).toThrow("environment-changed");
    expect(projected).toHaveBeenCalledTimes(round);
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

  it.each(["selector", "unusable temporary directory"])(
    "reports replaced physical target ahead of a changed %s",
    (change) => {
      writeFileSync(database, "same");
      const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
      if (change === "selector") {
        current = {
          ...current,
          environment: { ...current.environment, OPENCODE_DB: "opencode.db" },
        };
        expect(() => recheckOpenCodeBinding(before, readCurrent, observeTestArtifact)).toThrow(
          "environment-changed",
        );
      } else {
        current = {
          ...current,
          environment: { ...current.environment, TMPDIR: join(root, "missing-temp") },
        };
      }
      renameSync(database, database + ".old");
      copyFileSync(database + ".old", database);
      expect(() => recheckOpenCodeBinding(before, readCurrent, observeTestArtifact)).toThrow(
        "physical-target-unverified",
      );
    },
  );

  it.each([
    "opencode.db/",
    "./opencode.db//",
    "opencode.db/.",
    "opencode.db/..",
    ".",
    "..",
    "/absolute.db/",
  ])("rejects the directory-shaped database override %s during capture and recheck", (name) => {
    const parent = current.authorization.target.parent;
    current = {
      ...current,
      authorization: {
        ...current.authorization,
        target: { kind: "data-root", root: parent, parent },
      },
    };
    const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    current = {
      ...current,
      environment: {
        ...current.environment,
        OPENCODE_DB: name.startsWith("/") ? parent.path + name : name,
      },
    };
    expect(() => captureOpenCodeBinding(readCurrent, observeTestArtifact)).toThrow(
      "physical-target-unverified",
    );
    expect(() => recheckOpenCodeBinding(before, readCurrent, observeTestArtifact)).toThrow(
      "physical-target-unverified",
    );
    expect(existsSync(database)).toBe(false);
  });

  it("accepts a normalized relative file but refuses a retained symlink", () => {
    const parent = current.authorization.target.parent;
    current = {
      ...current,
      environment: { ...current.environment, OPENCODE_DB: "./unused/../opencode.db" },
      authorization: {
        ...current.authorization,
        target: { kind: "data-root", root: parent, parent },
      },
    };
    const before = captureOpenCodeBinding(readCurrent, observeTestArtifact);
    expect(before.selector.path).toBe(database);
    expect(recheckOpenCodeBinding(before, readCurrent, observeTestArtifact).fingerprint).toBe(
      before.fingerprint,
    );
    symlinkSync(join(root, "unobserved"), database);
    expect(() => captureOpenCodeBinding(readCurrent, observeTestArtifact)).toThrow(
      "physical-target-unverified",
    );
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

describe("OpenCode binding comparison", () => {
  const baseline = {
    artifact: "artifact",
    selector: "selector",
    physical: "physical",
    configuration: "configuration",
  };
  const values = ["same", "changed", "missing"];
  function sample(kind: string, expected: string) {
    return kind === "same" ? expected : kind === "changed" ? "changed" : null;
  }
  const cases = values.flatMap((artifact) =>
    values.flatMap((selector) =>
      values.flatMap((physical) =>
        values.map((configuration) => ({
          artifact,
          selector,
          physical,
          configuration,
          observed: {
            artifact: sample(artifact, baseline.artifact),
            selector: sample(selector, baseline.selector),
            physical: sample(physical, baseline.physical),
            configuration: sample(configuration, baseline.configuration),
          },
        })),
      ),
    ),
  );

  it("has 81 independent inputs to the comparison predicate", () => {
    expect(cases).toHaveLength(81);
    expect(new Set(cases.map(({ observed }) => JSON.stringify(observed))).size).toBe(81);
    expect(new Set(o1bCases.map(({ name }) => name)).size).toBe(42);
  });

  it.each(cases)(
    "$artifact artifact / $selector selector / $physical physical target / $configuration configuration",
    ({ artifact, selector, physical, configuration, observed }) => {
      const expected = [
        [artifact, "unverified-artifact"],
        [physical, "physical-target-unverified"],
        [selector, "environment-changed"],
        [configuration, "configuration-unverified"],
      ].find(([status]) => status !== "same")?.[1];
      const check = () => assertOpenCodeBindingObservation(baseline, observed);
      if (expected) expect(check).toThrow(expected);
      else expect(check).not.toThrow();
    },
  );
});
