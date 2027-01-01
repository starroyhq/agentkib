import { readFileSync } from "node:fs";
import {
  backendTransitionFiles,
  callName,
  importedNames,
  parseSync,
  property,
  readBackendTransitionFile,
  unwrap,
  walk,
} from "./transition-write-port-inventory.mjs";

const adapter = "agents/antigravity/antigravity-acp.ts";
const frameWriter = "agents/acp/frame-write.ts";
const root = "orchestration-service.ts";
const restartActions = "agents/antigravity/acp-restart-actions.ts";
const lifecycle = "agents/antigravity/acp-process-lifecycle.ts";
const readProviderDeclarations = () =>
  readFileSync(
    new URL("../../../../packages/runtime-protocol/src/session-providers.ts", import.meta.url),
    "utf8",
  );

const expectedProviderRoutes = [
  "antigravity:agy-close",
  "antigravity:agy-resume",
  "antigravity:agy-restore",
  "claude-code:existing-managed-restart",
  "codex:existing-managed-restart",
  "devin:devin-cancel",
];
const restartSteps = {
  antigravity: ["agy-close", "agy-resume", "agy-restore"],
  "claude-code": ["existing-managed-restart"],
  codex: ["existing-managed-restart"],
  devin: ["devin-cancel"],
};
const owners = new Map([
  ["issueDelegatedAcpRestart", [[root, "restart"]]],
  [
    "finishDelegatedAcpRestart",
    [
      [root, "restart"],
      ["agents/antigravity/worker-restart.ts", "restartSharedAntigravityWorker"],
      ["agents/devin/session-provider.ts", "executeControl"],
    ],
  ],
  [
    "bindAcpRestart",
    [
      [restartActions, "bindSharedRestartActions"],
      [adapter, "cancelForRestart"],
    ],
  ],
  [
    "acpRestartWrite",
    ["cancel", "closeSession", "attach", "request", "write"].map((owner) => [adapter, owner]),
  ],
  ["sealAcpRestartFrame", [[adapter, "write"]]],
  ["acknowledgeAcpRestartClose", [[adapter, "event"]]],
  ["acknowledgeAcpRestartResume", [[adapter, "event"]]],
  ["consumeAcpRestartFrame", [[frameWriter, "createAcpFrameWriter"]]],
  ["createAcpFrameWriter", [[adapter, "constructor"]]],
  ["bindSharedRestartActions", [[adapter, "bindSharedRestart"]]],
  ["spawnVerifiedAcp", [[adapter, "spawn"]]],
]);
const requiredCounts = new Map([
  ["issueDelegatedAcpRestart", 1],
  ["finishDelegatedAcpRestart", 4],
  ["bindAcpRestart", 2],
  ["sealAcpRestartFrame", 1],
  ["acpRestartWrite", 5],
  ["acknowledgeAcpRestartClose", 1],
  ["consumeAcpRestartFrame", 1],
  ["acknowledgeAcpRestartResume", 1],
  ["createAcpFrameWriter", 1],
  ["bindSharedRestartActions", 1],
  ["spawnVerifiedAcp", 1],
]);
const narrowedSpawnObserver =
  '{ pid: child.pid, isAlive: () => child.exitCode === null && child.signalCode === null, onExit: (listener) => { child.once("exit", listener); }, }';

function parse(file, source) {
  const { program, errors } = parseSync(file, source);
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  return program;
}

function propertyName(node) {
  return node?.key?.name ?? node?.key?.value;
}

function enclosingOwner(ancestors) {
  for (const node of ancestors.toReversed()) {
    if (node.type === "MethodDefinition") return propertyName(node);
    if (node.type === "FunctionDeclaration") return node.id?.name;
    if (
      (node.type === "Property" || node.type === "PropertyDefinition") &&
      /Function/u.test(node.value?.type ?? "")
    )
      return propertyName(node);
  }
}

function providerRestartRoutes(source) {
  const program = parse("session-providers.ts", source);
  const declaration = program.body
    .flatMap((node) => node.declarations ?? [])
    .find((node) => node.id?.name === "PROVIDERS");
  const providers = unwrap(declaration?.init);
  if (providers?.type !== "ObjectExpression")
    throw new Error("expected the runtime Provider declaration table");
  return providers.properties
    .flatMap((provider) => {
      const actions = provider.value?.properties?.find(
        (node) => propertyName(node) === "projectAgentWorkerActions",
      );
      if (!actions?.value?.elements?.some((action) => action.value === "restart")) return [];
      const host = propertyName(provider);
      return (Object.hasOwn(restartSteps, host) ? restartSteps[host] : ["unclassified"]).map(
        (step) => `${host}:${step}`,
      );
    })
    .sort();
}

