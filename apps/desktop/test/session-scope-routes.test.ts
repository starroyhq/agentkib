// @vitest-environment node
import { readFileSync } from "node:fs";
import {
  REMOTE_MANAGED_ACTION_OPERATIONS,
  REMOTE_WORKER_ROLE_CONTRACT,
  RUNTIME_METHODS,
} from "@agentkib/runtime-protocol";
import { parseAst } from "vite";
import { expect, it } from "vitest";
import { sessionResultProjectors } from "../../../packages/backend/src/session-provider";
import {
  requireHostSessionMethod,
  type HostSessionRequest,
} from "../../../packages/backend/src/sessions/routing";
import { sessionScopeTarget } from "../../../packages/backend/src/sessions/session-scope";

type Node = {
  type: string;
  name?: string;
  value?: unknown;
  operator?: string;
  id?: Node;
  key?: Node;
  object?: Node;
  property?: Node;
  left?: Node;
  right?: Node;
  discriminant?: Node;
  test?: Node;
  callee?: Node;
  arguments?: Node[];
  elements?: Node[];
  cases?: Node[];
};

function* syntax(value: unknown): Generator<Node> {
  if (!value || typeof value !== "object") return;
  if ("type" in value && typeof value.type === "string") yield value as Node;
  for (const child of Object.values(value)) yield* syntax(child);
}

function backendSyntax(file: string) {
  const path = new URL(`../../../packages/backend/src/${file}`, import.meta.url);
  return syntax(parseAst(readFileSync(path, "utf8"), { lang: "ts" }, file));
}

function literal(node: Node | undefined): string | undefined {
  return node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
}

function selectsOperation(node: Node | undefined): boolean {
  return (
    (node?.type === "Identifier" && node.name === "operation") ||
    (node?.type === "MemberExpression" && node.property?.name === "operation") ||
    (node?.type === "CallExpression" &&
      node.callee?.name === "String" &&
      selectsOperation(node.arguments?.[0]))
  );
}

function* operationSelectors(source: unknown): Generator<string> {
  for (const node of syntax(source)) {
    if (node.type === "BinaryExpression" && node.operator === "===") {
      const operation = selectsOperation(node.left)
        ? literal(node.right)
        : selectsOperation(node.right)
          ? literal(node.left)
          : undefined;
      if (operation) yield operation;
    }
    if (
      node.type === "CallExpression" &&
      node.callee?.property?.name === "includes" &&
      selectsOperation(node.arguments?.[0])
    )
      for (const option of node.callee.object?.elements ?? []) {
        const operation = literal(option);
        if (operation) yield operation;
      }
    if (node.type === "SwitchStatement" && selectsOperation(node.discriminant))
      for (const branch of node.cases ?? []) {
        const operation = literal(branch.test);
        if (operation) yield operation;
        if (
          branch.test?.object?.name === "REMOTE_WORKER_ROLE_CONTRACT" &&
          branch.test.property?.name === "controlOperation"
        )
          yield REMOTE_WORKER_ROLE_CONTRACT.controlOperation;
      }
  }
}

function* routedOperations(): Generator<string> {
  yield* Object.keys(sessionResultProjectors);
  yield* REMOTE_MANAGED_ACTION_OPERATIONS;

  // These methods branch on the actual HostSessionRequest.
  const owners = new Set([
    "requestHostSession",
    "requestCodexSession",
    "requestWebSession",
    "requestClaudeHost",
    "executeLeadRequest",
  ]);
  for (const node of backendSyntax("index.ts"))
    if (node.type === "MethodDefinition" && owners.has(node.key?.name ?? ""))
      yield* operationSelectors(node.value);

  for (const node of backendSyntax("sessions/routing.ts"))
    if (["isScopedSessionRead", "isWebSessionViewRead"].includes(node.id?.name ?? ""))
      yield* operationSelectors(node);

  // Include the web reader's schema and each Provider's dispatch table.
  for (const node of backendSyntax("web-read.ts"))
    if (
      node.type === "Property" &&
      node.key?.name === "operation" &&
      (node.value as Node | undefined)?.callee?.property?.name === "literal"
    ) {
      const operation = literal((node.value as Node).arguments?.[0]);
      if (operation) yield operation;
    }
  for (const file of [
    "agents/claude/claude-managed-read.ts",
    "agents/claude/claude-bridge.ts",
    "agents/dsh/dsh-bridge.ts",
  ])
    for (const node of backendSyntax(file))
      if (node.type === "PropertyDefinition" && node.key?.name === "sessionOperations")
        for (const entry of (node.value as Node).arguments?.[0]?.elements ?? []) {
          const operation = literal(entry.elements?.[0]);
          if (operation) yield operation;
        }
}

