import { createRequire } from "node:module";
import { posix } from "node:path";
import { pathToFileURL } from "node:url";

const requireWeb = createRequire(new URL("../apps/web/package.json", import.meta.url));
const { parseSync } = await import(pathToFileURL(requireWeb.resolve("vite")));

const functions = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const scopes = new Set([
  "Program",
  "BlockStatement",
  "CatchClause",
  "ForStatement",
  "ForOfStatement",
  "ForInStatement",
  ...functions,
]);
const wrappers = new Set([
  "ChainExpression",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);
const terminals = new Set(["run", "get", "all", "iterate"]);
const sqlArguments = new Set(["exec", "run", "get", "all", "rows", "one"]);
const protectedTable =
  /^(?:managed_|worker_|orchestration_|claude_|codex_|queue_|dsh_|antigravity_|lead_)/i;
const unknown = "⟪dynamic⟫";
const variantLimit = 32;

function unwrap(node) {
  while (wrappers.has(node?.type)) node = node.expression;
  return node;
}

function keyName(node) {
  return node?.type === "Identifier" || node?.type === "PrivateIdentifier"
    ? node.name
    : node?.value;
}

function memberName(node) {
  return node?.type === "MemberExpression" && (!node.computed || node.property.type === "Literal")
    ? keyName(node.property)
    : undefined;
}

function walk(node, visit) {
  if (typeof node?.type !== "string") return;
  visit(node);
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) child.forEach((item) => walk(item, visit));
    else walk(child, visit);
  }
}

function bindPattern(node, bind) {
  if (!node) return;
  if (node.type === "Identifier") bind(node);
  else if (node.type === "AssignmentPattern") bindPattern(node.left, bind);
  else if (node.type === "RestElement") bindPattern(node.argument, bind);
  else if (node.type === "ObjectPattern")
    for (const property of node.properties) bindPattern(property.value ?? property, bind);
  else if (node.type === "ArrayPattern")
    for (const element of node.elements) bindPattern(element, bind);
}

function indexModule(file, source, nodeModules) {
  const { program, errors } = parseSync(file, source);
  if (errors.length) throw new Error(errors[0].message);
  const module = {
    file,
    source,
    program,
    parents: new WeakMap(),
    bindings: new WeakMap(),
    exports: new Map(),
  };

  walk(program, (node) => {
    nodeModules.set(node, module);
    for (const field of Object.values(node)) {
      for (const child of Array.isArray(field) ? field : [field])
        if (typeof child?.type === "string") module.parents.set(child, node);
    }
    if (scopes.has(node.type)) module.bindings.set(node, new Map());
    const scope = enclosingScope(node, module);
    const bind = (id, binding) => scope?.set(id.name, binding);

    if (node.type === "VariableDeclarator") {
      const declaration = module.parents.get(node);
      const loop = module.parents.get(declaration);
      bindPattern(node.id, (id) =>
        bind(id, {
          value: declaration.kind === "const" && id === node.id && node.init,
          iterate:
            loop?.type === "ForOfStatement" &&
            loop.left === declaration &&
            id === node.id &&
            loop.right,
        }),
      );
    } else if (node.type === "FunctionDeclaration" && node.id) bind(node.id, { value: node });
    else if (node.type === "ImportDeclaration") {
      for (const specifier of node.specifiers)
        bind(specifier.local, {
          from: node.source.value,
          name: keyName(specifier.imported) ?? "default",
        });
    }
    if (node.type === "ExportNamedDeclaration") {
      for (const specifier of node.specifiers)
        module.exports.set(keyName(specifier.exported), {
          name: keyName(specifier.local),
          from: node.source?.value,
        });
      for (const entry of node.declaration?.declarations ?? [])
        bindPattern(entry.id, (id) => module.exports.set(id.name, { name: id.name }));
      if (node.declaration?.id)
        module.exports.set(node.declaration.id.name, { name: node.declaration.id.name });
    }
    if (functions.has(node.type))
      for (const param of node.params)
        bindPattern(param, (id) => module.bindings.get(node).set(id.name, { parameter: id }));
    if (node.type === "CatchClause")
      bindPattern(node.param, (id) => module.bindings.get(node).set(id.name, {}));
  });
  return module;
}

