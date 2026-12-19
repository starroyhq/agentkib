import { isDeepStrictEqual } from "node:util";

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertRefsResolve(node, path, definitions) {
  if (Array.isArray(node)) {
    for (const [index, item] of node.entries()) {
      assertRefsResolve(item, `${path}[${index}]`, definitions);
    }
    return;
  }
  if (!isRecord(node)) return;

  const activeDefinitions = isRecord(node.$defs) ? node.$defs : definitions;
  if (Object.hasOwn(node, "$ref")) {
    const ref = node.$ref;
    if (typeof ref !== "string" || !ref.startsWith("#/$defs/")) {
      throw new Error(`Unsupported JSON Schema $ref ${JSON.stringify(ref)} at ${path}.`);
    }
    const name = ref.slice("#/$defs/".length);
    if (!name || !activeDefinitions || !Object.hasOwn(activeDefinitions, name)) {
      throw new Error(`Dangling JSON Schema $ref ${ref} at ${path}.`);
    }
  }

  for (const [key, value] of Object.entries(node)) {
    assertRefsResolve(value, `${path}.${key}`, activeDefinitions);
  }
}

export function checkContractSchemaRefs(contract) {
  assertRefsResolve(contract, "remote-contract", undefined);

  const standaloneSchemas = [
    ["projectAgentTeamTemplate", contract.projectAgentTeamTemplate],
    ["userTodos.schema", contract.userTodos?.schema],
    ["workerDispatch.schema", contract.workerDispatch?.schema],
    ["workerReport.schema", contract.workerReport?.schema],
    ["sentAttachment.schema", contract.sentAttachment?.schema],
    ["sessionState.schema", contract.sessionState?.schema],
    ["conversationBlockIdentity.schema", contract.conversationBlockIdentity?.schema],
    ["sendQueue.requestFields", contract.sendQueue?.requestFields],
    ["sendQueue.queuedAck", contract.sendQueue?.queuedAck],
    ["sendScope.requestFields", contract.sendScope?.requestFields],
    ["sendScope.schema", contract.sendScope?.schema],
  ];
  for (const [label, schema] of standaloneSchemas) {
    if (schema !== undefined) assertRefsResolve(schema, label, undefined);
  }

  const sendScopeDef = contract.sendScope?.requestFields?.$defs?.SendScope;
  if (!isDeepStrictEqual(sendScopeDef, contract.sendScope?.schema)) {
    throw new Error("sendScope.requestFields.$defs.SendScope must match sendScope.schema.");
  }
}
