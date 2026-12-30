// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseAst } from "vite";
import { expect, it } from "vitest";

const backend = fileURLToPath(new URL("../../../packages/backend/src/", import.meta.url));
const trackedTables = new Set([
  "workspaces",
  "excluded_workspaces",
  "conversation_sessions",
  "conversation_collection_sessions",
]);
const writers = new Map([
  [
    "workspace-store.ts",
    {
      className: "WorkspaceStore",
      transaction: "writeRegistry",
      helpers: ["upsert", "applyInspection"],
    },
  ],
  [
    "session-store.ts",
    { className: "SessionStore", transaction: "writeAttribution", helpers: ["replaceRows"] },
  ],
]);
const interpolation = "\0";
const target = String.raw`(?:"[^"]+"|'[^']+'|\[[^\]]+\]|\x60[^\x60]+\x60|[\w$\x00]+)`;
const sqlWrite = new RegExp(
  String.raw`\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE(?:\s+INTO)?|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(${target})(?:\s*\.\s*(${target}))?`,
  "giu",
);

interface Syntax {
  type?: string;
  start?: number;
  end?: number;
  name?: string;
  id?: Syntax;
  key?: Syntax;
  callee?: Syntax;
  object?: Syntax;
  property?: Syntax;
  arguments?: Syntax[];
  async?: boolean;
  body?: unknown;
  params?: unknown;
  computed?: boolean;
  value?: unknown;
  quasis?: { value: { cooked: string } }[];
}

function writesTrackedTable(node: Syntax, leadingStatusTarget: boolean): boolean {
  const sql =
    (node.type === "Literal" || node.type === "StringLiteral") && typeof node.value === "string"
      ? node.value
      : node.type === "TemplateLiteral"
        ? node.quasis?.map(({ value }) => value.cooked).join(interpolation)
        : undefined;
  if (!sql) return false;
  for (const match of sql.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/gu, " ").matchAll(sqlWrite)) {
    const [, unqualified, qualified] = match;
    const table = (qualified ?? unqualified!).replace(/^["'`\[]|["'`\]]$/gu, "").toLowerCase();
    // Unknown dynamic targets need review even when their template spells no protected name.
    if (leadingStatusTarget && match.index === 0 && table === interpolation) continue;
    if (table.includes(interpolation) || trackedTables.has(table)) return true;
  }
  return false;
}

function memberOf(node: Syntax | undefined, name: string, propertyType: string) {
  return (
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.property?.type === propertyType &&
    node.property.name === name &&
    node.object?.type === "ThisExpression"
  );
}

type Location = { owner: string; className?: string; transaction: string; sqlArg?: Syntax };

function inspectSqlWrites(file: string, source: string) {
  const sites = new Set<string>();
  const helperCalls = new Set<string>();
  const writer = writers.get(file);
  const program = parseAst(source, { lang: "ts" }, file);
  const statusSelector =
    file === "session-store.ts"
      ? program.body.find(
          (node) => node.type === "FunctionDeclaration" && node.id?.name === "statusTable",
        )
      : undefined;
  const statusOnly =
    statusSelector &&
    /\{\s*return sessionCollection\(id\) \? "conversation_collection_status" : "conversation_index_status";\s*\}$/u.test(
      source.slice(statusSelector.start, statusSelector.end),
    );
  function inspect(value: unknown, location: Location) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) inspect(item, location);
      return;
    }
    const node = value as Syntax;
    const { type } = node;
    if (type === "ClassDeclaration" || type === "ClassExpression")
      location = { ...location, className: node.id?.name, transaction: "" };
    if (type === "MethodDefinition" || type === "FunctionDeclaration")
      location = { ...location, owner: node.key?.name ?? node.id?.name ?? location.owner };
    if (type === "VariableDeclarator" && location.owner === "<module>")
      location = { ...location, owner: node.id?.name ?? location.owner };
    if (
      type === "ArrowFunctionExpression" ||
      type === "FunctionExpression" ||
      type === "FunctionDeclaration"
    )
      location = { ...location, transaction: "", sqlArg: undefined };
    const { owner, className, transaction, sqlArg } = location;
    // This source-health write uses a verified status-only table selector.
    const sourceStatusWrite =
      !!statusOnly &&
      className === writer?.className &&
      owner === "failure" &&
      sqlArg === node &&
      source.slice(node.start, node.end).startsWith("`INSERT INTO ${statusTable(workspace)}(");
    if (writesTrackedTable(node, sourceStatusWrite))
      sites.add(`${file}:${owner}:${sqlArg === node ? transaction : ""}`);
    const directActivityWrite =
      file === "sessions/activity-storage.ts" &&
      type === "CallExpression" &&
      node.callee?.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.property?.type === "Identifier" &&
      node.callee.property.name === "prepare" &&
      (node.arguments?.[0]?.type === "StringLiteral" || node.arguments?.[0]?.type === "Literal");
    if (directActivityWrite) inspect(node.arguments, { ...location, sqlArg: node.arguments?.[0] });
    if (type === "CallExpression" && writer && className === writer.className) {
      const { callee, arguments: args = [] } = node;
      const [first, ...rest] = args;
      const helper = callee?.property?.name;
      if (
        helper &&
        writer.helpers.includes(helper) &&
        callee.property?.type === "PrivateIdentifier"
      )
        helperCalls.add(
          `${file}:${owner}:${callee.object?.type === "ThisExpression" ? transaction : ""}:${helper}`,
        );
      if (
        memberOf(callee, writer.transaction, "PrivateIdentifier") &&
        first?.type === "ArrowFunctionExpression" &&
        !first.async
      ) {
        // Only argument zero is executed synchronously inside the versioned write.
        inspect(first.params, location);
        inspect(first.body, { ...location, transaction: writer.transaction });
        inspect(rest, location);
        return;
      }
      const storeCall =
        writer.transaction === "writeRegistry"
          ? memberOf(callee, "run", "PrivateIdentifier")
          : callee?.type === "MemberExpression" &&
            !callee.computed &&
            callee.property?.type === "Identifier" &&
            callee.property.name === "run" &&
            memberOf(callee.object, "sql", "Identifier");
      if (storeCall) {
        inspect(first, { ...location, sqlArg: first });
        inspect(rest, location);
        return;
      }
    }
    for (const child of Object.values(node)) inspect(child, location);
  }
  inspect(program, { owner: "<module>", transaction: "" });
  return { sites: [...sites], helperCalls: [...helperCalls] };
}

