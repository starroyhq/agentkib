import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const requireWeb = createRequire(new URL("../apps/web/package.json", import.meta.url));
const { parseSync } = await import(pathToFileURL(requireWeb.resolve("vite")));

function isFunction(node) {
  return ["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(
    node?.type,
  );
}

function walkSyntax(node, visit) {
  if (typeof node?.type !== "string" || visit(node) === false) return;
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) child.forEach((entry) => walkSyntax(entry, visit));
    else walkSyntax(child, visit);
  }
}

function testCallee(node) {
  if (node?.type === "Identifier") return ["it", "test", "describe"].includes(node.name);
  if (node?.type !== "CallExpression") return false;
  const modifier = node.callee;
  return (
    modifier?.type === "MemberExpression" &&
    !modifier.computed &&
    ["each", "skipIf"].includes(modifier.property.name) &&
    testCallee(modifier.object)
  );
}

function memberPath(node) {
  if (node?.type === "Identifier") return node.name;
  if (node?.type !== "MemberExpression" || node.computed) return;
  const receiver = memberPath(node.object);
  if (receiver && node.property.type === "Identifier") return `${receiver}.${node.property.name}`;
}

export function testWitness(source, witness, callPoint, plan) {
  if (
    witness.callPoint?.file !== callPoint?.file ||
    witness.callPoint?.symbol !== callPoint?.symbol ||
    ["expect", "assert"].includes(witness.entry)
  )
    return false;

  const { program, errors } = parseSync(witness.file, source);
  if (!program || errors.length) return false;
  const tests = [];
  walkSyntax(program, (node) => {
    if (
      node.type === "CallExpression" &&
      testCallee(node.callee) &&
      node.arguments[0]?.value === witness.anchor &&
      isFunction(node.arguments[1])
    )
      tests.push(node);
  });
  if (tests.length !== 1) return false;
  if (plan) return refusalMatches(tests[0], witness, callPoint, plan);
  if (witness.caseName !== undefined && !literalCaseTitle(tests[0], witness)) return false;

  const entryRoot = witness.entry.split(".", 1)[0];
  let localEntry = false;
  let entersProduction = false;
  let assertsOutcome = false;
  walkSyntax(tests[0].arguments[1].body, (node) => {
    if (
      node.id?.name === entryRoot &&
      (node.type === "FunctionDeclaration" || isFunction(node.init))
    )
      localEntry = true;
    if (node.type !== "CallExpression") return;
    const callee = memberPath(node.callee);
    if (
      callee === witness.entry &&
      (witness.operation === callPoint?.symbol || witness.operation === node.arguments[0]?.value)
    )
      entersProduction = true;
    if (
      (callee === "expect" || callee === "assert") &&
      (!witness.assertion || node.arguments[1]?.value === witness.assertion)
    )
      assertsOutcome = true;
  });
  return !localEntry && entersProduction && assertsOutcome;
}

// The independent mutation plan specifies which production action it changes.
const refusalPlans = new Map([
  [
    "managed-command-dispatch",
    {
      callPoint: {
        file: "packages/backend/src/sessions/queue-evidence-commit.ts",
        symbol: "dispatchManagedCommandInTransaction",
      },
      entry: "backend.rpc",
      operation: "send",
      rpcMethod: "RUNTIME_METHODS.sessionRequest",
      caseArguments: ["pending", "disappears", "send", false, true],
      assertion: "withhold-managed-dispatch-after-authority-loss",
      resultFields: { result: "result" },
      mutation: {
        file: "packages/backend/src/managed-ledger.ts",
        before:
          "    verifyAuthority?.(database);\n    dispatchManagedCommandInTransaction(database, requestId, source);",
        after: "    dispatchManagedCommandInTransaction(database, requestId, source);",
      },
    },
  ],
  [
    "antigravity-native-frame",
    {
      callPoint: {
        file: "packages/backend/src/agents/antigravity/antigravity-acp.ts",
        symbol: "async #write",
      },
      entry: "run.invoke",
      operation: "worker_approve",
      assertion: "withhold-native-approval-reply",
      resultFields: { outcome: "controlOutcome", reason: "reason" },
      mutation: {
        before: "        authorize,\n        trace,\n        authority,\n        entered,",
        after: "        authorize,\n        trace,\n        undefined,\n        entered,",
      },
    },
  ],
]);

export function refusalWitnessPlan(id, kind) {
  return kind === "withhold" ? refusalPlans.get(id) : undefined;
}

function unwrap(node) {
  while (
    [
      "AwaitExpression",
      "TSAsExpression",
      "TSTypeAssertion",
      "TSNonNullExpression",
      "ParenthesizedExpression",
    ].includes(node?.type)
  )
    node = node.argument ?? node.expression;
  return node;
}

// Later spreads and computed keys could override the field's value.
function objectField(node, key) {
  const object = unwrap(node);
  if (object?.type !== "ObjectExpression") return;
  for (const property of [...object.properties].reverse()) {
    if (property.type !== "Property" || property.computed) return;
    if ((property.key.name ?? property.key.value) === key)
      return property.kind === "init" ? property.value : undefined;
  }
}

