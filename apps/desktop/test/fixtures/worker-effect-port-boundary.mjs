import {
  backendTransitionFiles,
  importedNames,
  parseSync,
  property,
  readBackendTransitionFile,
  unwrap,
  walk,
} from "./transition-write-port-inventory.mjs";

const portModule = "managed/effect-port.ts";

// Transport-specific audits account for the receiver and writer arguments independently.
export const effectPortOwnerFiles = [
  ["agents/acp/frame-write.ts", "port"],
  ["agents/claude/claude-bridge-input-receipts.ts", "port"],
  ["agents/claude/claude-send-trace.ts", "port"],
  ["agents/codex/codex-app-server.ts", "this.#frames"],
  ["agents/codex/codex-follower-connection.ts", "this.#frames"],
  ["agents/dsh/dsh-command-delivery.ts", "port"],
  ["agents/dsh/dsh-idle-admission.ts", "port"],
  ["native-process.ts", "port"],
];

function auditConsumption(program, code) {
  let count = 0;
  let valid = false;
  walk(program, (node) => {
    if (node.type !== "Property" || node.key.name !== "enter") return;
    count++;
    const body = node.value.body?.body ?? [];
    const [capture, pending, checking, guard, entered, write] = body;
    valid =
      !node.value.async &&
      body.length === 6 &&
      code(capture) === "const step = reservations.get(ticket);" &&
      code(pending?.test) === '!step || step.state !== "pending"' &&
      pending?.consequent?.type === "ThrowStatement" &&
      code(checking) === 'step.state = "checking";' &&
      guard?.block?.body.length === 1 &&
      code(guard.block.body[0]) === "assertEffectSources(step.checks);" &&
      code(guard?.handler?.body?.body[0]) === 'step.state = "retired";' &&
      guard?.handler?.body?.body[1]?.type === "ThrowStatement" &&
      code(entered) === 'step.state = "entered";' &&
      code(write) === "return write(step.input);";
  });
  return count === 1 && valid;
}

export function auditWorkerEffectPortOwners({
  files = backendTransitionFiles(),
  read = readBackendTransitionFile,
} = {}) {
  const owners = new Map(effectPortOwnerFiles);
  const missing = new Set([...owners.keys(), portModule]);
  const extra = [];
  const incomplete = [];
  for (const file of files) {
    const source = read(file);
    const receiver = owners.get(file);
    if (!receiver && file !== portModule && !source.includes("effect-port")) continue;
    missing.delete(file);
    const { program, errors } = parseSync(file, source);
    if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
    const code = (node) => node && source.slice(node.start, node.end).replace(/\s+/gu, " ").trim();
    if (file === portModule) {
      if (!auditConsumption(program, code)) incomplete.push(`${file}: synchronous ticket entry`);
      continue;
    }
    const imports = importedNames(program);
    let created = 0;
    let sealed = 0;
    let entered = 0;
    walk(program, (node, ancestors) => {
      const parent = ancestors.at(-1);
      if (node.type === "Identifier" && imports.get(node.name) === "createEffectPort") {
        if (
          parent?.type !== "ImportSpecifier" &&
          !(parent?.type === "CallExpression" && unwrap(parent.callee) === node)
        )
          extra.push(`${file}: write port factory escapes its owner`);
      }
      if (
        /^(?:ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration)$/u.test(node.type) &&
        node.source?.value.endsWith("/effect-port") &&
        (node.type !== "ImportDeclaration" ||
          node.specifiers.some((specifier) => specifier.type === "ImportNamespaceSpecifier"))
      )
        extra.push(`${file}: unrestricted write port import or export`);
      if (node.type !== "CallExpression") return;
      const callee = unwrap(node.callee);
      if (imports.get(callee?.name) === "createEffectPort") {
        if (!receiver) extra.push(`${file}: unregistered write port owner`);
        created++;
      }
      if (receiver && code(callee?.object) === receiver) {
        if (property(callee) === "seal") sealed++;
        if (property(callee) === "enter") entered++;
      }
    });
    if (receiver && (created !== 1 || sealed !== 1 || entered !== 1))
      incomplete.push(`${file}: expected one constructor, seal and entry`);
  }
  return { extra, missing: [...missing], incomplete };
}

// The Provider declarations and this treatment table have independent owners. An added
// action needs a disposition even when it would enter an existing shared physical port.
const actionPorts = {
  codex: {
    send: "app-server/follower",
    queue: "serial-queue/owner-wait",
    steer: "app-server/follower",
    stop: "app-server/follower",
    restart: "app-server",
  },
  "claude-code": {
    send: "stdin/terminal-poll",
    queue: "managed-scheduler/terminal-poll",
    steer: "stdin/terminal-poll",
    stop: "stdin/process/terminal-poll",
    restart: "process",
  },
  "deepseek-harness": {
    send: "command-poll",
    queue: "command/idle-prompt-poll",
    steer: "command-poll",
    stop: "command-poll",
  },
  devin: {
    send: "acp-prompt",
    queue: "serial-queue/acp-prompt",
    stop: "acp-cancel",
    restart: "acp-restart-cancel",
  },
  antigravity: {
    send: "acp-prompt",
    queue: "serial-queue/acp-prompt",
    stop: "acp-cancel",
    restart: "acp-restart-close/resume/configure",
  },
};

export function auditDeclaredWorkerActions(source) {
  const file = "session-providers.ts";
  const { program, errors } = parseSync(file, source);
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  const name = ({ key }) => key?.name ?? key?.value;
  const declarations = program.body
    .flatMap((node) => node.declarations ?? [])
    .find((node) => node.id?.name === "PROVIDERS");
  const providers = unwrap(declarations?.init);
  if (providers?.type !== "ObjectExpression")
    throw new Error("expected the runtime Provider declaration table");
  const actual = providers.properties.flatMap((provider) => {
    const actions = provider.value?.properties?.find(
      (node) => name(node) === "projectAgentWorkerActions",
    );
    return (actions?.value?.elements ?? []).map((action) => `${name(provider)}:${action.value}`);
  });
  const expected = Object.entries(actionPorts).flatMap(([host, actions]) =>
    Object.keys(actions).map((action) => `${host}:${action}`),
  );
  return {
    actual,
    extra: actual.filter((key, index) => !expected.includes(key) || actual.indexOf(key) !== index),
    missing: expected.filter((key) => !actual.includes(key)),
  };
}
