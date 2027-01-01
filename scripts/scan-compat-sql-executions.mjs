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
const statementConfiguration = new Set([
  "setAllowBareNamedParameters",
  "setAllowUnknownNamedParameters",
  "setReadBigInts",
  "setReturnArrays",
]);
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
    references: new Map(),
    exports: new Map(),
  };

  walk(program, (node) => {
    nodeModules.set(node, module);
    for (const field of Object.values(node)) {
      for (const child of Array.isArray(field) ? field : [field])
        if (typeof child?.type === "string") module.parents.set(child, node);
    }
    if (scopes.has(node.type)) module.bindings.set(node, new Map());
    if (node.type === "Identifier") {
      const references = module.references.get(node.name) ?? [];
      references.push(node);
      module.references.set(node.name, references);
    }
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

  function frozenValue(node) {
    node = unwrap(node);
    const callee = unwrap(node?.callee);
    const receiver = unwrap(callee?.object);
    if (
      node?.type === "CallExpression" &&
      node.arguments.length === 1 &&
      memberName(callee) === "freeze" &&
      receiver?.type === "Identifier" &&
      receiver.name === "Object" &&
      !binding(receiver)
    )
      return node.arguments[0];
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
        if (entry?.iterate) {
          const module = nodeModules.get(node);
          const location = { file: module.file, owner: lexicalOwner(node, module) };
          if (affiliationInstaller(location)) {
            const array = unwrap(frozenValue(definition(entry.iterate)));
            if (array?.type !== "ArrayExpression") return [unknown];
            const immutable = array.elements.every((item) => {
              const node = unwrap(item);
              const factory = definition(unwrap(node?.callee));
              const result = factory?.type === "ArrowFunctionExpression" ? factory.body : undefined;
              return Boolean(frozenValue(node) ?? frozenValue(result));
            });
            if (!immutable) return [unknown];
          }
          return alternatives(
            value(entry.iterate).flatMap((array) => array?.elements?.flat() ?? [unknown]),
          );
        }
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
        const object = definition(node.object);
        const module = nodeModules.get(node);
        let initial;
        return alternatives(
          names.flatMap((key) => {
            const assigned = localFieldAssignment(object, key, node, module);
            if (assigned === null) return [unknown];
            if (assigned) return value(assigned);
            initial ??= value(node.object);
            return initial.flatMap((entry) => {
              if (!entry?.fields) return [unknown];
              return key === unknown
                ? [...entry.fields.values()].flat()
                : (entry.fields.get(key) ?? [unknown]);
            });
          }),
        );
      }
      case "CallExpression": {
        const frozen = frozenValue(node);
        if (frozen) return value(frozen);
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

  return evaluate;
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

function affiliationInstaller({ file, owner }) {
  return (
    (file === "sessions/managed-affiliation-epoch.ts" &&
      owner === "installManagedAffiliationEpochs") ||
    (file === "sessions/session-affiliation-epoch.ts" &&
      owner === "installSessionAffiliationEpochs")
  );
}

function schemaWrite(tokens, start, location) {
  if (!affiliationInstaller(location)) return;
  const verb = tokens[start]?.toUpperCase();
  if (verb !== "CREATE" && verb !== "ALTER" && verb !== "DROP") return;
  let index = start + 1;
  if (["TEMP", "TEMPORARY"].includes(tokens[index]?.toUpperCase())) index++;
  const type = tokens[index++]?.toUpperCase();
  if (!["TABLE", "TRIGGER", "INDEX", "VIEW"].includes(type)) return;
  if (tokens[index]?.toUpperCase() === "IF")
    index += tokens[index + 1]?.toUpperCase() === "NOT" ? 3 : 2;
  const object = tokens[tokens[index + 1] === "." ? index + 2 : index];
  if (object && sqlName.test(object))
    return { operation: `${verb} ${type}`, table: identifier(object).toLowerCase() };
}

function statementEnd(tokens, start, trigger) {
  let boundary = tokens.indexOf(";", start);
  while (trigger && boundary >= 0) {
    // A generated trigger is one schema object even when its action contains
    // multiple statements. CASE END does not occur after a statement separator.
    if (tokens[boundary + 1]?.toUpperCase() === "END") return boundary + 2;
    boundary = tokens.indexOf(";", boundary + 1);
  }
  return boundary < 0 ? tokens.length : boundary;
}

function watchesSqlTable(table, { file, owner }) {
  if (protectedTable.test(table) || table === "session_affiliation_epoch_v1") return true;
  if (file === "session-store.ts" && owner === "replaceRows")
    return table === "conversation_sessions" || table === "conversation_collection_sessions";
  return (
    file === "sessions/session-affiliation-epoch.ts" &&
    owner === "installSessionAffiliationEpochs" &&
    table === "schema_meta"
  );
}

function sqlWrites(sql, location) {
  const tokens = (sql.match(sqlTokens) ?? []).filter(
    (token) => !token.startsWith("--") && !token.startsWith("/*"),
  );
  const writes = [];
  let cursor = 0;
  while (cursor < tokens.length) {
    const schema = schemaWrite(tokens, cursor, location);
    const end = statementEnd(tokens, cursor, schema?.operation === "CREATE TRIGGER");
    const statement = tokens.slice(cursor, end);
    const command = statement[0]?.toUpperCase();
    if (schema) {
      writes.push({ ...schema, expression: statement.join(" "), statement: writes.length + 1 });
    } else {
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
        if (head.table === unknown || watchesSqlTable(head.table, location))
          writes.push({ ...head, expression: statement.join(" "), statement: writes.length + 1 });
        break;
      }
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

function databaseReceiver(callee) {
  const receiver = unwrap(callee.object);
  return /^(?:db|database|.*Db|.*Database)$/u.test(receiver?.name ?? memberName(receiver) ?? "");
}

function argumentSql(call) {
  const callee = unwrap(call.callee);
  const method = memberName(callee);
  if (sqlArguments.has(method))
    return { input: call.arguments[0], generic: method !== "exec" || !databaseReceiver(callee) };
}

function propertyReference(node, parent) {
  return (
    (parent?.type === "MemberExpression" || parent?.type === "Property") &&
    !parent.computed &&
    (parent.property === node || (parent.key === node && parent.value !== node))
  );
}

function withWrappers(node, parentOf) {
  while (wrappers.has(parentOf(node)?.type)) node = parentOf(node);
  return node;
}

// Only literal own data fields participate in precise projection.
function containerShape(node) {
  if (
    node.type === "ArrayExpression" &&
    node.elements.every((element) => element && element.type !== "SpreadElement")
  )
    return { kind: "array", start: node.start, length: node.elements.length };
  if (node.type === "ObjectExpression") {
    const names = new Set();
    const fields = new Set();
    let thenAccessor = false;
    for (const property of node.properties) {
      if (property.type !== "Property" || property.computed)
        return { kind: "opaque", start: node.start };
      const key = String(keyName(property.key));
      if (key === "__proto__" || names.has(key)) return { kind: "opaque", start: node.start };
      names.add(key);
      if (property.kind === "init") fields.add(key);
      if (key === "then" && property.kind === "get") thenAccessor = true;
    }
    return {
      kind: "record",
      start: node.start,
      fields,
      dataOnly: fields.size === names.size,
      thenAccessor,
    };
  }
  return { kind: "opaque", start: node.start };
}

function literalIndex(node) {
  const value = unwrap(node);
  if (value?.type === "Literal" && Number.isSafeInteger(value.value)) return value.value;
  const number = unwrap(value?.argument);
  if (
    value?.type === "UnaryExpression" &&
    value.operator === "-" &&
    number?.type === "Literal" &&
    Number.isSafeInteger(number.value)
  )
    return -number.value;
}

function arrayAt(call, length) {
  if (call.arguments.length !== 1) return;
  const index = literalIndex(call.arguments[0]);
  if (index === undefined) return;
  return arrayPosition(index < 0 ? index + length : index, length);
}

function arrayPosition(index, length) {
  return index < 0 || index >= length ? null : String(index);
}

function arrayProperty(name, length) {
  if (/^(?:0|[1-9][0-9]*)$/.test(String(name)) && Number.isSafeInteger(Number(name)))
    return arrayPosition(Number(name), length);
}

function writesProjection(node, parentOf) {
  for (let parent = parentOf(node); parent; node = parent, parent = parentOf(node)) {
    if (
      (parent.type === "AssignmentExpression" ||
        parent.type === "ForOfStatement" ||
        parent.type === "ForInStatement") &&
      parent.left === node
    )
      return true;
    if (
      parent.type === "UpdateExpression" ||
      (parent.type === "UnaryExpression" && parent.operator === "delete")
    )
      return true;
    if (
      !wrappers.has(parent.type) &&
      parent.type !== "ArrayPattern" &&
      parent.type !== "ObjectPattern" &&
      !(parent.type === "RestElement" && parent.argument === node) &&
      !(parent.type === "AssignmentPattern" && parent.left === node) &&
      !(
        parent.type === "Property" &&
        parent.value === node &&
        parentOf(parent)?.type === "ObjectPattern"
      )
    )
      return false;
  }
  return false;
}

function statementSite(node, parentOf) {
  for (let parent = parentOf(node); parent; node = parent, parent = parentOf(node)) {
    if (parent.type === "BlockStatement" || parent.type === "Program")
      return { block: parent, statement: node };
    if (functions.has(parent.type)) return;
  }
}

// Return a proven replacement, null for lost evidence, or undefined to keep
// the initializer. Proof is limited to an ordinary local literal and a simple
// assignment completed in the declaration's block before the field read.
function localFieldAssignment(object, key, read, module) {
  if (object?.type !== "ObjectExpression") return;
  const shape = containerShape(object);
  if (!shape.dataOnly || (key !== unknown && !shape.fields.has(String(key)))) return;
  const parentOf = (node) => module.parents.get(node);
  const init = withWrappers(object, parentOf);
  const declaration = parentOf(init);
  if (declaration?.type !== "VariableDeclarator" || declaration.id.type !== "Identifier") return;
  const site = statementSite(declaration, parentOf);
  if (site?.block.type !== "BlockStatement") return;
  const id = declaration.id;
  const binding = scopeBinding(id, module);
  const readSite = statementSite(read, parentOf);
  const readInBlock = readSite?.block === site.block;
  let latest;
  for (const reference of module.references.get(id.name) ?? []) {
    if (reference === id || propertyReference(reference, parentOf(reference))) continue;
    if (scopeBinding(reference, module) !== binding) continue;
    const target = withWrappers(reference, parentOf);
    const member = parentOf(target);
    const useSite = statementSite(reference, parentOf);
    const sameBlock = readInBlock && useSite?.block === site.block;
    if (sameBlock && useSite.statement.start >= readSite.statement.end) continue;
    const memberRead = member?.type === "MemberExpression" && member.object === target;
    if (memberRead) {
      const selection = withWrappers(member, parentOf);
      const use = parentOf(selection);
      const writes = writesProjection(member, parentOf);
      const method =
        (use?.type === "CallExpression" && use.callee === selection) ||
        (use?.type === "TaggedTemplateExpression" && use.tag === selection);
      if (!writes && !method) continue;
      const field = memberName(member);
      if (writes && field !== undefined && key !== unknown && String(field) !== String(key))
        continue;
      if (
        sameBlock &&
        field !== undefined &&
        key !== unknown &&
        useSite.statement.type === "ExpressionStatement" &&
        unwrap(useSite.statement.expression) === use &&
        use?.type === "AssignmentExpression" &&
        use.operator === "=" &&
        use.left === selection
      ) {
        if (use.end <= read.start) {
          if (!latest || use.end > latest.end) latest = use;
          continue;
        }
        // The property still holds its previous value while the RHS is evaluated.
        if (read.start >= use.right.start && read.end <= use.right.end) continue;
      }
    }
    // A nonlocal write or escape can invalidate the literal before the read.
    return null;
  }
  return latest?.right;
}

// Follow the statement capability, not just the SQL text. If any use can
// change a container's shape, do not grant a precise projection elsewhere
// from the same literal, even when that other use was seen first.
function preparedUses(prepared, module) {
  const shapes = new WeakMap();
  const invalidated = new Set();
  const projections = new Set();
  const parentOf = (node) => module.parents.get(node);

  function frame(node, key) {
    if (!shapes.has(node)) shapes.set(node, containerShape(node));
    return { key, shape: shapes.get(node) };
  }

  function trace(discoverInstability) {
    const calls = new Set();
    const escapes = new Set();
    const visited = new WeakMap();

    function escape(node, path) {
      escapes.add(node);
      if (discoverInstability) for (const { shape } of path) invalidated.add(shape);
    }

    function follow(node, path) {
      const parent = parentOf(node);
      if (!parent || path.length > 64) return escape(parent ?? node, path);
      const state = JSON.stringify(path.map(({ key, shape }) => [key, shape.start]));
      const previous = visited.get(node) ?? new Set();
      if (previous.has(state)) return;
      previous.add(state);
      visited.set(node, previous);

      if (parent.type === "AwaitExpression") {
        const shape = path[0]?.shape;
        // Await reads the selected value's `then` property before discarding it.
        if (shape?.thenAccessor || shape?.kind === "opaque") return escape(parent, path);
      }
      if (wrappers.has(parent.type) || parent.type === "AwaitExpression")
        return follow(parent, path);
      if (
        parent.type === "ExpressionStatement" ||
        (parent.type === "UnaryExpression" && parent.operator === "void")
      )
        return;
      if (parent.type === "ConditionalExpression") {
        if (parent.test !== node) follow(parent, path);
        return;
      }
      if (parent.type === "LogicalExpression") {
        // A statement and its containers are truthy.
        if (parent.right === node || parent.operator !== "&&") follow(parent, path);
        return;
      }

      if (parent.type === "VariableDeclarator" && parent.init === node) {
        const declaration = parentOf(parent);
        const id = parent.id;
        if (declaration?.kind === "const" && id.type === "Identifier") {
          if (parentOf(declaration)?.type === "ExportNamedDeclaration") escape(id, path);
          const owner = scopeBinding(id, module);
          if (owner) {
            for (const reference of module.references.get(id.name) ?? []) {
              if (reference === id || propertyReference(reference, parentOf(reference))) continue;
              if (scopeBinding(reference, module) === owner) follow(reference, path);
            }
            return;
          }
        }
      }

      if (parent.type === "Property" && parent.value === node) {
        const object = parentOf(parent);
        if (object?.type === "ObjectExpression")
          return follow(object, [frame(object, String(keyName(parent.key))), ...path]);
      }
      if (parent.type === "ArrayExpression") {
        const index = parent.elements.indexOf(node);
        if (index >= 0) return follow(parent, [frame(parent, String(index)), ...path]);
      }
      if (parent.type === "MemberExpression" && parent.object === node) {
        const name = memberName(parent);
        let use = parentOf(parent);
        while (wrappers.has(use?.type)) use = parentOf(use);
        const call = use?.type === "CallExpression" && unwrap(use.callee) === parent;
        const tag = use?.type === "TaggedTemplateExpression" && unwrap(use.tag) === parent;
        if (!path.length) {
          if (call && terminals.has(name)) {
            calls.add(use);
            return;
          }
          if (call && statementConfiguration.has(name)) return;
          return escape(parent, path);
        }

        const [{ key, shape }, ...rest] = path;
        const site = call || tag ? use : parent;
        if (writesProjection(parent, parentOf) || shape.kind === "opaque")
          return escape(site, path);
        if (shape.kind === "array" && name === "length" && !call && !tag) return;
        if (!discoverInstability && invalidated.has(shape)) return escape(site, path);

        if (shape.kind === "array" && call && name === "at") {
          const selected = arrayAt(use, shape.length);
          if (selected === undefined) {
            escapes.add(use);
            return;
          }
          projections.add(shape);
          if (selected === key) follow(use, rest);
          return;
        }

        // An unknown selection from a data-only container may return the
        // statement without handing the container itself to another caller.
        if (name === undefined && !call && !tag && (shape.kind === "array" || shape.dataOnly)) {
          escapes.add(site);
          return;
        }
        const selected =
          shape.kind === "array"
            ? arrayProperty(name, shape.length)
            : shape.fields.has(String(name))
              ? String(name)
              : undefined;
        if (selected === undefined || ((call || tag) && selected !== key))
          return escape(site, path);
        projections.add(shape);
        if (selected === key) follow(parent, rest);
        return;
      }
      escape(parent, path);
    }

    follow(prepared, []);
    return { calls, escapes };
  }

  const initial = trace(true);
  return [...projections].some((shape) => invalidated.has(shape)) ? trace(false) : initial;
}

function coordinate(module, node) {
  return {
    file: module.file,
    owner: lexicalOwner(node, module),
    ...position(module.source, node.start),
    start: node.start,
    end: node.end,
  };
}

function sourceText(module, node) {
  return module.source.slice(node.start, node.end).replace(/\s+/gu, " ").trim();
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
  const evaluate = resolver(nodeModules, modules);
  const rows = [];
  const covered = new Map();
  for (const module of modules.values()) {
    const offsets = new Set();
    covered.set(module.file, offsets);
    const preparedByCall = new Map();
    const escapeCounts = new Map();
    const calls = [];
    walk(module.program, (call) => {
      if (call.type !== "CallExpression") return;
      calls.push(call);
      const callee = unwrap(call.callee);
      if (memberName(callee) !== "prepare" || callee.property.type === "PrivateIdentifier") return;
      const input = call.arguments[0];
      if (!input) return;
      const usages = preparedUses(call, module);
      for (const execution of usages.calls) {
        const candidates = preparedByCall.get(execution) ?? [];
        candidates.push({ input, prepared: call });
        preparedByCall.set(execution, candidates);
      }
      if (!usages.escapes.size) return;
      const previews = evaluate(input).filter((preview) => typeof preview === "string");
      const writeExpressions = new Set(
        previews.flatMap((preview) =>
          sqlWrites(preview, coordinate(module, call)).map(({ expression }) => expression),
        ),
      );
      // Once a prepare value escapes, an opaque string input is a possible
      // write regardless of the name used for the receiver.
      const confidence = writeExpressions.size ? "suspected-write" : "unproven";
      if (previews.some((preview) => preview.includes(unknown))) writeExpressions.add(unknown);
      if (!writeExpressions.size) return;
      for (const escape of usages.escapes) {
        const statement = (escapeCounts.get(escape) ?? 0) + 1;
        escapeCounts.set(escape, statement);
        rows.push({
          ...coordinate(module, escape),
          operation: "SQL",
          table: unknown,
          statement,
          expression: `${sourceText(module, call)} → ${sourceText(module, escape)} : ${[...writeExpressions].sort().join(" | ")}`,
          execution: sourceText(module, escape),
          confidence,
          source: "sql",
          unresolved: true,
        });
      }
    });
    const executions = calls.flatMap((call) =>
      (preparedByCall.get(call) ?? [argumentSql(call)]).map((candidate) => ({ call, candidate })),
    );
    for (const { call, candidate } of executions) {
      if (!candidate?.input) continue;
      const previews = evaluate(candidate.input).map(stringValue);
      const location = coordinate(module, call);
      const matches = new Map();
      let unresolvedPreview = false;
      for (const preview of previews) {
        const writes = sqlWrites(preview, location);
        if (preview.includes(unknown)) {
          const accounted = writes.reduce(
            (count, { expression }) => count + expression.split(unknown).length - 1,
            0,
          );
          if (preview.split(unknown).length - 1 > accounted) unresolvedPreview = true;
        }
        for (const row of writes) {
          const id = JSON.stringify([row.operation, row.table, row.statement]);
          const match = matches.get(id);
          if (match) match.expressions.add(row.expression);
          else matches.set(id, { ...row, expressions: new Set([row.expression]) });
        }
      }
      if (matches.size) {
        // The reverse inventory also sees some direct prepare calls. Keep one
        // physical row for the execution and retain independent delegates.
        for (const node of [call, candidate.prepared].filter(Boolean))
          offsets.add(JSON.stringify([node.start, node.end]));
      }
      const execution = sourceText(module, call.callee);
      for (const { expressions, ...match } of matches.values()) {
        const expression = [...expressions].sort().join(" | ");
        const unresolved = expression.includes(unknown);
        rows.push({
          ...location,
          ...match,
          expression,
          execution,
          confidence: unresolved ? "suspected-write" : "confirmed-write",
          source: "sql",
          ...(unresolved ? { unresolved: true } : {}),
        });
      }
      if (!candidate.generic && unresolvedPreview) {
        rows.push({
          ...location,
          operation: "SQL",
          table: unknown,
          expression: sourceText(module, candidate.input),
          execution,
          confidence: "unproven",
          source: "sql",
          unresolved: true,
        });
      }
    }
  }
  return { rows, errors, covered };
}
