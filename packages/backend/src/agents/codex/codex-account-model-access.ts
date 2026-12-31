import { createHash } from "node:crypto";
import { REMOTE_ERROR_CODES, type ModelAvailability } from "@agentkib/runtime-protocol";
import { CodexAppServerError, type CodexAppServerSession } from "./codex-app-server";
import { projectManagedModels, type ManagedModelOption } from "./codex-managed-models";
import {
  captureCodexSendAccountGeneration,
  CODEX_ACCOUNT_READ,
  CODEX_ACCOUNT_READ_PARAMS,
  codexCredentialVersion,
} from "./codex-send-auth";

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function identifier(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
}

function accountScope(value: unknown) {
  const response = record(value);
  const account = record(response?.account);
  const routing = record(response?.workspaceRouting);
  const user = identifier(response?.userId);
  const workspace = identifier(routing?.chatgptAccountId);
  const signedIn =
    account?.type === "chatgpt"
      ? typeof account.planType === "string" &&
        (typeof account.email === "string" || account.email === null)
      : account?.type === "apiKey" || account?.type === "amazonBedrock" || account?.type === "gcp";
  const external = response?.account === null && response.requiresOpenaiAuth === false;
  const verified = typeof response?.requiresOpenaiAuth === "boolean" && (signedIn || external);
  // Workspace names help detect a change, but only a routing ID proves which workspace it is.
  const cacheable = verified && account?.type === "chatgpt" && !!user && !!workspace;
  const scopeKey = createHash("sha256")
    .update(
      JSON.stringify([
        account?.type,
        user,
        workspace,
        routing?.backendOrigin,
        routing?.accountRoutingOverride,
        account?.planType,
        account?.email,
        account?.workspaceName,
        response?.requiresOpenaiAuth,
      ]),
    )
    .digest("hex");
  return { scopeKey, verified, cacheable };
}

type AccountScope = ReturnType<typeof accountScope>;

async function readScope(session: CodexAppServerSession): Promise<AccountScope> {
  try {
    return accountScope(await session.request(CODEX_ACCOUNT_READ, CODEX_ACCOUNT_READ_PARAMS));
  } catch {
    // Do not retain the native error or its cause in responses, snapshots or receipts.
    throw new Error(REMOTE_ERROR_CODES.accountUnavailable);
  }
}

/** Observations and explicit native denials are scoped to the current login and home. */
export class CodexAccountModelCatalog {
  #denied = new Map<string, Set<string>>();
  #sessionDenials = new WeakMap<CodexAppServerSession, { key: string; models: Set<string> }>();
  #catalogEpochs = new Map<string, number>();
  #epoch = 0;

  accountChanged(session: CodexAppServerSession) {
    const prior = this.#sessionDenials.get(session);
    if (!prior) return;
    this.#sessionDenials.delete(session);
    this.#catalogEpochs.delete(prior.key);
  }

  async observe(session: CodexAppServerSession, home: string) {
    const sameAccount = captureCodexSendAccountGeneration(session);
    const credentials = codexCredentialVersion(home);
    const access = await readScope(session);
    const key = JSON.stringify([home, credentials, access.scopeKey]);
    let epoch = this.#catalogEpochs.get(key);
    if (epoch === undefined) {
      if (this.#catalogEpochs.size >= 128)
        this.#catalogEpochs.delete(this.#catalogEpochs.keys().next().value!);
      epoch = ++this.#epoch;
      this.#catalogEpochs.set(key, epoch);
    }
    const sameScope = () =>
      sameAccount() &&
      codexCredentialVersion(home) === credentials &&
      this.#catalogEpochs.get(key) === epoch;
    const assertScope = () => {
      if (!sameScope()) throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
    };
    const assertCurrent = () => {
      if (!session.connected) throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
      assertScope();
    };
    assertCurrent();
    let local = this.#sessionDenials.get(session);
    if (local?.key !== key) {
      local = { key, models: new Set() };
      this.#sessionDenials.set(session, local);
    }
    const block = (model: string) => {
      if (!session.connected || !sameScope()) return;
      const denied = this.#denied.get(key) ?? new Set<string>();
      for (const models of [local.models, denied]) {
        if (models.size >= 128) models.delete(models.values().next().value!);
        models.add(model);
      }
      if (!this.#denied.has(key) && this.#denied.size >= 64)
        this.#denied.delete(this.#denied.keys().next().value!);
      this.#denied.set(key, denied);
    };
    const reason = (model: string, models: ManagedModelOption[], complete: boolean) => {
      if (!access.verified) return "model-unverified" as const;
      if (local.models.has(model) || this.#denied.get(key)?.has(model))
        return REMOTE_ERROR_CODES.accountRestricted;
      if (!models.some(({ id }) => id === model))
        return complete ? REMOTE_ERROR_CODES.accountRestricted : ("model-unverified" as const);
    };
    const selection = (
      model: string | null | undefined,
      models: ManagedModelOption[],
      complete: boolean,
    ): ModelAvailability => {
      const unavailable = model
        ? reason(model, models, complete)
        : REMOTE_ERROR_CODES.modelUnverified;
      return unavailable
        ? { available: false, reason: unavailable }
        : { available: true, verification: "on-use" };
    };
    const project = (models: ManagedModelOption[]) =>
      models.map((model) => {
        const unavailable = !access.verified
          ? REMOTE_ERROR_CODES.modelUnverified
          : local.models.has(model.id) || this.#denied.get(key)?.has(model.id)
            ? REMOTE_ERROR_CODES.accountRestricted
            : undefined;
        return unavailable
          ? {
              ...model,
              isDefault: false,
              availability: { available: false as const, reason: unavailable },
            }
          : model;
      });
    const recheck = async () => {
      const after = await readScope(session);
      if (after.scopeKey !== access.scopeKey) throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
      assertCurrent();
    };
    const readModels = async () => {
      try {
        const response = await session.request("model/list", { limit: 100 });
        return {
          models: projectManagedModels(response),
          complete: record(response)?.nextCursor == null,
        };
      } catch {
        throw new Error(REMOTE_ERROR_CODES.modelUnverified);
      }
    };
    return {
      access,
      catalogGeneration: epoch,
      assertScope,
      assertCurrent,
      block,
      selection,
      project,
      readModels,
      recheck,
    };
  }

  async read(session: CodexAppServerSession, home: string) {
    const observation = await this.observe(session, home);
    const { models: offered, complete } = await observation.readModels();
    await observation.recheck();
    const models = observation.project(offered);
    const selection = (model: string | null | undefined) =>
      observation.selection(model, offered, complete);
    const requireModel = (model: string) => {
      observation.assertCurrent();
      const availability = selection(model);
      if (!availability.available) throw new Error(availability.reason);
    };
    return { ...observation, models, requireModel, selection };
  }
}

export function codexAccountModelRejectionDetails(value: unknown): boolean {
  const data = record(value);
  const nested = record(data?.error);
  const marker = "model_not_in_accessible_catalog";
  return [data?.code, data?.subreason, nested?.code, nested?.subreason].includes(marker);
}

// Compatibility: Some App Server releases carry the catalog marker only in the failure text.
export function codexAccountModelRejectionText(value: unknown): boolean {
  return typeof value === "string" && /\bmodel_not_in_accessible_catalog\b/.test(value);
}

export function isCodexAccountModelRejection(error: unknown): boolean {
  return (
    error instanceof CodexAppServerError &&
    (codexAccountModelRejectionDetails(error.data) ||
      ([400, -32600, -32602].includes(error.code ?? 0) &&
        codexAccountModelRejectionText(error.message)))
  );
}