function verifyPhysicalFrameSink(program, code) {
  const errors = [];
  let primitive = 0;
  let restartWrite = 0;
  let genericWrite = 0;
  let portWriter = 0;
  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (
      node.type === "Identifier" &&
      node.name === "write" &&
      !(
        (parent?.type === "VariableDeclarator" && parent.id === node) ||
        (parent?.type === "MemberExpression" && parent.property === node) ||
        (parent?.type === "CallExpression" &&
          (parent.callee === node ||
            (code(unwrap(parent.callee)) === "createEffectPort" && parent.arguments[1] === node)))
      )
    )
      errors.push("raw ACP writer callback escape");
    if (node.type !== "CallExpression") return;
    const callee = unwrap(node.callee);
    if (code(callee) === "writer.write") {
      primitive++;
      const owner = ancestors.findLast((scope) => scope.type === "VariableDeclarator");
      if (
        owner?.id?.name !== "write" ||
        enclosingOwner(ancestors) !== "createAcpFrameWriter" ||
        code(node) !== "writer.write(input.bytes, input.acknowledge)"
      )
        errors.push("physical write outside the bound ACP writer");
    }
    if (code(callee) === "createEffectPort" && code(node.arguments[1]) === "write") portWriter++;
    if (code(callee) === "port.enter" && code(node.arguments[0]) === "ticket") {
      const guard = ancestors.findLast((scope) => scope.type === "IfStatement");
      const steps = guard?.consequent?.body ?? [];
      if (
        code(guard?.test) !== "Buffer.isBuffer(frame)" ||
        code(steps[0]?.expression?.right?.callee) !== "port.seal" ||
        code(steps[0]?.expression?.left) !== "ticket" ||
        !code(steps[0])?.includes("source ? [source, authorize] : [authorize]")
      )
        errors.push("ordinary ACP frame escapes its sealed port");
      genericWrite++;
    }
    if (code(callee) !== "write") return;
    restartWrite++;
    const guard = ancestors.findLast((scope) => scope.type === "IfStatement");
    const statements = guard?.alternate?.body ?? [];
    if (
      code(guard?.test) !== "Buffer.isBuffer(frame)" ||
      code(statements[0]) !==
        "const encoded = consumeAcpRestartFrame(frame.transport, frame.ticket, authorize);" ||
      code(statements[1]) !== "restartEntered = true;" ||
      code(node) !== "write({ bytes: encoded, acknowledge, entered }, true)" ||
      statements[2]?.expression !== node
    )
      errors.push("restart write does not immediately follow its frame consumption");
  });
  if (primitive !== 1) errors.push(`ACP physical writes: ${primitive}`);
  if (restartWrite !== 1 || genericWrite !== 1 || portWriter !== 1)
    errors.push("ACP write branches or port binding");
  return errors;
}

function importsExact(program, source, name) {
  const imports = program.body.filter(
    (node) =>
      node.type === "ImportDeclaration" &&
      node.source.value === source &&
      node.specifiers.some(
        ({ type, imported, local }) =>
          type === "ImportSpecifier" && imported.name === name && local.name === name,
      ),
  );
  let shadow = false;
  let calls = 0;
  walk(program, (node, ancestors) => {
    if (node.type !== "Identifier" || node.name !== name) return;
    const parent = ancestors.at(-1);
    if (parent?.type === "ImportSpecifier" || parent?.type === "TSTypeQuery") return;
    if (parent?.type === "CallExpression" && parent.callee === node) calls++;
    else shadow = true;
  });
  return imports.length === 1 && calls === 1 && !shadow;
}

