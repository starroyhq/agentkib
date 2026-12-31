import { createHash } from "node:crypto";
import type { ManagedModelOption } from "./codex-managed-models";
import type { ModelAvailability } from "@agentkib/runtime-protocol";

type RecordValue = Record<string, unknown>;

export type CodexAccountModelAccess = {
  /** Stable, non-sensitive identity for the in-memory catalog scope. */
  scopeKey: string;
  verified: boolean;
  /** Undefined means the account response did not publish a model allow-list. */
  accessibleModels?: ReadonlySet<string>;
  deniedModels?: ReadonlySet<string>;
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
  // A successful account/read proves the account scope. Older servers do not publish an
  // account model allow-list, so their provider catalog remains usable until such evidence
  // is available. When an allow-list is present it is authoritative for that account.
  return { scopeKey, verified: true, ...(accessibleModels ? { accessibleModels } : {}) };
}

export function denyCodexAccountModel(
  access: CodexAccountModelAccess,
  model: string,
): CodexAccountModelAccess {
  const deniedModels = new Set(access.deniedModels ?? []);
  deniedModels.add(model);
  return { ...access, deniedModels };
}

export function assertCodexAccountModelAccess(value: unknown): CodexAccountModelAccess {
  const response = record(value);
  const account = response?.account;
  if (!account || typeof account !== "object" || Array.isArray(account))
    throw new Error("account-unavailable");
  return projectCodexAccountModelAccess(response);
}

export function filterCodexModelsByAccount(
  models: ManagedModelOption[],
  access: CodexAccountModelAccess,
): ManagedModelOption[] {
  if (process.env.DEBUG_CODEX_ACCOUNT_CATALOG) console.log("filter", models, access);
  if (!access.verified)
    return models.map((model) => ({
      ...model,
      isDefault: false,
      availability: { available: false, reason: "model-unverified" } as ModelAvailability,
    }));
  return models.filter(
    (model) =>
      (!access.accessibleModels || access.accessibleModels.has(model.id)) &&
      !access.deniedModels?.has(model.id),
  );
}

export function isCodexAccountModelRejection(error: unknown): boolean {
  return (
    error instanceof Error && /model[_-]not[_-]in[_-]accessible[_-]catalog/i.test(error.message)
  );
}
