import { describe, expect, it } from "vitest";
import {
  type OpenCodeEnvironment,
  openCodeEffectiveRoots,
  openCodeLaunchEnvironment,
  selectOpenCodeDatabase,
} from "../../../packages/backend/src/agents/opencode/selection";

const root = "/fixture";
const project = `${root}/P`;
const peerProject = `${root}/Q`;
const baseline = {
  HOME: `${root}/B/home`,
  OPENCODE_TEST_HOME: `${root}/B/home`,
  XDG_DATA_HOME: `${root}/B/data`,
  XDG_CONFIG_HOME: `${root}/B/config`,
  XDG_STATE_HOME: `${root}/B/state`,
  XDG_CACHE_HOME: `${root}/B/cache`,
} satisfies OpenCodeEnvironment;

describe("fixed OpenCode 1.18.32 database selection", () => {
  it("rejects the O1b env-db-memory sentinel only at its exact spelling", () => {
    expect(() => selectOpenCodeDatabase({ ...baseline, OPENCODE_DB: ":memory:" }, project)).toThrow(
      "physical-target-unverified",
    );
    expect(selectOpenCodeDatabase({ ...baseline, OPENCODE_DB: "./:memory:" }, project).path).toBe(
      `${root}/B/data/opencode/:memory:`,
    );
  });

  it("keeps only inputs that determine the selected database branch", () => {
    const OPENCODE_DB = `${root}/B/selected/absolute.db`;
    const absolute = selectOpenCodeDatabase({ ...baseline, OPENCODE_DB }, project);
    expect(absolute).toEqual({
      path: OPENCODE_DB,
      branch: "absolute",
      database: OPENCODE_DB,
      dataRoot: null,
      cwd: null,
    });
    expect(selectOpenCodeDatabase({ OPENCODE_DB }, peerProject)).toEqual(absolute);
    expect(
      selectOpenCodeDatabase({ ...baseline, XDG_DATA_HOME: "relative-data" }, project),
    ).toEqual({
      path: `${root}/P/relative-data/opencode/opencode.db`,
      branch: "xdg",
      database: "opencode.db",
      dataRoot: "relative-data",
      cwd: project,
    });
    expect(selectOpenCodeDatabase(baseline, project)).toEqual(
      selectOpenCodeDatabase(baseline, peerProject),
    );
    expect(Object.isFrozen(absolute)).toBe(true);
  });

  it("requires a known absolute cwd to resolve a relative data root", () => {
    expect(() =>
      selectOpenCodeDatabase({ ...baseline, XDG_DATA_HOME: "relative-data" }, "P"),
    ).toThrow("environment-changed");
  });

  it.each(["child.db/", "child.db//", "child.db/.", "child.db/..", ".", ".."])(
    "rejects a terminal directory component in both branches (%s)",
    (name) => {
      for (const OPENCODE_DB of [name, `${root}/B/selected/${name}`]) {
        expect(() => selectOpenCodeDatabase({ ...baseline, OPENCODE_DB }, project)).toThrow(
          "physical-target-unverified",
        );
      }
    },
  );

  it("rejects raw absolute targets whose intermediate parent traversal is unverified", () => {
    expect(() =>
      selectOpenCodeDatabase({ ...baseline, OPENCODE_DB: `${root}/nested/../other.db` }, project),
    ).toThrow("physical-target-unverified");
  });
});

describe("fixed OpenCode 1.18.32 environment", () => {
  it("computes independent effective XDG roots from real HOME and cwd", () => {
    expect(
      openCodeEffectiveRoots(
        {
          HOME: baseline.HOME,
          OPENCODE_TEST_HOME: `${root}/other`,
          XDG_DATA_HOME: "",
          XDG_CONFIG_HOME: "relative-config",
          XDG_CACHE_HOME: `${root}/cache`,
        },
        project,
      ),
    ).toEqual({
      home: baseline.HOME,
      data: `${root}/B/home/.local/share`,
      config: `${root}/P/relative-config`,
      state: `${root}/B/home/.local/state`,
      cache: `${root}/cache`,
    });
  });

  it("retains known binding inputs, enforces policy and leaves unavailable keys absent", () => {
    const launch = openCodeLaunchEnvironment({
      HOME: baseline.HOME,
      PATH: "/external",
      SHELL: "/external/sh",
      OPENCODE_CHANNEL: "fixture",
      OPENCODE_DISABLE_AUTOUPDATE: "false",
      OPENCODE_CONFIG_CONTENT: "",
    });
    expect(launch).toMatchObject({
      HOME: baseline.HOME,
      PATH: "/usr/bin:/bin",
      OPENCODE_CHANNEL: "fixture",
      OPENCODE_DISABLE_AUTOUPDATE: "true",
      OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
      OPENCODE_DISABLE_MODELS_FETCH: "true",
      GIT_CONFIG_GLOBAL: "/dev/null",
    });
    for (const key of ["XDG_DATA_HOME", "OPENCODE_DB", "OPENCODE_CONFIG_CONTENT", "SHELL"]) {
      expect(launch).not.toHaveProperty(key);
    }
    expect(Object.isFrozen(launch)).toBe(true);
  });

  it.each([
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_SERVER_URL",
    "OPENCODE_UNKNOWN_FLAG",
    "ANTHROPIC_API_KEY",
    "OPENAI_BASE_URL",
    "NODE_OPTIONS",
    "DYLD_INSERT_LIBRARIES",
    "HTTPS_PROXY",
  ])("rejects %s without including its value", (key) => {
    const prepareLaunch = () =>
      openCodeLaunchEnvironment({ ...baseline, [key]: "synthetic-secret" });
    expect(prepareLaunch).toThrow(/^configuration-unverified$/);
  });
});
