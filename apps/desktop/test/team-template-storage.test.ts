// @vitest-environment node
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { expect, it } from "vitest";
import {
  openManagedLedger,
  readManagedRecord,
  saveManagedRecord,
} from "../../../packages/backend/src/managed-ledger";
import { SOFTWARE_DEVELOPMENT_TEMPLATE } from "../../../packages/backend/src/orchestration/team-template/builtins";
import {
  ensureTeamTables,
  putTeamBinding,
  putTeamTemplate,
  readTeamCatalog,
  readTeamWorkspace,
  teamTemplate,
  teamWorkspace,
} from "../../../packages/backend/src/orchestration/team-template/store";

const templateTable = `CREATE TABLE orchestration_team_templates (
  workspace_id TEXT NOT NULL, template_id TEXT NOT NULL, definition TEXT NOT NULL,
  PRIMARY KEY(workspace_id, template_id)
)`;
const bindingTable = `CREATE TABLE orchestration_team_bindings (
  workspace_id TEXT PRIMARY KEY, template_id TEXT, revision INTEGER NOT NULL
)`;
const free = { templateId: null, revision: 0, template: null };

function fixtureTemplate(label = "Example") {
  const { builtin, ...definition } = SOFTWARE_DEVELOPMENT_TEMPLATE;
  return { ...structuredClone(definition), templateId: "fixture", label };
}

function fixtureDatabase() {
  const database = new DatabaseSync(":memory:");
  return { database, [Symbol.dispose]: () => database.close() };
}

function tables(database: DatabaseSync) {
  return database
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
    .all()
    .map(({ name }) => name);
}

