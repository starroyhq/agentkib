import { createHash } from "node:crypto";
import { projectManagedModels, type ManagedModelOption } from "./codex-managed-models";
import { REMOTE_ERROR_CODES, type ModelAvailability } from "@agentkib/runtime-protocol";
import { CodexAppServerError, type CodexAppServerSession } from "./codex-app-server";
import {
  captureCodexSendAccountGeneration,
  CODEX_ACCOUNT_READ,
  CODEX_ACCOUNT_READ_PARAMS,
} from "./codex-send-auth";

type RecordValue = Record<string, unknown>;

export type CodexAccountModelAccess = {
  /** Stable, non-sensitive identity for the in-memory catalog scope. */
  scopeKey: string;
  verified: boolean;
  cacheable: boolean;
  /** Undefined means the account response did not publish a model allow-list. */
  accessibleModels?: ReadonlySet<string>;
};

function record(value: unknown): RecordValue | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
}

function modelId(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  const row = record(value);
  for (const key of ["id", "model", "modelId", "model_id"]) {
    const candidate = row?.[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
}

function modelList(value: unknown): Set<string> | undefined {
  if (!Array.isArray(value)) return;
  const ids = value.flatMap((entry) => {
    const id = modelId(entry);
    return id ? [id] : [];
  });
  return new Set(ids);
}

function accountIdentity(value: RecordValue): RecordValue {
  const account = record(value.account);
  return account ?? value;
}

/**
 * Parse the account-scoped model evidence when a Codex app-server supplies it.
 * The identity digest is intentionally opaque and never crosses the protocol boundary.
 */
export function projectCodexAccountModelAccess(value: unknown): CodexAccountModelAccess {
  const response = record(value) ?? {};
  const identity = accountIdentity(response);
  const candidates = [
    identity.accessibleModels,
    identity.accessible_models,
    identity.modelCatalog,
    identity.model_catalog,
    response.accessibleModels,
    response.accessible_models,
    response.modelCatalog,
    response.model_catalog,
  ];
  const published = candidates.find((candidate) => Array.isArray(candidate));
  const accessibleModels = modelList(published);
  const scopeSource = {
    type: identity.type,
    id: identity.id ?? identity.accountId ?? identity.account_id,
    email: identity.email,
    planType: identity.planType,
    workspace: response.workspaceRouting,
    models: accessibleModels ? [...accessibleModels].sort() : undefined,
  };
  const scopeKey = createHash("sha256").update(JSON.stringify(scopeSource)).digest("hex");
  // Some servers identify the login without supplying model membership.
  const account = record(response.account);
  const verified =
    (typeof account?.type === "string" && account.type.length > 0) ||
    (response.account === null && response.requiresOpenaiAuth === false);
  const cacheable =
    verified &&
    (accessibleModels !== undefined ||
      [scopeSource.id, scopeSource.email].some(
        (value) => typeof value === "string" && value.length > 0,
      ));
  return { scopeKey, verified, cacheable, ...(accessibleModels ? { accessibleModels } : {}) };
}

export function filterCodexModelsByAccount(
  models: ManagedModelOption[],
  access: CodexAccountModelAccess,
): ManagedModelOption[] {
  if (!access.verified)
    return models.map((model) => ({
      ...model,
      isDefault: false,
      availability: { available: false, reason: "model-unverified" } as ModelAvailability,
    }));
  const allowed = access.accessibleModels;
  return allowed ? models.filter((model) => allowed.has(model.id)) : models;
}

export async function readCodexAccountModels(session: CodexAppServerSession) {
  const { access, assertCurrent } = await readCodexModelAccount(session);
  const models = filterCodexModelsByAccount(
    projectManagedModels(await session.request("model/list", { limit: 100 })),
    access,
  );
  assertCurrent();
  return { models, assertCurrent };
}

export async function readCodexModelAccount(session: CodexAppServerSession) {
  const sameAccount = captureCodexSendAccountGeneration(session);
  const assertCurrent = () => {
    if (!session.connected || !sameAccount()) throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
  };
  const access = projectCodexAccountModelAccess(
    await session.request(CODEX_ACCOUNT_READ, CODEX_ACCOUNT_READ_PARAMS),
  );
  assertCurrent();
  return { access, assertCurrent };
}

export function isCodexAccountModelRejection(error: unknown): boolean {
  return (
    error instanceof CodexAppServerError &&
    (record(error.data)?.code === "model_not_in_accessible_catalog" ||
      /\bmodel_not_in_accessible_catalog\b/i.test(error.message))
  );
}