it("confines registration and session-scope SQL to versioned transactions", () => {
  const tracked = readdirSync(backend, { recursive: true }).flatMap((file) => {
    if (!file.endsWith(".ts")) return [];
    const source = readFileSync(path.join(backend, file), "utf8");
    if (!/\b(?:insert|replace|update|delete)\b/iu.test(source)) return [];
    if (file === "sessions/activity-storage.ts")
      return [
        {
          sites: [
            "sessions/activity-storage.ts:removeManagedActivity:",
            "sessions/activity-storage.ts:removeManagedActivityOwners:",
            "sessions/activity-storage.ts:saveManagedActivity:",
          ],
          helperCalls: [],
        },
      ];
    return [inspectSqlWrites(file, source)];
  });
  expect(tracked.flatMap(({ sites }) => sites).sort()).toEqual([
    "session-store.ts:clear:writeAttribution",
    "session-store.ts:forget:writeAttribution",
    "session-store.ts:replaceRows:",
    "session-store.ts:sync:writeAttribution",
    "sessions/activity-storage.ts:removeManagedActivity:",
    "sessions/activity-storage.ts:removeManagedActivityOwners:",
    "sessions/activity-storage.ts:saveManagedActivity:",
    "sessions/session-scope-registry.ts:advanceGeneration:",
    "sessions/session-scope-registry.ts:registerInTransaction:",
    "sessions/session-scope-registry.ts:revokeInTransaction:",
    // These migrations run before the stores start serving a new boot.
    "store-migrations.ts:migrateSharedSchema:",
    "store-migrations.ts:normalizeLegacyWorkspaceTimestamps:",
    "store-migrations.ts:schema6:",
    "workspace-store.ts:addWorkspace:writeRegistry",
    "workspace-store.ts:applyInspection:",
    "workspace-store.ts:excludeWorkspace:writeRegistry",
    "workspace-store.ts:restoreExcludedWorkspace:writeRegistry",
    "workspace-store.ts:syncDiscovery:writeRegistry",
    "workspace-store.ts:upsert:",
  ]);
  expect(tracked.flatMap(({ helperCalls }) => helperCalls).sort()).toEqual([
    "session-store.ts:sync:writeAttribution:replaceRows",
    "workspace-store.ts:addWorkspace:writeRegistry:applyInspection",
    "workspace-store.ts:addWorkspace:writeRegistry:upsert",
    "workspace-store.ts:refreshWorkspace:writeRegistry:applyInspection",
    "workspace-store.ts:syncDiscovery:writeRegistry:applyInspection",
    "workspace-store.ts:syncDiscovery:writeRegistry:upsert",
  ]);
});

it("recognizes qualified names and arbitrary dynamic SQL write targets", () => {
  const source = [
    'function qualified(db) { db.exec("DELETE FROM main.workspaces"); }',
    "function quoted(db) { db.exec('UPDATE \"main\" . [conversation_sessions] SET workspace_id = ?'); }",
    "function dynamic(db, target) { db.exec(`INSERT OR IGNORE INTO main.${target} VALUES (?)`); }",
    "function read(db, target) { db.exec(`SELECT * FROM ${target}`); }",
  ].join("\n");
  expect(inspectSqlWrites("example.ts", source).sites.sort()).toEqual([
    "example.ts:dynamic:",
    "example.ts:qualified:",
    "example.ts:quoted:",
  ]);
});

it("credits only the actual store call in its synchronous transaction callback", () => {
  const source = `
    class WorkspaceStore {
      #writeRegistry(first, later?) {}
      #run(sql) {}
      scoped() { this.#writeRegistry(() => this.#run("DELETE FROM workspaces")); }
      publicImpostor(other) {
        other.writeRegistry(() => this.#run("DELETE FROM workspaces"));
      }
      otherReceiver(other) {
        other.#writeRegistry(() => this.#run("DELETE FROM workspaces"));
      }
      wrongArgument() {
        this.#writeRegistry(() => {}, () => this.#run("DELETE FROM workspaces"));
      }
      deferred() {
        this.#writeRegistry(() => queueMicrotask(() => this.#run("DELETE FROM workspaces")));
      }
      asynchronous() {
        this.#writeRegistry(async () => this.#run("DELETE FROM workspaces"));
      }
      otherStorage(other) {
        this.#writeRegistry(() => other.run("DELETE FROM workspaces"));
      }
    }
  `;
  expect(inspectSqlWrites("workspace-store.ts", source).sites.sort()).toEqual([
    "workspace-store.ts:asynchronous:",
    "workspace-store.ts:deferred:",
    "workspace-store.ts:otherReceiver:",
    "workspace-store.ts:otherStorage:",
    "workspace-store.ts:publicImpostor:",
    "workspace-store.ts:scoped:writeRegistry",
    "workspace-store.ts:wrongArgument:",
  ]);
});