it("projects free mode on a fresh or old ledger without creating team tables", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "agentkib-team-template-"));
  try {
    expect(readTeamWorkspace(directory, "workspace")).toEqual(free);
    expect(readTeamCatalog(directory, "workspace")).toEqual([SOFTWARE_DEVELOPMENT_TEMPLATE]);
    expect(existsSync(path.join(directory, "codex-managed", "executions.sqlite"))).toBe(false);

    saveManagedRecord(directory, { id: "older-record", title: "Before" });
    expect(readTeamWorkspace(directory, "workspace")).toEqual(free);
    const ledger = openManagedLedger(directory)!;
    try {
      expect(tables(ledger)).not.toContain("orchestration_team_templates");
      expect(tables(ledger)).not.toContain("orchestration_team_bindings");
    } finally {
      ledger.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("round trips the approved SQLite layout beside the old ledger", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "agentkib-team-template-"));
  try {
    saveManagedRecord(directory, { id: "older-record", title: "Before" });
    const ledger = openManagedLedger(directory)!;
    const template = fixtureTemplate();
    try {
      // Shape emitted by the original host implementation.
      ledger.exec(`BEGIN IMMEDIATE; ${templateTable}; ${bindingTable};`);
      ensureTeamTables(ledger);
      putTeamTemplate(ledger, "workspace", template);
      putTeamBinding(ledger, "workspace", { templateId: template.templateId, revision: 1 });
      ledger.exec("COMMIT");
    } finally {
      ledger.close();
    }
    expect(readManagedRecord(directory, "older-record")).toEqual({
      id: "older-record",
      title: "Before",
    });
    saveManagedRecord(directory, { id: "older-record", title: "After" });
    expect(readManagedRecord(directory, "older-record")?.title).toBe("After");
    expect(readTeamWorkspace(directory, "workspace")).toEqual({
      templateId: template.templateId,
      revision: 1,
      template,
    });
    expect(readTeamCatalog(directory, "workspace")).toEqual([
      SOFTWARE_DEVELOPMENT_TEMPLATE,
      template,
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  [templateTable, ["orchestration_team_templates"]],
  [bindingTable, ["orchestration_team_bindings"]],
  [
    `${templateTable}; ${bindingTable.replace("revision INTEGER NOT NULL", "revision TEXT NOT NULL")}`,
    ["orchestration_team_bindings", "orchestration_team_templates"],
  ],
  [
    `${templateTable}; ${bindingTable.replace("template_id TEXT", "template_idTEXT")}`,
    ["orchestration_team_bindings", "orchestration_team_templates"],
  ],
  [
    `${templateTable}; ${bindingTable}; CREATE INDEX other ON orchestration_team_bindings(template_id)`,
    ["orchestration_team_bindings", "orchestration_team_templates"],
  ],
])("rejects partial or modified layouts without repairing them (%#)", (ddl, expectedTables) => {
  using fixture = fixtureDatabase();
  const { database } = fixture;
  database.exec(`${ddl}; BEGIN IMMEDIATE`);
  expect(() => teamWorkspace(database, "workspace")).toThrow(codes.invalidLeadRequest);
  expect(() => ensureTeamTables(database)).toThrow(codes.invalidLeadRequest);
  expect(tables(database)).toEqual(expectedTables);
  database.exec("ROLLBACK");
});

it.each([
  "{",
  JSON.stringify(fixtureTemplate()).replace('"templateId":"fixture"', '"templateId":"wrong-id"'),
])("rejects an invalid custom definition and preserves its original bytes (%#)", (definition) => {
  using fixture = fixtureDatabase();
  const { database } = fixture;
  database.exec(`${templateTable}; ${bindingTable}; BEGIN IMMEDIATE`);
  database
    .prepare("INSERT INTO orchestration_team_templates VALUES(?,?,?)")
    .run("workspace", "fixture", definition);
  database
    .prepare("INSERT INTO orchestration_team_bindings VALUES(?,?,?)")
    .run("workspace", "fixture", 1);

  expect(() => teamWorkspace(database, "workspace")).toThrow(codes.invalidLeadRequest);
  expect(() => putTeamTemplate(database, "workspace", fixtureTemplate())).toThrow(
    codes.invalidLeadRequest,
  );
  expect(
    database.prepare("SELECT definition FROM orchestration_team_templates").get()?.definition,
  ).toBe(definition);
  expect(teamWorkspace(database, "other-workspace")).toEqual(free);
  database.exec("ROLLBACK");
});

it.each([
  ["missing", 1],
  [null, -1],
  [null, 1.5],
  [null, BigInt(Number.MAX_SAFE_INTEGER) + 1n],
])(
  "rejects a dangling or corrupt binding and preserves its revision (%#)",
  (templateId, revision) => {
    using fixture = fixtureDatabase();
    const { database } = fixture;
    database.exec(`${templateTable}; ${bindingTable}; BEGIN IMMEDIATE`);
    database
      .prepare("INSERT INTO orchestration_team_bindings VALUES(?,?,?)")
      .run("workspace", templateId, revision);
    expect(() => teamWorkspace(database, "workspace")).toThrow(codes.invalidLeadRequest);
    expect(() => putTeamBinding(database, "workspace", { templateId: null, revision: 2 })).toThrow(
      codes.invalidLeadRequest,
    );
    const read = database.prepare("SELECT template_id, revision FROM orchestration_team_bindings");
    read.setReadBigInts(true);
    expect(read.get()).toEqual({
      template_id: templateId,
      revision: Number.isInteger(revision) ? BigInt(revision) : revision,
    });
    database.exec("ROLLBACK");
  },
);

it("scopes templates and their bindings to one workspace", () => {
  using fixture = fixtureDatabase();
  const { database } = fixture;
  const template = fixtureTemplate("Workspace A");
  const other = fixtureTemplate("Workspace B");
  database.exec("BEGIN IMMEDIATE");
  ensureTeamTables(database);
  putTeamTemplate(database, "workspace-a", template);
  putTeamBinding(database, "workspace-a", { templateId: template.templateId, revision: 1 });
  expect(() =>
    putTeamBinding(database, "workspace-b", { templateId: template.templateId, revision: 1 }),
  ).toThrow(codes.invalidLeadRequest);
  expect(teamWorkspace(database, "workspace-b")).toEqual(free);
  putTeamTemplate(database, "workspace-b", other);
  putTeamBinding(database, "workspace-b", { templateId: other.templateId, revision: 1 });
  database.exec("COMMIT");
  expect(teamWorkspace(database, "workspace-a").template).toEqual(template);
  expect(teamWorkspace(database, "workspace-b").template).toEqual(other);
});

it("requires a transaction and rejects reserved workspaces and builtin definition writes", () => {
  using fixture = fixtureDatabase();
  const { database } = fixture;
  const binding = { templateId: null, revision: 1 };
  expect(() => ensureTeamTables(database)).toThrow(codes.invalidLeadRequest);
  expect(tables(database)).toEqual([]);
  database.exec("BEGIN IMMEDIATE");
  ensureTeamTables(database);
  expect(() => teamWorkspace(database, "")).toThrow(codes.invalidLeadRequest);
  expect(() => teamTemplate(database, "", SOFTWARE_DEVELOPMENT_TEMPLATE.templateId)).toThrow(
    codes.invalidLeadRequest,
  );
  expect(() => readTeamWorkspace("unopened-fixture", "")).toThrow(codes.invalidLeadRequest);
  expect(() => readTeamCatalog("unopened-fixture", "")).toThrow(codes.invalidLeadRequest);
  expect(() => putTeamTemplate(database, "", fixtureTemplate())).toThrow(codes.invalidLeadRequest);
  expect(() => putTeamBinding(database, "", binding)).toThrow(codes.invalidLeadRequest);
  expect(() => putTeamTemplate(database, "workspace", SOFTWARE_DEVELOPMENT_TEMPLATE)).toThrow(
    codes.invalidLeadRequest,
  );
  database.exec("ROLLBACK");
  expect(tables(database)).toEqual([]);

  database.exec("BEGIN IMMEDIATE");
  ensureTeamTables(database);
  database.exec("COMMIT");
  expect(() => putTeamTemplate(database, "workspace", fixtureTemplate())).toThrow(
    codes.invalidLeadRequest,
  );
  expect(() => putTeamBinding(database, "workspace", binding)).toThrow(codes.invalidLeadRequest);
});