function enclosingScope(node, module) {
  for (let parent = module.parents.get(node); parent; parent = module.parents.get(parent)) {
    const bindings = module.bindings.get(parent);
    if (bindings) return bindings;
  }
}

function scopeBinding(node, module) {
  for (let current = node; current; current = module.parents.get(current)) {
    const binding = module.bindings.get(current)?.get(node.name);
    if (binding) return binding;
  }
}

function importPath(file, specifier, modules) {
  if (!specifier.startsWith(".")) return;
  const path = posix.normalize(posix.join(posix.dirname(file), specifier));
  return [path, path.replace(/\.m?js$/, ".ts"), path + ".ts", path + ".js", path + "/index.ts"]
    .map((candidate) => modules.get(candidate))
    .find(Boolean);
}

function foreignBinding(module, binding, modules, seen = new Set()) {
  while (module && binding?.from) {
    module = importPath(module.file, binding.from, modules);
    const entry = module?.exports.get(binding.name);
    if (!entry || seen.has(entry)) return;
    seen.add(entry);
    binding = entry.from ? entry : module.bindings.get(module.program).get(entry.name);
  }
  return binding;
}

function lexicalOwner(node, module) {
  for (let parent = module.parents.get(node); parent; parent = module.parents.get(parent)) {
    if (!functions.has(parent.type)) continue;
    if (parent.id?.name) return parent.id.name;
    const declaration = module.parents.get(parent);
    if (declaration?.type === "MethodDefinition" || declaration?.type === "Property")
      return keyName(declaration.key) ?? "<module>";
    if (declaration?.type === "VariableDeclarator" && declaration.id.type === "Identifier")
      return declaration.id.name;
  }
  return "<module>";
}

function alternatives(values) {
  const unique = [...new Set(values)];
  return unique.length && unique.length <= variantLimit ? unique : [unknown];
}

function cross(left, right, combine) {
  if (left.length * right.length > variantLimit) return [unknown];
  return alternatives(left.flatMap((a) => right.map((b) => combine(a, b))));
}

function stringValue(value) {
  return typeof value === "object" ? unknown : String(value);
}