function literalCaseTitle(test, witness) {
  if (test.callee.callee?.property?.name !== "each") return false;
  const table = unwrap(test.callee.arguments[0]);
  if (table?.type !== "ArrayExpression" || !witness.anchor.includes("%s")) return false;
  const titles = table.elements.flatMap((element) => {
    const row = unwrap(element);
    const fields = row?.type === "ArrayExpression" ? row.elements.map(unwrap) : [row];
    if (fields.some((field) => field?.type !== "Literal")) return [];
    let index = 0;
    const title = witness.anchor.replaceAll("%s", () => String(fields[index++]?.value));
    return index === fields.length ? [title] : [];
  });
  return titles.filter((title) => title === witness.caseName).length === 1;
}

function selectedCase(test, witness, plan) {
  if (!plan.caseArguments) return witness.caseName === undefined ? new Map() : undefined;
  if (test.callee.callee?.property?.name !== "each") return;
  const parameters = test.arguments[1].params;
  if (
    parameters.length !== plan.caseArguments.length ||
    parameters.some(({ type }) => type !== "Identifier")
  )
    return;
  let index = 0;
  const title = witness.anchor.replaceAll("%s", () => String(plan.caseArguments[index++]));
  if (index !== parameters.length || title !== witness.caseName) return;
  return new Map(parameters.map(({ name }, index) => [name, plan.caseArguments[index]]));
}

function resultSource(node, locals, seen = new Set()) {
  const value = unwrap(node);
  if (value?.type === "CallExpression") return { call: value, fields: [] };
  if (
    value?.type === "MemberExpression" &&
    !value.computed &&
    value.property.type === "Identifier"
  ) {
    const parent = resultSource(value.object, locals, seen);
    if (parent) return { call: parent.call, fields: [...parent.fields, value.property.name] };
  }
  if (value?.type !== "Identifier" || seen.has(value.name)) return;
  const binding = locals.get(value.name);
  const definition = binding?.values[0];
  if (
    binding?.declarations !== 1 ||
    binding.values.length !== 1 ||
    !definition ||
    definition.end > value.start
  )
    return;
  return resultSource(definition, locals, new Set(seen).add(value.name));
}

function bindingNames(pattern) {
  switch (pattern?.type) {
    case "Identifier":
      return [pattern.name];
    case "AssignmentPattern":
      return bindingNames(pattern.left);
    case "RestElement":
      return bindingNames(pattern.argument);
    case "ObjectPattern":
      return pattern.properties.flatMap((property) => bindingNames(property.value ?? property));
    case "ArrayPattern":
      return pattern.elements.flatMap(bindingNames);
    default:
      return [];
  }
}

function refusalMatches(test, witness, callPoint, plan) {
  if (
    witness.entry !== plan.entry ||
    witness.operation !== plan.operation ||
    witness.assertion !== plan.assertion ||
    callPoint.file !== plan.callPoint.file ||
    callPoint.symbol !== plan.callPoint.symbol
  )
    return false;
  const caseValues = selectedCase(test, witness, plan);
  if (!caseValues) return false;

  const locals = new Map();
  const assertions = [];
  function local(name) {
    if (!locals.has(name)) locals.set(name, { declarations: 0, values: [] });
    return locals.get(name);
  }
  walkSyntax(test.arguments[1].body, (node) => {
    if (node.type === "FunctionDeclaration" && node.id) local(node.id.name).declarations += 1;
    if (isFunction(node)) return false;
    if (node.type === "VariableDeclarator") {
      for (const name of bindingNames(node.id)) {
        const binding = local(name);
        binding.declarations += 1;
        if (node.init) binding.values.push(node.id.type === "Identifier" ? node.init : undefined);
      }
    }
    if (node.type === "CatchClause") {
      for (const name of bindingNames(node.param)) local(name).declarations += 1;
    }
    if (node.type === "AssignmentExpression") {
      for (const name of bindingNames(node.left)) {
        local(name).values.push(
          node.left.type === "Identifier" && node.operator === "=" ? node.right : undefined,
        );
      }
    }
    if (node.type === "UpdateExpression" && node.argument.type === "Identifier")
      local(node.argument.name).values.push(undefined);
    if (
      node.type === "CallExpression" &&
      memberPath(node.callee) === "expect" &&
      node.arguments[1]?.value === plan.assertion
    )
      assertions.push(node.arguments[0]);
  });
  if (assertions.length !== 1) return false;

  const results = Object.entries(plan.resultFields).map(([field, projection]) => {
    const result = resultSource(objectField(assertions[0], field), locals);
    return result?.fields.length === 1 && result.fields[0] === projection ? result.call : undefined;
  });
  const [attempt] = results;
  if (
    !attempt ||
    results.some((call) => call !== attempt) ||
    memberPath(attempt.callee) !== plan.entry
  )
    return false;
  if (!plan.rpcMethod) return unwrap(attempt.arguments[0])?.value === plan.operation;
  if (memberPath(attempt.arguments[0]) !== plan.rpcMethod) return false;
  const action = unwrap(objectField(attempt.arguments[1], "operation"));
  if (action?.type !== "Identifier") return action?.value === plan.operation;
  return !locals.has(action.name) && caseValues.get(action.name) === plan.operation;
}