const unscopedMultiTarget = [
  "approval-audit-list",
  "assignment-reply-scope",
  "lead-assignment-options",
  "lead-assign-workers",
  "lead-designate",
  "lead-pause",
  "lead-release",
  "lead-resume",
  "lead-status",
  "lead-update",
  "lead-worker-remove",
  "lead-worker-stop",
  "lead-worker-continue",
  REMOTE_WORKER_ROLE_CONTRACT.controlOperation,
  "notification-lead-report-wait",
  "notification-worker-status",
  "user-todo",
  "schedule-invalidate",
  "schedule-list",
];
const unscopedMachine = [
  "background-tasks",
  "bridge-auto-connect",
  "bridge-challenge",
  "bridge-disconnect",
  "bridge-plugin-auto-update",
  "bridge-plugin-reload",
  "bridge-plugin-retry",
  "bridge-plugin-status",
  "bridge-status",
  "codex-follow-desktop",
  "devin-options",
  "dsh-bridge-status",
  "dsh-options",
  "usage-limit-auto-continue",
];
const workspaceOperations = new Map<string, Partial<HostSessionRequest>>([
  ["create", {}],
  ["provider-create", {}],
  ["dsh-create", {}],
  ["devin-create", {}],
  ["diff", {}],
  ["provider-workspace-resources", {}],
  ["workspace-resources", { target: "claude-code" }],
  ["provider-options", { request: { agent: "claude-code" } }],
  ["options", { target: "claude-code" }],
  ["devin-terminal", { request: { action: "trust" } }],
]);

it("allows explicit Codex Desktop follow only through the unscoped local host route", () => {
  const operation = "codex-follow-desktop";
  const host = { request: { operation, sessionId: "session" } };
  const { sessionRequest, webRequest } = RUNTIME_METHODS;
  expect(() => requireHostSessionMethod(webRequest, operation, host)).toThrow("Method not found");
  expect(() => requireHostSessionMethod(sessionRequest, operation)).toThrow("Method not found");
  expect(() =>
    requireHostSessionMethod(sessionRequest, operation, {
      ...host,
      restrictCodexNativePolicy: true,
    }),
  ).toThrow("Method not found");
  expect(() => requireHostSessionMethod(sessionRequest, operation, host)).not.toThrow();
});

it("classifies the operations on the typed, host and provider routes by their actual target", () => {
  const operations = new Set(routedOperations());
  const expectedUnscoped = new Set([...unscopedMultiTarget, ...unscopedMachine]);
  for (const operation of [...expectedUnscoped, ...workspaceOperations.keys()])
    expect(operations.has(operation), operation).toBe(true);

  for (const operation of operations) {
    // Catalog is authorized and projected by runScopedSession's separate catalog branch.
    if (operation === "catalog") continue;
    const workspace = workspaceOperations.get(operation);
    const host: HostSessionRequest = {
      ...workspace,
      request: {
        operation,
        ...(workspace
          ? { workspaceId: "workspace", ...workspace.request }
          : {
              sessionId: "session",
              ...(operation === "provider-validate-control" && { call: { sessionId: "session" } }),
            }),
      },
    };
    if (expectedUnscoped.has(operation)) {
      expect(() => sessionScopeTarget(host), operation).toThrow();
      continue;
    }
    expect(() => sessionScopeTarget(host), operation).not.toThrow();
    expect(sessionScopeTarget(host), operation).toMatchObject(
      workspace ? { workspaceId: "workspace" } : { sessionId: "session" },
    );
  }
});