export function verifyAntigravityFrameHandoff(adapterSource, writerSource) {
  if (typeof adapterSource !== "string" || typeof writerSource !== "string")
    return ["missing ACP adapter or physical writer"];
  const adapterProgram = parse(adapter, adapterSource);
  const writerProgram = parse(frameWriter, writerSource);
  const normalize = (source) => (node) =>
    node ? source.slice(node.start, node.end).replace(/\s+/gu, " ").trim() : null;
  const code = normalize(adapterSource);
  const errors = verifyPhysicalFrameSink(writerProgram, normalize(writerSource));
  let writerParameter = 0;
  walk(writerProgram, (node, ancestors) => {
    if (node.type !== "Identifier" || node.name !== "writer") return;
    const parent = ancestors.at(-1);
    if (
      parent?.type === "FunctionDeclaration" &&
      parent.id?.name === "createAcpFrameWriter" &&
      parent.params[0] === node
    ) {
      writerParameter++;
    } else if (parent?.type !== "MemberExpression" || parent.object !== node) {
      errors.push("physical ACP writer is rebound outside its factory parameter");
    }
  });
  if (writerParameter !== 1) errors.push("missing physical ACP writer parameter");
  if (
    !importsExact(adapterProgram, "../acp/frame-write", "createAcpFrameWriter") ||
    !importsExact(writerProgram, "../../managed/effect-port", "createEffectPort") ||
    !importsExact(writerProgram, "../../managed/effect-handoff", "consumeAcpRestartFrame")
  )
    errors.push("ACP handoff imports do not bind the registered writer and permit consumers");

  let assignment = 0;
  let delegate = 0;
  walk(adapterProgram, (node, ancestors) => {
    if (node.type !== "MemberExpression" || code(node) !== "this.#writeFrame") return;
    const parent = ancestors.at(-1);
    const method = ancestors.findLast((owner) => owner.type === "MethodDefinition");
    const owner = ancestors.findLast((item) => item.type === "ClassDeclaration");
    if (owner?.id?.name === "AntigravityAcp") {
      if (
        method?.kind === "constructor" &&
        method.value.params[1]?.name === "writer" &&
        parent?.type === "AssignmentExpression" &&
        parent.left === node &&
        parent.operator === "=" &&
        code(parent.right) === "createAcpFrameWriter(writer)"
      ) {
        assignment++;
        return;
      }
      if (
        propertyName(method) === "write" &&
        method?.key?.type === "PrivateIdentifier" &&
        parent?.type === "CallExpression" &&
        parent.callee === node &&
        ancestors.at(-2)?.type === "AwaitExpression" &&
        parent.arguments.length === 9 &&
        ["frame", "remaining"].every((arg, index) => code(parent.arguments[index]) === arg) &&
        ["authorize", "trace", "authority", "entered"].every(
          (arg, index) => code(parent.arguments[index + 5]) === arg,
        )
      ) {
        delegate++;
        return;
      }
    }
    errors.push("ACP adapter write delegate is used outside the bound constructor or write step");
  });
  if (assignment !== 1 || delegate !== 1)
    errors.push("ACP adapter requires one private writer binding and one await of that binding");
  return errors;
}