// This resolver evaluates the declarative SQL shapes used by the backend. An
// unsupported expression remains unknown. Compiling a statement alone never counts.
function resolver(nodeModules, modules) {
  const binding = (node) => {
    const module = nodeModules.get(node);
    return foreignBinding(module, scopeBinding(node, module), modules);
  };

  function definition(node, seen = new Set()) {
    node = unwrap(node);
    while (node?.type === "Identifier" && !seen.has(node)) {
      seen.add(node);
      node = unwrap(binding(node)?.value);
    }
    return node;
  }

  function evaluate(node, parameters = new Map(), ancestors = new Set()) {
    node = unwrap(node);
    if (!node || ancestors.has(node) || ancestors.size > 64) return [unknown];
    const seen = new Set(ancestors).add(node);
    const value = (child) => evaluate(child, parameters, seen);
    switch (node.type) {
      case "Literal":
        return [node.value];
      case "Identifier": {
        const entry = binding(node);
        if (entry?.parameter) return parameters.get(entry.parameter) ?? [unknown];
        if (entry?.iterate)
          return alternatives(
            value(entry.iterate).flatMap((array) => array?.elements?.flat() ?? [unknown]),
          );
        return value(entry?.value);
      }
      case "TemplateLiteral":
        return node.expressions.reduce(
          (result, part, index) =>
            cross(
              result,
              value(part),
              (before, current) =>
                before + stringValue(current) + (node.quasis[index + 1].value.cooked ?? unknown),
            ),
          [node.quasis[0].value.cooked ?? unknown],
        );
      case "UnaryExpression":
        if (node.operator === "!")
          return alternatives(
            value(node.argument).map((argument) => (argument === unknown ? unknown : !argument)),
          );
        return [unknown];
      case "BinaryExpression":
        if (node.operator === "+")
          return cross(value(node.left), value(node.right), (a, b) =>
            typeof a === "number" && typeof b === "number"
              ? a + b
              : stringValue(a) + stringValue(b),
          );
        if (node.operator === "*")
          return cross(value(node.left), value(node.right), (a, b) =>
            typeof a === "number" && typeof b === "number" ? a * b : unknown,
          );
        return [unknown];
      case "ConditionalExpression": {
        const condition = value(node.test);
        if (condition.length === 1 && condition[0] !== unknown)
          return value(condition[0] ? node.consequent : node.alternate);
        return alternatives([...value(node.consequent), ...value(node.alternate)]);
      }
      case "ObjectExpression":
        return [
          {
            fields: new Map(
              node.properties
                .filter((property) => property.type === "Property" && !property.computed)
                .map((property) => [keyName(property.key), value(property.value)]),
            ),
          },
        ];
      case "ArrayExpression":
        return [{ elements: node.elements.map(value) }];
      case "MemberExpression": {
        const name = memberName(node);
        const names = name === undefined ? value(node.property) : [name];
        return alternatives(
          value(node.object).flatMap((object) => {
            if (!object?.fields) return [unknown];
            return names.flatMap((key) =>
              key === unknown
                ? [...object.fields.values()].flat()
                : (object.fields.get(key) ?? [unknown]),
            );
          }),
        );
      }
      case "CallExpression": {
        const callee = unwrap(node.callee);
        if (memberName(callee) === "join") {
          const separators = node.arguments.length ? value(node.arguments[0]) : [","];
          return alternatives(
            value(callee.object).flatMap((array) => {
              if (!array?.elements) return [unknown];
              return separators.flatMap((separator) =>
                array.elements.reduce(
                  (result, items, index) =>
                    cross(
                      result,
                      items,
                      (text, item) =>
                        text + (index ? stringValue(separator) : "") + stringValue(item),
                    ),
                  [""],
                ),
              );
            }),
          );
        }
        const factory = definition(callee);
        if (!functions.has(factory?.type)) return [unknown];
        const result =
          factory.body.type === "BlockStatement"
            ? factory.body.body.length === 1 && factory.body.body[0].type === "ReturnStatement"
              ? factory.body.body[0].argument
              : undefined
            : factory.body;
        const argumentsByParameter = new Map(parameters);
        for (const [index, param] of factory.params.entries())
          if (param.type === "Identifier")
            argumentsByParameter.set(param, value(node.arguments[index]));
        return evaluate(result, argumentsByParameter, seen);
      }
      default:
        return [unknown];
    }
  }

  return { definition, evaluate };
}

const sqlTokens =
  /--[^\n\r]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:[^\]]|\]\])*\]|⟪dynamic⟫|[$:@?]?[A-Za-z_][\w$]*|\?\d+|[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|(?:!=|<>|==|<=|>=|\|\||<<|>>|->>?)|[^\s]/gu;
const sqlName =
  /^(?:[A-Za-z_][\w$]*|"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:[^\]]|\]\])*\]|⟪dynamic⟫)$/u;

function identifier(value) {
  if (value.startsWith('"')) return value.slice(1, -1).replace(/""/g, '"');
  if (value.startsWith("`")) return value.slice(1, -1).replace(/``/g, "`");
  if (value.startsWith("[")) return value.slice(1, -1).replace(/\]\]/g, "]");
  return value;
}

function writeHead(tokens, index) {
  let target = index + 1;
  const verb = tokens[index]?.toUpperCase();
  if ((verb === "INSERT" || verb === "UPDATE") && tokens[target]?.toUpperCase() === "OR")
    target += 2;
  if (verb === "INSERT" || verb === "DELETE" || verb === "REPLACE") {
    if (tokens[target]?.toUpperCase() !== (verb === "DELETE" ? "FROM" : "INTO")) return;
    target += 1;
  } else if (verb !== "UPDATE") return;
  if (!sqlName.test(tokens[target] ?? "")) return;
  const operation = tokens.slice(index, target).join(" ").toUpperCase();
  const table = tokens[target + 1] === "." ? tokens[target + 2] : tokens[target];
  if (sqlName.test(table ?? "")) return { operation, table: identifier(table).toLowerCase() };
}

