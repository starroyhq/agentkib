import type { OpenCodeEnvironment } from "../../../../packages/backend/src/agents/opencode/selection";

export const o1bRoot = "/fixture";
const root = o1bRoot;
const peerProject = `${root}/Q`;
export const o1bEnvironment = {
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
  kind: "file";
  name: string;
  changed?: OpenCodeEnvironment;
  cwd?: string;
  opened: string;
  branch?: "absolute" | "home";
  parentPresent?: true;
  fileEdits?: readonly [file: string, content: string][];
};

// Paths are SQLite main observations transcribed from the original O1b resolution matrix.
// Fresh hosts reproduce the source roots recorded by o1b.py before any DB command.
const opened: readonly Omit<Opened, "kind">[] = [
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
  {
    name: "project-config-model",
    opened: baselineFile,
    fileEdits: [
      ["P/opencode.json", '{"model":"fixture/project","autoupdate":false,"instructions":["P.md"]}'],
    ],
  },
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
  {
    name: "config-db",
    opened: baselineFile,
    fileEdits: [
      [
        "P/opencode.json",
        JSON.stringify({
          autoupdate: false,
          instructions: ["P.md"],
          db: `${root}/B/selected/config-candidate.db`,
        }),
      ],
    ],
  },
  {
    name: "config-database",
    opened: baselineFile,
    fileEdits: [
      [
        "P/opencode.json",
        JSON.stringify({
          autoupdate: false,
          instructions: ["P.md"],
          database: `${root}/B/selected/config-candidate.db`,
        }),
      ],
    ],
  },
  {
    name: "config-sqlite_home",
    opened: baselineFile,
    fileEdits: [
      [
        "P/opencode.json",
        JSON.stringify({
          autoupdate: false,
          instructions: ["P.md"],
          sqlite_home: `${root}/B/selected/config-candidate.db`,
        }),
      ],
    ],
  },
  {
    name: "config-storage",
    opened: baselineFile,
    fileEdits: [
      [
        "P/opencode.json",
        JSON.stringify({
          autoupdate: false,
          instructions: ["P.md"],
          storage: `${root}/B/selected/config-candidate.db`,
        }),
      ],
    ],
  },
  {
    name: "project-dotenv",
    opened: baselineFile,
    fileEdits: [["P/.env", `OPENCODE_DB=${root}/B/selected/dotenv.db\n`]],
  },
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

export const o1bCases = [
  ...opened.map((row): Opened => ({ ...row, kind: "file" })),
  { kind: "memory", name: "env-db-memory", opened: ":memory:" },
  ...rejectedArguments.map(([name, flag]) => ({ kind: "arguments" as const, name, flag })),
] as const;