export function auditAcpRestartBoundary({
  files = backendTransitionFiles(),
  read = readBackendTransitionFile,
  providers = readProviderDeclarations(),
} = {}) {
  const actualProviders = providerRestartRoutes(providers);
  const undeclaredRoutes = actualProviders.filter(
    (route) => !expectedProviderRoutes.includes(route),
  );
  const missingRoutes = expectedProviderRoutes.filter((route) => !actualProviders.includes(route));
  const misplaced = [];
  const counts = new Map();
  let privateWriter = 0;
  let childObservation = 0;
  let observationPayload = 0;
  let ingressPipe = 0;
  for (const file of files) {
    const source = read(file);
    if (
      file !== adapter &&
      file !== frameWriter &&
      file !== lifecycle &&
      file !== "agents/antigravity/shared-process.ts" &&
      file !== "agents/devin/devin-managed-runner.ts" &&
      !/effect-handoff|writeAcpFrame|AntigravityAcp|spawnVerifiedAcp/u.test(source)
    )
      continue;
    const program = parse(file, source);
    const imports = importedNames(program);
    const code = (node) =>
      node ? source.slice(node.start, node.end).replace(/\s+/gu, " ").trim() : null;
    if (file === frameWriter) misplaced.push(...verifyPhysicalFrameSink(program, code));
    walk(program, (node, ancestors) => {
      const owner = enclosingOwner(ancestors);
      if (node.type === "Identifier" && owners.has(imports.get(node.name))) {
        const parent = ancestors.at(-1);
        if (
          !(
            parent?.type === "ImportSpecifier" ||
            parent?.type === "TSTypeQuery" ||
            (parent?.type === "CallExpression" && parent.callee === node)
          )
        )
          misplaced.push(`${file}#${owner}: escaped ACP capability ${imports.get(node.name)}`);
      }
      if (
        node.type === "ImportDeclaration" ||
        node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration"
      ) {
        for (const specifier of node.specifiers ?? []) {
          const name = specifier.imported?.name ?? specifier.local?.name;
          const expected = owners.get(name);
          if (
            expected &&
            (!expected.some(([path]) => path === file) || node.type !== "ImportDeclaration")
          )
            misplaced.push(`${file}: capability import or export ${name}`);
        }
        if (
          /\/(?:effect-handoff|frame-write|native-launch)$/u.test(node.source?.value ?? "") &&
          (node.type === "ExportAllDeclaration" ||
            node.specifiers?.some((specifier) => specifier.type === "ImportNamespaceSpecifier"))
        )
          misplaced.push(`${file}: unrestricted capability import or export`);
      }
      if (node.type === "CallExpression") {
        const name = imports.get(callName(node)) ?? callName(node);
        const expected = owners.get(name);
        if (expected) {
          counts.set(name, (counts.get(name) ?? 0) + 1);
          if (!expected.some(([path, scope]) => path === file && scope === owner))
            misplaced.push(`${file}#${owner}: ${name}`);
        }
        if (name === "acpRestartWrite" && code(node.arguments[0]) !== "route")
          misplaced.push(`${file}#${owner}: ACP write route is not original`);
        if (name === "sealAcpRestartFrame") {
          const guard = ancestors.findLast((parent) => parent.type === "IfStatement");
          const assignment = ancestors.findLast((parent) => parent.type === "AssignmentExpression");
          if (
            code(guard?.test) !== "restart" ||
            code(assignment?.left) !== "frame" ||
            propertyName(ancestors.at(-1)) !== "ticket"
          )
            misplaced.push(`${file}#${owner}: sealed frame detached from the licensed branch`);
        }
        if (file === adapter && name === "onSpawn") {
          if (owner === "spawn" && code(node.arguments[1]) === "client.#process.observe()")
            childObservation++;
          else misplaced.push(`${file}#${owner}: non-observational ACP process exposure`);
        }
        if (
          (file === adapter &&
            ["cancelForRestart", "bindSharedRestart"].includes(owner) &&
            ["cancel", "closeSession", "resumeSession"].includes(name) &&
            !code(unwrap(node.callee)).startsWith("this.#")) ||
          (file === "agents/antigravity/shared-process.ts" &&
            owner === "restart" &&
            ["closeSession", "resumeSession", "cancel"].includes(name)) ||
          (file === "agents/devin/devin-managed-runner.ts" &&
            owner === "restartForWorker" &&
            ["stop", "cancel"].includes(name))
        )
          misplaced.push(`${file}#${owner}: unbound ACP ${name}`);
      }
      if (file === lifecycle) {
        if (
          node.type === "MethodDefinition" &&
          !["constructor", "pid", "watch", "observe", "stop"].includes(propertyName(node))
        )
          misplaced.push(`${file}: unregistered raw-process method ${propertyName(node)}`);
        if (
          node.type === "ReturnStatement" &&
          owner === "observe" &&
          code(node.argument) === narrowedSpawnObserver
        )
          observationPayload++;
      }

      if (
        node.type === "NewExpression" &&
        (imports.get(node.callee?.name) ?? node.callee?.name) === "AntigravityAcp"
      ) {
        if (file === adapter && owner === "spawn" && code(node.arguments[1]) === "child.stdin!")
          ingressPipe++;
        else misplaced.push(`${file}#${owner}: unowned ACP construction`);
      }
      if (file !== adapter) return;
      if (
        node.type === "PropertyDefinition" &&
        node.key?.type === "PrivateIdentifier" &&
        propertyName(node) === "writer"
      )
        privateWriter++;
      if (
        (node.type === "MethodDefinition" ||
          node.type === "PropertyDefinition" ||
          node.type === "TSParameterProperty") &&
        (propertyName(node) === "writer" || node.parameter?.name === "writer") &&
        node.key?.type !== "PrivateIdentifier"
      )
        misplaced.push(`${file}: exposed ACP writer`);
      if (node.type !== "MemberExpression") return;
      if (code(node) === "child.stdin" && ancestors.at(-2)?.type !== "NewExpression")
        misplaced.push(`${file}#${owner}: escaped process stdin`);
      if (code(node) !== "this.#writer") return;
      const parent = ancestors.at(-1);
      const member = parent?.type === "MemberExpression" ? property(parent) : undefined;
      if (
        !(
          (owner === "constructor" &&
            parent?.type === "AssignmentExpression" &&
            parent.left === node &&
            code(parent.right) === "writer") ||
          (owner === "transportOpen" && ["destroyed", "writableEnded"].includes(member)) ||
          (owner === "shutdown" && member === "destroy") ||
          (owner === "write" &&
            parent?.type === "CallExpression" &&
            callName(parent) === "writeAcpFrame" &&
            parent.arguments[0] === node)
        )
      )
        misplaced.push(`${file}#${owner}: raw ACP writer escape`);
    });
  }
  const missingOwners = [...requiredCounts]
    .filter(([name, count]) => counts.get(name) !== count)
    .map(([name]) => name);
  if (childObservation !== 1 || observationPayload !== 1)
    missingOwners.push("one narrow ACP process observation");
  if (privateWriter !== 1) missingOwners.push("private ACP writer");
  if (ingressPipe !== 1) missingOwners.push("one ACP process owns stdin");
  return { undeclaredRoutes, missingRoutes, misplaced, missingOwners };
}