function sqlWrites(sql) {
  const tokens = (sql.match(sqlTokens) ?? []).filter(
    (token) => !token.startsWith("--") && !token.startsWith("/*"),
  );
  const writes = [];
  let cursor = 0;
  while (cursor < tokens.length) {
    const boundary = tokens.indexOf(";", cursor);
    const end = boundary < 0 ? tokens.length : boundary;
    const statement = tokens.slice(cursor, end);
    const command = statement[0]?.toUpperCase();
    let depth = 0;
    for (const [index, token] of statement.entries()) {
      if (token === "(") depth += 1;
      if (token === ")") depth -= 1;
      const prefix = token.toUpperCase();
      const withWrite = command === "WITH" && !depth && writeHead(statement, index);
      const triggerWrite =
        command === "CREATE" && !depth && prefix === "BEGIN" && writeHead(statement, index + 1);
      const head = (index === 0 && writeHead(statement, index)) || withWrite || triggerWrite;
      if (!head) continue;
      if (head.table === unknown || protectedTable.test(head.table))
        writes.push({ ...head, expression: statement.join(" "), statement: writes.length + 1 });
      break;
    }
    cursor = end + 1;
  }
  return writes;
}

function position(source, offset) {
  return {
    line: source.slice(0, offset).split("\n").length,
    column: offset - source.lastIndexOf("\n", offset - 1),
  };
}

function statementSql(call, definition) {
  const callee = unwrap(call.callee);
  const method = memberName(callee);
  if (terminals.has(method)) {
    const prepared = definition(callee.object);
    if (prepared?.type === "CallExpression" && memberName(unwrap(prepared.callee)) === "prepare")
      return { input: prepared.arguments[0], prepared };
  }
  if (sqlArguments.has(method)) {
    const receiver = unwrap(callee.object);
    const databaseName = /^(?:db|database|.*Db|.*Database)$/u.test(
      receiver?.name ?? memberName(receiver) ?? "",
    );
    return { input: call.arguments[0], generic: method !== "exec" || !databaseName };
  }
}

export function scanSqlExecutions(sources) {
  const nodeModules = new WeakMap();
  const modules = new Map();
  const errors = [];
  for (const [file, source] of sources) {
    try {
      modules.set(file, indexModule(file, source, nodeModules));
    } catch (error) {
      errors.push(`${file}: ${error.message}`);
    }
  }
  const { definition, evaluate } = resolver(nodeModules, modules);
  const rows = [];
  const covered = new Map();
  for (const module of modules.values()) {
    const offsets = new Set();
    covered.set(module.file, offsets);
    walk(module.program, (call) => {
      if (call.type !== "CallExpression") return;
      const candidate = statementSql(call, definition);
      if (!candidate?.input) return;
      const previews = evaluate(candidate.input).map(stringValue);
      const matches = new Map();
      for (const preview of previews) {
        for (const row of sqlWrites(preview)) {
          const id = JSON.stringify([row.operation, row.table, row.statement]);
          const match = matches.get(id);
          if (match) match.expressions.add(row.expression);
          else matches.set(id, { ...row, expressions: new Set([row.expression]) });
        }
      }
      if (matches.size) {
        // The reverse inventory also sees some direct prepare calls. Keep one
        // physical row for the execution and retain independent delegates.
        for (const node of [call, candidate.prepared].filter(Boolean)) {
          const { line } = position(module.source, node.start);
          const text = module.source.slice(node.start, node.end).replace(/\s+/gu, " ").trim();
          offsets.add(JSON.stringify([line, text]));
        }
      }
      const location = position(module.source, call.start);
      const owner = lexicalOwner(call, module);
      const execution = module.source
        .slice(call.callee.start, call.callee.end)
        .replace(/\s+/gu, " ");
      for (const { expressions, ...match } of matches.values()) {
        const expression = [...expressions].sort().join(" | ");
        rows.push({
          file: module.file,
          owner,
          ...location,
          ...match,
          expression,
          execution,
          source: "sql",
          ...(expression.includes(unknown) ? { unresolved: true } : {}),
        });
      }
      if (!candidate.generic && previews.includes(unknown)) {
        const expression = module.source
          .slice(candidate.input.start, candidate.input.end)
          .replace(/\s+/gu, " ");
        rows.push({
          file: module.file,
          owner,
          ...location,
          operation: "SQL",
          table: unknown,
          expression,
          execution,
          source: "sql",
          unresolved: true,
        });
      }
    });
  }
  return { rows, errors, covered };
}
