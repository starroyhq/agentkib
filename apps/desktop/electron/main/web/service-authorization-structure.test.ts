import { readFileSync } from "node:fs";
import { parseAst } from "vite";
import { expect, it } from "vitest";

const authorizationFields = new Set([
  "credentials",
  "config",
  "remotePairingInitialized",
  "bootId",
  "deviceGrantEpochs",
  "expiringDeviceIds",
  "revocationPending",
  "serviceGrantEpoch",
]);
const mutators = new Set([
  "add",
  "clear",
  "copyWithin",
  "delete",
  "fill",
  "pop",
  "push",
  "reverse",
  "set",
  "shift",
  "sort",
  "splice",
  "unshift",
]);
const elementReaders = new Set(["at", "find", "findLast"]);
const elementCallbacks = new Set(["every", "filter", "find", "findLast", "forEach", "map", "some"]);
const authorizationReaders = new Set(["fullAccess", "grant", "notificationTarget"]);

type AstNode = {
  type: string;
  start: number;
  end: number;
  name?: string;
  value?: unknown;
  argument?: AstNode;
  arguments?: AstNode[];
  body?: unknown;
  callee?: AstNode;
  computed?: boolean;
  expression?: AstNode;
  id?: AstNode;
  init?: AstNode;
  key?: AstNode;
  left?: AstNode;
  object?: AstNode;
  operator?: string;
  params?: AstNode[];
  properties?: AstNode[];
  property?: AstNode;
  right?: AstNode;
};

function staticName(node?: AstNode, computed = false): string | undefined {
  if (node?.type === "Identifier" && !computed) return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
}

function memberName(node?: AstNode) {
  return node?.type === "MemberExpression" ? staticName(node.property, node.computed) : undefined;
}

function referencesAuthorization(
  node: AstNode | undefined,
  aliases: Map<string, boolean>,
): boolean {
  if (node?.type === "Identifier") return aliases.get(node.name!) === true;
  if (node?.type === "ChainExpression") return referencesAuthorization(node.expression, aliases);
  if (node?.type === "MemberExpression")
    return (
      (node.object?.type === "ThisExpression" && authorizationFields.has(memberName(node) ?? "")) ||
      referencesAuthorization(node.object, aliases)
    );
  if (node?.type === "CallExpression") {
    const method = memberName(node.callee) ?? "";
    return (
      (node.callee?.object?.type === "ThisExpression" && authorizationReaders.has(method)) ||
      (elementReaders.has(method) && referencesAuthorization(node.callee?.object, aliases))
    );
  }
  return false;
}

function bindAlias(node: AstNode | undefined, aliases: Map<string, boolean>, shared: boolean) {
  if (node?.type === "Identifier") aliases.set(node.name!, shared);
  if (node?.type === "ObjectPattern")
    for (const property of node.properties ?? [])
      if (property.type === "Property") bindAlias(property.value as AstNode, aliases, shared);
}

function authorizationWrites(source: string) {
  const writes: { method: string; expression: string }[] = [];
  function visit(
    value: unknown,
    aliases: Map<string, boolean>,
    method: string,
    sharesArgument = false,
  ) {
    if (Array.isArray(value)) {
      for (const child of value) visit(child, aliases, method);
      return;
    }
    if (!value || typeof value !== "object" || !("type" in value)) return;
    const node = value as AstNode;
    if (node.type === "MethodDefinition") method = staticName(node.key, node.computed) ?? method;
    if (node.type === "BlockStatement") aliases = new Map(aliases);
    if (node.type.endsWith("FunctionExpression") || node.type === "FunctionDeclaration") {
      aliases = new Map(aliases);
      node.params?.forEach((param, index) =>
        bindAlias(param, aliases, sharesArgument && index === 0),
      );
    }
    if (node.type === "ForOfStatement" && node.left?.type === "VariableDeclaration") {
      visit(node.right, aliases, method);
      const loop = new Map(aliases);
      for (const declaration of (node.left as AstNode & { declarations: AstNode[] }).declarations)
        bindAlias(declaration.id, loop, referencesAuthorization(node.right, aliases));
      visit(node.body, loop, method);
      return;
    }
    const target = node.type === "AssignmentExpression" ? node.left : node.argument;
    const usesMember =
      target?.type === "MemberExpression" && referencesAuthorization(target, aliases);
    const receiver = node.callee?.object;
    const call = node.type === "CallExpression" && memberName(node.callee);
    if (
      (usesMember &&
        (node.type === "AssignmentExpression" ||
          node.type === "UpdateExpression" ||
          (node.type === "UnaryExpression" && node.operator === "delete"))) ||
      (call &&
        ((mutators.has(call) && referencesAuthorization(receiver, aliases)) ||
          (receiver?.type === "Identifier" &&
            receiver.name === "Object" &&
            ["assign", "defineProperty", "defineProperties"].includes(call) &&
            referencesAuthorization(node.arguments?.[0], aliases))))
    )
      writes.push({ method, expression: source.slice(node.start, node.end) });
    if (call && elementCallbacks.has(call) && referencesAuthorization(receiver, aliases)) {
      visit(node.callee, aliases, method);
      node.arguments?.forEach((argument, index) => visit(argument, aliases, method, index === 0));
      return;
    }
    for (const child of Object.values(node)) visit(child, aliases, method);
    if (node.type === "VariableDeclarator")
      bindAlias(node.id, aliases, referencesAuthorization(node.init, aliases));
    if (node.type === "AssignmentExpression" && node.operator === "=")
      bindAlias(node.left, aliases, referencesAuthorization(node.right, aliases));
  }
  const { body } = parseAst(source, { lang: "ts" }, "service.ts");
  const service = body
    .map((statement) =>
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement,
    )
    .find((node) => node?.type === "ClassDeclaration" && node.id?.name === "WebAccessService");
  if (!service) throw new Error("Missing WebAccessService");
  visit(service, new Map(), "<outside method>");
  return writes;
}

it("writes host authorization state only in changeAuthorization", () => {
  const source = readFileSync(new URL("service.ts", import.meta.url), "utf8");
  const writes = authorizationWrites(source);
  expect(writes.length).toBeGreaterThan(0);
  expect(writes.filter(({ method }) => method !== "changeAuthorization")).toEqual([]);
});

it("recognizes writes through nested access, aliases, and credential iteration", () => {
  const source = `
    class WebAccessService {
      credentials = [];
      config = {};
      changeAuthorization() { this.credentials = []; }
      other() {
        this.config.relay.enabled = false;
        const { device } = this.credentials.find(Boolean);
        device.send = false;
        for (const credential of this.credentials) credential.expiresAt++;
        this.credentials.forEach((credential) => { delete credential.account; });
        const pending = this.expiringDeviceIds;
        pending.clear();
        this.grant("device").approve = false;
        const unrelated = { device: { send: true } };
        unrelated.device.send = false;
      }
    }
  `;
  expect(authorizationWrites(source).filter(({ method }) => method === "other")).toEqual(
    [
      "this.config.relay.enabled = false",
      "device.send = false",
      "credential.expiresAt++",
      "delete credential.account",
      "pending.clear()",
      'this.grant("device").approve = false',
    ].map((expression) => ({ method: "other", expression })),
  );
});
