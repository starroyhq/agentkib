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
const baselineFile = "B/data/opencode/opencode.db";
const relativeFile = "B/data/opencode/relative.sqlite";

type Opened = {
  name: string;
  changed?: OpenCodeEnvironment;
  cwd?: string;
  opened: string;
  branch?: "absolute" | "home";
  parentPresent?: true;
};

// `opened` transcribes SQLite main from O1b resolution-matrix.json. The
// config and dotenv rows remain selector observations, ahead of static P1.
const opened: readonly Opened[] = [
  { name: "default", opened: baselineFile },
  { name: "env-db-empty", changed: { OPENCODE_DB: "" }, opened: baselineFile },
  {
    name: "env-db-absolute",
    changed: { OPENCODE_DB: `${root}/B/selected/absolute.db` },
    opened: "B/selected/absolute.db",
    branch: "absolute",
    parentPresent: true,
  },
  {
    name: "absolute-with-data2",
    changed: { OPENCODE_DB: `${root}/B/selected/absolute.db`, XDG_DATA_HOME: `${root}/B/data2` },
    opened: "B/selected/absolute.db",
    branch: "absolute",
    parentPresent: true,
  },
  { name: "env-db-relative", changed: { OPENCODE_DB: "relative.sqlite" }, opened: relativeFile },
  {
    name: "relative-with-data2",
    changed: { OPENCODE_DB: "relative.sqlite", XDG_DATA_HOME: `${root}/B/data2` },
    opened: "B/data2/opencode/relative.sqlite",
  },
  {
    name: "env-db-parent",
    changed: { OPENCODE_DB: "../relative.sqlite" },
    opened: "B/data/relative.sqlite",
    parentPresent: true,
  },
  {
    name: "env-disable-channel",
    changed: { OPENCODE_DISABLE_CHANNEL_DB: "true" },
    opened: baselineFile,
  },
  {
    name: "env-enable-channel",
    changed: { OPENCODE_DISABLE_CHANNEL_DB: "false" },
    opened: baselineFile,
  },
  {
    name: "env-db-vs-channel",
    changed: { OPENCODE_DISABLE_CHANNEL_DB: "1", OPENCODE_DB: "relative.sqlite" },
    opened: relativeFile,
  },
  {
    name: "env-channel-label",
    changed: { OPENCODE_CHANNEL: "o1b-fixture" },
    opened: baselineFile,
  },
  {
    name: "xdg-data-absolute2",
    changed: { XDG_DATA_HOME: `${root}/B/data2` },
    opened: "B/data2/opencode/opencode.db",
  },
  {
    name: "xdg-data-unset",
    changed: { XDG_DATA_HOME: undefined },
    opened: "B/home/.local/share/opencode/opencode.db",
    branch: "home",
  },
  {
    name: "xdg-data-empty",
    changed: { XDG_DATA_HOME: "" },
    opened: "B/home/.local/share/opencode/opencode.db",
    branch: "home",
  },
  { name: "home-with-explicit-xdg", changed: { HOME: `${root}/B/home2` }, opened: baselineFile },
  {
    name: "home-fallback2",
    changed: { XDG_DATA_HOME: undefined, HOME: `${root}/B/home2` },
    opened: "B/home2/.local/share/opencode/opencode.db",
    branch: "home",
  },
  {
    name: "test-home-fallback",
    changed: { XDG_DATA_HOME: undefined, OPENCODE_TEST_HOME: `${root}/B/home2` },
    opened: "B/home/.local/share/opencode/opencode.db",
    branch: "home",
  },
  { name: "xdg-config", changed: { XDG_CONFIG_HOME: `${root}/B/config2` }, opened: baselineFile },
  { name: "xdg-state", changed: { XDG_STATE_HOME: `${root}/B/selected` }, opened: baselineFile },
  { name: "xdg-cache", changed: { XDG_CACHE_HOME: `${root}/B/selected` }, opened: baselineFile },
  { name: "cwd-other-project", cwd: peerProject, opened: baselineFile },
  {
    name: "xdg-relative-p",
    changed: { XDG_DATA_HOME: "relative-data" },
    opened: "P/relative-data/opencode/opencode.db",
  },
  {
    name: "xdg-relative-q",
    changed: { XDG_DATA_HOME: "relative-data" },
    cwd: peerProject,
    opened: "Q/relative-data/opencode/opencode.db",
  },
  {
    name: "cwd-relative-db",
    changed: { OPENCODE_DB: "relative.sqlite" },
    cwd: peerProject,
    opened: relativeFile,
  },
  { name: "project-config-model", opened: baselineFile },
  {
    name: "config-explicit-file",
    changed: { OPENCODE_CONFIG: `${root}/B/selected/opencode.json` },
    opened: baselineFile,
  },
  {
    name: "config-explicit-dir",
    changed: { OPENCODE_CONFIG_DIR: `${root}/B/selected` },
    opened: baselineFile,
  },
  {
    name: "config-inline",
    changed: { OPENCODE_CONFIG_CONTENT: '{"model":"fixture/inline"}' },
    opened: baselineFile,
  },
  { name: "config-db", opened: baselineFile },
  { name: "config-database", opened: baselineFile },
  { name: "config-sqlite_home", opened: baselineFile },
  { name: "config-storage", opened: baselineFile },
  { name: "project-dotenv", opened: baselineFile },
];

const rejectedArguments = [
  ["argv--db", "--db"],
  ["argv--database", "--database"],
  ["argv--db-path", "--db-path"],
  ["argv--data-dir", "--data-dir"],
  ["argv--cwd", "--cwd"],
  ["list-argv-db", "--db"],
  ["import-argv-db", "--db"],
  ["export-argv-db", "--db"],
] as const;

describe("fixed OpenCode 1.18.32 database selection", () => {
  it.each(opened)("matches the O1b file observation in $name", (row) => {
    const selected = selectOpenCodeDatabase({ ...baseline, ...row.changed }, row.cwd ?? project);
    expect(selected).toMatchObject({ path: `${root}/${row.opened}`, branch: row.branch ?? "xdg" });
  });

  it("keeps O1b first-create parent facts separate from successful file selection", () => {
    expect(opened).toHaveLength(33);
    expect(opened.filter((row) => row.parentPresent).map((row) => row.name)).toEqual([
      "env-db-absolute",
      "absolute-with-data2",
      "env-db-parent",
    ]);
  });

  it("rejects the O1b env-db-memory sentinel only at its exact spelling", () => {
    expect(() => selectOpenCodeDatabase({ ...baseline, OPENCODE_DB: ":memory:" }, project)).toThrow(
      "physical-target-unverified",
    );
    expect(selectOpenCodeDatabase({ ...baseline, OPENCODE_DB: "./:memory:" }, project).path).toBe(
      `${root}/B/data/opencode/:memory:`,
    );
  });

  it.each(rejectedArguments)(
    "rejects the O1b %s path argument before resolving a target",
    (_, flag) => {
      expect(() => selectOpenCodeDatabase(baseline, project, [flag])).toThrow(
        "physical-target-unverified",
      );
    },
  );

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
