// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseAst } from "vite";
import { expect, it } from "vitest";

const backend = fileURLToPath(new URL("../../../packages/backend/src/", import.meta.url));
// SessionStore chooses between ordinary and collection tables. Its batch SQL
// uses ${table} and a conditional target for the old collection membership.
const trackedWrite =
  /\b(?:INSERT(?: OR \w+)? INTO|REPLACE(?: INTO)?|UPDATE(?: OR \w+)?|DELETE FROM)\s+["'`\[]?(?:workspaces\b|excluded_workspaces\b|conversation_(?:collection_)?sessions\b)/iu;
const dynamicWrite =
  /\b(?:INSERT(?: OR \w+)? INTO|UPDATE|DELETE FROM)\s+\$\{(?:table\}|collection \?)/u;
const trackedHelpers = new Set(["upsert", "applyInspection", "replaceRows"]);

interface Syntax {
  type?: string;
  start?: number;
  end?: number;
  key?: { name?: string };
  id?: { name?: string };
  callee?: { property?: { name?: string } };
}

it("confines registration and session-scope SQL to versioned transactions", () => {
  const sites = new Set<string>();
  const helperCalls = new Set<string>();
  for (const file of readdirSync(backend, { recursive: true })) {
    if (!file.endsWith(".ts")) continue;
    const source = readFileSync(path.join(backend, file), "utf8");
    const sessionStore = file === "session-store.ts";
    if (!trackedWrite.test(source) && !(sessionStore && dynamicWrite.test(source))) continue;
    function inspect(value: unknown, owner = "<module>", transaction = "") {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const item of value) inspect(item, owner, transaction);
        return;
      }
      const node = value as Syntax;
      if (node.type === "MethodDefinition") owner = node.key?.name?.replace(/^#/, "") ?? owner;
      if (
        node.type === "FunctionDeclaration" ||
        (node.type === "VariableDeclarator" && owner === "<module>")
      )
        owner = node.id?.name ?? owner;
      if (node.type === "CallExpression") {
        const name = node.callee?.property?.name?.replace(/^#/, "");
        if (name === "writeRegistry" || name === "writeAttribution") transaction = name;
        if (name && trackedHelpers.has(name))
          helperCalls.add(`${file}:${owner}:${transaction}:${name}`);
      }
      if (node.type === "Literal" || node.type === "TemplateLiteral") {
        const sql = source.slice(node.start, node.end);
        if (trackedWrite.test(sql) || (sessionStore && dynamicWrite.test(sql)))
          sites.add(`${file}:${owner}:${transaction}`);
      }
      for (const child of Object.values(node)) inspect(child, owner, transaction);
    }
    inspect(parseAst(source, { lang: "ts" }, file));
  }
  expect([...sites].sort()).toEqual([
    "session-store.ts:clear:writeAttribution",
    "session-store.ts:forget:writeAttribution",
    "session-store.ts:replaceRows:",
    "session-store.ts:sync:writeAttribution",
    // These migrations run before the stores start serving a new boot.
    "store-migrations.ts:normalizeLegacyWorkspaceTimestamps:",
    "store-migrations.ts:schema6:",
    "workspace-store.ts:addWorkspace:writeRegistry",
    "workspace-store.ts:applyInspection:",
    "workspace-store.ts:excludeWorkspace:writeRegistry",
    "workspace-store.ts:restoreExcludedWorkspace:writeRegistry",
    "workspace-store.ts:syncDiscovery:writeRegistry",
    "workspace-store.ts:upsert:",
  ]);
  expect([...helperCalls].sort()).toEqual([
    "session-store.ts:sync:writeAttribution:replaceRows",
    "workspace-store.ts:addWorkspace:writeRegistry:applyInspection",
    "workspace-store.ts:addWorkspace:writeRegistry:upsert",
    "workspace-store.ts:refreshWorkspace:writeRegistry:applyInspection",
    "workspace-store.ts:syncDiscovery:writeRegistry:applyInspection",
    "workspace-store.ts:syncDiscovery:writeRegistry:upsert",
  ]);
});
