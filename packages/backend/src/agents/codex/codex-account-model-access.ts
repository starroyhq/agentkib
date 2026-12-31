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

type CatalogGeneration = { id: number; denied: Set<string> };

/** A terminal notice can precede the reply that binds this dispatch to its turn. */
export class CodexModelTurnObservation {
  #turnId?: string;
  #earlyCompletions = new Map<string, { rejected: boolean; succeeded: boolean }>();
  finished = false;

  constructor(
    readonly block: () => void,
    readonly confirm: () => void,
  ) {}

  accept(turnId: string) {
    this.#turnId = turnId;
    const completion = this.#earlyCompletions.get(turnId);
    this.#earlyCompletions.clear();
    if (completion) this.complete(turnId, completion);
  }

  complete(turnId: string, completion: { rejected: boolean; succeeded: boolean }) {
    if (this.finished) return;
    if (this.#turnId === turnId) {
      this.finished = true;
      if (completion.rejected) this.block();
      else if (completion.succeeded) this.confirm();
    } else if (this.#turnId === undefined) {
      if (this.#earlyCompletions.size >= 8)
        this.#earlyCompletions.delete(this.#earlyCompletions.keys().next().value!);
      this.#earlyCompletions.set(turnId, completion);
    }
  }
}

/** Observations and explicit native denials are scoped to the current login and home. */
export class CodexAccountModelCatalog {
  #generations = new Map<string, CatalogGeneration>();
  #sessions = new WeakMap<CodexAppServerSession, { key: string; generation: CatalogGeneration }>();
  #epoch = 0;

  accountChanged(session: CodexAppServerSession) {
    const prior = this.#sessions.get(session);
    if (!prior) return;
    this.#sessions.delete(session);
    if (this.#generations.get(prior.key) === prior.generation) this.#generations.delete(prior.key);
  }

  async observe(session: CodexAppServerSession, home: string) {
    const sameAccount = captureCodexSendAccountGeneration(session);
    const credentials = codexCredentialVersion(home);
    const access = await readScope(session);
    const key = JSON.stringify([home, credentials, access.scopeKey]);
    if (!session.connected || !sameAccount() || codexCredentialVersion(home) !== credentials)
      throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
    const prior = this.#sessions.get(session);
    if (prior && prior.key !== key) this.accountChanged(session);
    let generation = this.#generations.get(key);
    if (!generation) {
      if (this.#generations.size >= 128)
        this.#generations.delete(this.#generations.keys().next().value!);
      generation = { id: ++this.#epoch, denied: new Set() };
      this.#generations.set(key, generation);
    }
    this.#sessions.set(session, { key, generation });
    const isCurrentGeneration = () =>
      access.verified &&
      codexCredentialVersion(home) === credentials &&
      this.#generations.get(key) === generation;
    const sameScope = () =>
      sameAccount() &&
      codexCredentialVersion(home) === credentials &&
      this.#generations.get(key) === generation;
    const assertScope = () => {
      if (!sameScope()) throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
    };
    const assertCurrent = () => {
      if (!session.connected) throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
      assertScope();
    };
    assertCurrent();
    const denied = generation.denied;
    const block = (model: string) => {
      if (!session.connected || !sameScope() || denied.has(model)) return false;
      if (denied.size >= 128) denied.delete(denied.values().next().value!);
      denied.add(model);
      return true;
    };
    const reason = (
      model: string,
      models: ManagedModelOption[],
      complete: boolean,
      inherited?: () => boolean,
    ) => {
      if (!access.verified) return "model-unverified" as const;
      if (denied.has(model)) return REMOTE_ERROR_CODES.accountRestricted;
      if (inherited?.()) return;
      if (!models.some(({ id }) => id === model))
        return complete ? ("model-not-offered" as const) : REMOTE_ERROR_CODES.modelUnverified;
    };
    const selection = (
      model: string | null | undefined,
      models: ManagedModelOption[],
      complete: boolean,
      inherited?: () => boolean,
    ): ModelAvailability => {
      const unavailable = model
        ? reason(model, models, complete, inherited)
        : REMOTE_ERROR_CODES.modelUnverified;
      return unavailable
        ? { available: false, reason: unavailable }
        : { available: true, verification: "on-use" };
    };
    const project = (models: ManagedModelOption[]) =>
      models.map((model) => {
        const unavailable = !access.verified
          ? REMOTE_ERROR_CODES.modelUnverified
          : denied.has(model.id)
            ? REMOTE_ERROR_CODES.accountRestricted
            : undefined;
        return {
          ...model,
          isDefault: false,
          availability: unavailable
            ? { available: false as const, reason: unavailable }
            : { available: true as const, verification: "on-use" as const },
        };
      });
    const recheck = async () => {
      const after = await readScope(session);
      assertCurrent();
      if (after.scopeKey !== access.scopeKey) {
        this.accountChanged(session);
        throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
      }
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
      catalogGeneration: generation.id,
      isCurrentGeneration,
      generation,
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
    const { models: offered, complete } = await observation
      .readModels()
      .catch(() => ({ models: [], complete: false }));
    await observation.recheck();
    const models = observation.project(offered);
    const selection = (model: string | null | undefined, inherited?: () => boolean) =>
      observation.selection(model, offered, complete, inherited);
    const requireModel = (model: string, inherited?: () => boolean) => {
      observation.assertCurrent();
      const availability = selection(model, inherited);
      if (!availability.available)
        throw new Error(
          availability.reason === "model-not-offered"
            ? inherited
              ? REMOTE_ERROR_CODES.modelUnverified
              : "unsupported-model"
            : availability.reason,
        );
    };
    const carryProof =
      (proof: CodexModelExecutionProof | undefined, model: string, cwd: string) => () =>
        proof?.model === model &&
        proof.cwd === cwd &&
        (observation.access.cacheable || proof.session.deref() === session) &&
        proof.generation === observation.generation &&
        observation.isCurrentGeneration();
    const proveModel = (model: string, cwd: string): CodexModelExecutionProof | undefined =>
      observation.isCurrentGeneration()
        ? { model, cwd, session: new WeakRef(session), generation: observation.generation }
        : undefined;
    return { ...observation, models, carryProof, proveModel, requireModel, selection };
  }
}

export type CodexModelExecutionProof = {
  model: string;
  cwd: string;
  session: WeakRef<CodexAppServerSession>;
  generation: CatalogGeneration;
};

export class CodexModelExecutionHistory extends Map<string, CodexModelExecutionProof> {
  remember(id: string, proof: CodexModelExecutionProof | undefined) {
    if (!proof) return;
    this.delete(id);
    if (this.size >= 256) this.delete(this.keys().next().value!);
    this.set(id, proof);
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
