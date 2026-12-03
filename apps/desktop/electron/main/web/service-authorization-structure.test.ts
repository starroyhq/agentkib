import { readFileSync } from "node:fs";
import { parseAst } from "vite";
import { expect, it } from "vitest";

// This gate covers the device grants, service configuration and their epochs.
// Pending browser pairing state and a paused relay are transient transport state.
// The service still checks them when accepting requests.
const authorizationFields = new Set([
  "credentials",
  "config",
  "localDevice",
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
const expressionWrappers = new Set([
  "ChainExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

type Origin = "service" | "authorization" | undefined;
type Aliases = Map<string, Origin>;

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
  declarations?: AstNode[];
  elements?: (AstNode | null)[];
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
  typeAnnotation?: AstNode;
  typeName?: AstNode;
};

function staticName(node?: AstNode, computed = false): string | undefined {
  if (node?.type === "Identifier" && !computed) return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
}

function memberName(node?: AstNode) {
  return node?.type === "MemberExpression" ? staticName(node.property, node.computed) : undefined;
}

function unwrap(node?: AstNode): AstNode | undefined {
  while (node && expressionWrappers.has(node.type)) node = node.expression;
  return node;
}

function memberOrigin(origin: Origin, name?: string): Origin {
  if (origin === "authorization" || (origin === "service" && authorizationFields.has(name ?? "")))
    return "authorization";
}

function expressionOrigin(expression: AstNode | undefined, aliases: Aliases): Origin {
  const node = unwrap(expression);
  if (node?.type === "Identifier") return aliases.get(node.name!);
  if (node?.type === "ThisExpression") return "service";
  if (node?.type === "MemberExpression")
    return memberOrigin(expressionOrigin(node.object, aliases), memberName(node));
  if (node?.type === "CallExpression") {
    const callee = unwrap(node.callee);
    const method = memberName(callee) ?? "";
    const receiver = expressionOrigin(callee?.object, aliases);
    if (
      (receiver === "service" && authorizationReaders.has(method)) ||
      (receiver === "authorization" && elementReaders.has(method)) ||
      (authorizationReaders.has(callee?.name ?? "") &&
        expressionOrigin(node.arguments?.[0], aliases) === "service")
    )
      return "authorization";
  }
}

function bindAlias(node: AstNode | undefined, aliases: Aliases, origin: Origin) {
  if (node?.type === "Identifier") aliases.set(node.name!, origin);
  if (node?.type === "AssignmentPattern") bindAlias(node.left, aliases, origin);
  if (node?.type === "ObjectPattern")
    for (const property of node.properties ?? [])
      if (property.type === "Property")
        bindAlias(
          property.value as AstNode,
          aliases,
          memberOrigin(origin, staticName(property.key, property.computed)),
        );
  if (node?.type === "ArrayPattern")
    for (const element of node.elements ?? [])
      bindAlias(element ?? undefined, aliases, origin === "authorization" ? origin : undefined);
}

function writesAuthorization(target: AstNode | undefined, aliases: Aliases): boolean {
  const node = unwrap(target);
  if (node?.type === "MemberExpression") return expressionOrigin(node, aliases) === "authorization";
  if (node?.type === "ObjectPattern")
    return (node.properties ?? []).some((property) =>
      writesAuthorization(
        property.type === "Property" ? (property.value as AstNode) : property.argument,
        aliases,
      ),
    );
  if (node?.type === "ArrayPattern")
    return (node.elements ?? []).some((element) =>
      writesAuthorization(element ?? undefined, aliases),
    );
  if (node?.type === "AssignmentPattern") return writesAuthorization(node.left, aliases);
  if (node?.type === "RestElement") return writesAuthorization(node.argument, aliases);
  return false;
}

function authorizationWrites(source: string) {
  const writes: { method: string; expression: string }[] = [];
  function visit(value: unknown, aliases: Aliases, method: string, firstArgument?: Origin) {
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
      if (node.type === "FunctionDeclaration") method = node.id?.name ?? method;
      node.params?.forEach((param, index) =>
        bindAlias(
          param,
          aliases,
          index === 0
            ? param.typeAnnotation?.typeAnnotation?.typeName?.name === "WebAccessService"
              ? "service"
              : firstArgument
            : undefined,
        ),
      );
    }
    if (node.type === "ForOfStatement" && node.left?.type === "VariableDeclaration") {
      visit(node.right, aliases, method);
      const loop = new Map(aliases);
      for (const declaration of node.left.declarations ?? [])
        bindAlias(declaration.id, loop, expressionOrigin(node.right, aliases));
      visit(node.body, loop, method);
      return;
    }
    const target = node.type === "AssignmentExpression" ? node.left : node.argument;
    const callee = unwrap(node.callee);
    const receiver = unwrap(callee?.object);
    const receiverOrigin = expressionOrigin(receiver, aliases);
    const call = node.type === "CallExpression" && memberName(callee);
    if (
      ((node.type === "AssignmentExpression" ||
        node.type === "UpdateExpression" ||
        (node.type === "UnaryExpression" && node.operator === "delete")) &&
        writesAuthorization(target, aliases)) ||
      (call &&
        ((mutators.has(call) && receiverOrigin === "authorization") ||
          (receiver?.type === "Identifier" &&
            receiver.name === "Object" &&
            ["assign", "defineProperty", "defineProperties"].includes(call) &&
            expressionOrigin(node.arguments?.[0], aliases) === "authorization")))
    )
      writes.push({ method, expression: source.slice(node.start, node.end) });
    if (call && elementCallbacks.has(call) && receiverOrigin === "authorization") {
      visit(node.callee, aliases, method);
      node.arguments?.forEach((argument, index) =>
        visit(argument, aliases, method, index === 0 ? receiverOrigin : undefined),
      );
      return;
    }
    for (const child of Object.values(node)) visit(child, aliases, method);
    if (node.type === "VariableDeclarator")
      bindAlias(node.id, aliases, expressionOrigin(node.init, aliases));
    if (node.type === "AssignmentExpression" && node.operator === "=")
      bindAlias(node.left, aliases, expressionOrigin(node.right, aliases));
  }
  const { body } = parseAst(source, { lang: "ts" }, "service.ts");
  const service = body
    .map((statement) =>
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement,
    )
    .find((node) => node?.type === "ClassDeclaration" && node.id?.name === "WebAccessService");
  if (service) visit(service, new Map(), "<outside method>");
  for (const statement of body) {
    const node = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (node?.type === "FunctionDeclaration") visit(node, new Map(), "<outside method>");
  }
  return writes;
}

it("writes host authorization state only in changeAuthorization", () => {
  const sources = [
    "service.ts",
    "accounts-admin.ts",
    "local-desktop.ts",
    "server-lifecycle.ts",
    "session-actions.ts",
    "session-history.ts",
    "session-projection.ts",
    "routes/device.ts",
    "routes/controls.ts",
    "routes/session-reads.ts",
    "routes/streams.ts",
  ];
  const writes = sources.flatMap((file) =>
    authorizationWrites(readFileSync(new URL(file, import.meta.url), "utf8")),
  );
  expect(writes.length).toBeGreaterThan(0);
  expect(writes.filter(({ method }) => method !== "changeAuthorization")).toEqual([]);
});

it("recognizes destructuring and aliases of the service and TypeScript expression wrappers", () => {
  const source = `
    class WebAccessService {
      credentials = [];
      config = {};
      changeAuthorization() { this.credentials = []; }
      other() {
        this.credentials = [];
        const { config: { relay } } = this;
        relay.enabled = false;
        const host = this;
        const editor = (host as WebAccessService)!;
        editor["credentials"] = [];
        const { config: options = {} } = host;
        options.experimentalEnabled = false;
        const credential = host.credentials.find(Boolean)!;
        credential.device.send = false;
        (host.config as WebConfig).relay.enabled = true;
        (host.config satisfies WebConfig).experimentalEnabled = false;
        [host.credentials] = replacement;
        const { browser } = this;
        browser.pending = undefined;
        {
          const host = { credentials: [] };
          host.credentials = [];
        }
        const copy = { ...editor.config };
        copy.experimentalEnabled = false;
      }
    }
  `;
  expect(authorizationWrites(source).filter(({ method }) => method === "other")).toEqual(
    [
      "this.credentials = []",
      "relay.enabled = false",
      'editor["credentials"] = []',
      "options.experimentalEnabled = false",
      "credential.device.send = false",
      "(host.config as WebConfig).relay.enabled = true",
      "(host.config satisfies WebConfig).experimentalEnabled = false",
      "[host.credentials] = replacement",
    ].map((expression) => ({ method: "other", expression })),
  );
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
