import { createHash } from "node:crypto";
import { REMOTE_ERROR_CODES, type ModelAvailability } from "@agentkib/runtime-protocol";
import { CodexAppServerError, type CodexAppServerSession } from "./codex-app-server";
import { projectManagedModels, type ManagedModelOption } from "./codex-managed-models";
import { CodexModelIdentity, type ModelLogin } from "./codex-model-identity";
import { decideCodexModelAdmission, type CodexModelAction } from "./codex-model-admission";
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
        user ? null : [account?.planType, account?.email, account?.workspaceName],
        response?.requiresOpenaiAuth,
      ]),
    )
    .digest("hex");
  return {
    scopeKey,
    verified,
    cacheable,
    identified: !!user && account?.type === "chatgpt",
    loggedOut: response?.account === null && response.requiresOpenaiAuth === true,
  };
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

type DesiredModel = {
  model?: string | null;
  effort?: string | null;
  service_tier?: string | null;
  mode?: string | null;
};
type ModelTarget = DesiredModel & {
  id: string;
  home: string;
  cwd: string;
  native_id?: string | null;
  workspace_id?: string;
  created_at?: string;
};
export type CatalogSnapshot = {
  models: ManagedModelOption[];
  complete: boolean;
  ambiguous?: string[];
};
type ModelProofReader = {
  access: AccountScope;
  matches: (
    proof: CodexModelExecutionProof | undefined,
    target: ModelTarget,
    basis?: boolean,
  ) => boolean;
  carries: (proof: CodexModelExecutionProof | undefined, target: ModelTarget) => boolean;
  denied: (model: string) => boolean;
  local: (proof: CodexModelExecutionProof | undefined, target: ModelTarget) => boolean;
};

export type CodexDispatchSource =
  | { kind: "create"; request: DesiredModel }
  | { kind: "reattach"; firstImport: boolean }
  | { kind: "fork"; firstImport: boolean }
  | { kind: "current-turn" }
  | { kind: "next-turn" };

function sameCombination(a: DesiredModel, b: DesiredModel) {
  return (
    a.model === b.model &&
    (a.effort ?? null) === (b.effort ?? null) &&
    (a.service_tier ?? null) === (b.service_tier ?? null) &&
    (a.mode ?? null) === (b.mode ?? null)
  );
}

function instance(target: ModelTarget) {
  return JSON.stringify([
    target.id,
    target.home,
    target.created_at,
    target.workspace_id,
    target.cwd,
  ]);
}

function readCatalogSnapshot(response: unknown): CatalogSnapshot {
  const payload = record(response);
  const models = projectManagedModels(response);
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  let complete = payload?.nextCursor === null && rows.length <= 100;
  for (const item of rows) {
    const row = record(item);
    const model = identifier(row?.model);
    if (!row || !model || row.hidden === true) complete = false;
    if (!model) continue;
    if (seen.has(model)) ambiguous.add(model);
    seen.add(model);
    if (Array.isArray(row?.serviceTiers) && row.serviceTiers.length > 16) ambiguous.add(model);
  }
  return { models, complete, ambiguous: [...ambiguous] };
}

/** A terminal notice can precede the reply that binds this dispatch to its turn. */
export class CodexModelTurnObservation {
  #turnId?: string;
  #earlyCompletions = new Map<string, { rejected: boolean; succeeded: boolean }>();
  #overflowed = false;
  finished = false;

  constructor(
    readonly block: () => void,
    readonly confirm: () => void,
  ) {}

  accept(turnId: string) {
    this.#turnId = turnId;
    const completion = this.#earlyCompletions.get(turnId);
    this.#earlyCompletions.clear();
    if (completion)
      this.complete(turnId, {
        ...completion,
        succeeded: completion.succeeded && !this.#overflowed,
      });
  }

  complete(turnId: string, completion: { rejected: boolean; succeeded: boolean }) {
    if (this.finished) return;
    if (this.#turnId === turnId) {
      this.finished = true;
      if (completion.rejected) this.block();
      else if (completion.succeeded) this.confirm();
    } else if (this.#turnId === undefined) {
      const previous = this.#earlyCompletions.get(turnId);
      if (!previous && this.#earlyCompletions.size >= 8) {
        this.#overflowed = true;
        return;
      }
      this.#earlyCompletions.set(
        turnId,
        previous
          ? {
              rejected: previous.rejected || completion.rejected,
              succeeded: previous.succeeded && completion.succeeded,
            }
          : completion,
      );
    }
  }
}

/** Observations and explicit native denials are scoped to the current login and home. */
export class CodexAccountModelCatalog {
  #identity = new CodexModelIdentity();
  #choices = new Map<string, CodexModelExecutionProof>();
  #bindings = new Map<string, CodexModelExecutionProof>();
  #executions = new Map<string, CodexModelExecutionProof>();
  #catalogVersions = new Map<string, { fingerprint: string; sequence: number }>();
  #catalogSequence = 0;
  #settingsRevisions = new Map<string, object>();

  settingsChanged(id: string) {
    this.#settingsRevisions.set(id, {});
  }

  catalogVersion(
    generation: number,
    home: string,
    cwd: string,
    snapshot: CatalogSnapshot,
    sequence: number,
  ) {
    const key = JSON.stringify([generation, home, cwd]);
    const fingerprint = JSON.stringify(snapshot);
    let version = this.#catalogVersions.get(key);
    if (version && sequence < version.sequence && version.fingerprint !== fingerprint)
      throw new Error(REMOTE_ERROR_CODES.modelUnverified);
    if (!version || version.fingerprint !== fingerprint) {
      version = { fingerprint, sequence };
      this.#catalogVersions.set(key, version);
    } else {
      version.sequence = Math.max(version.sequence, sequence);
    }
    return () => this.#catalogVersions.get(key) === version;
  }

  accountChanged(session: CodexAppServerSession) {
    this.#identity.invalidate(session);
  }

  disconnect(session: CodexAppServerSession) {
    this.#identity.disconnect(session);
  }

  async observe(session: CodexAppServerSession, home: string, resident = false) {
    const sequence = ++this.#catalogSequence;
    const sameAccount = captureCodexSendAccountGeneration(session);
    const credentials = codexCredentialVersion(home);
    const commit = this.#identity.begin(home, session, resident);
    const access = await readScope(session);
    const sameTransport = () => sameAccount() && codexCredentialVersion(home) === credentials;
    if (!session.connected || !sameTransport()) throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
    const fingerprint = JSON.stringify([credentials, access.scopeKey]);
    const generation = commit(
      fingerprint,
      access.verified && credentials !== undefined,
      access.loggedOut,
    );
    const sameScope = () =>
      sameTransport() &&
      (!access.verified ||
        (this.#identity.current(session, generation) && (resident || generation.transferable)));
    const isCurrentGeneration = () => access.verified && sameScope();
    const assertScope = () => {
      if (!sameScope()) throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
    };
    const assertCurrent = () => {
      if (!session.connected) throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
      assertScope();
    };
    const denied = generation.denied;
    const block = (model: string) => {
      if (generation.retired || !this.#identity.current(session, generation) || denied.has(model))
        return false;
      denied.add(model);
      return true;
    };
    const project = (
      models: ManagedModelOption[],
      ambiguous: readonly string[] = [],
    ): ManagedModelOption[] =>
      models.map((model) => {
        const unavailable = denied.has(model.id)
          ? REMOTE_ERROR_CODES.accountRestricted
          : !access.verified || ambiguous.includes(model.id)
            ? REMOTE_ERROR_CODES.modelUnverified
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
      const next = this.#identity.begin(home, session, resident);
      const after = await readScope(session);
      assertCurrent();
      if (after.scopeKey !== access.scopeKey) {
        next(JSON.stringify([credentials, after.scopeKey]), after.verified, after.loggedOut);
        throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
      }
    };
    const readModels = async () => {
      try {
        const response = await session.request("model/list", { limit: 100 });
        return readCatalogSnapshot(response);
      } catch {
        throw new Error(REMOTE_ERROR_CODES.modelUnverified);
      }
    };
    const matches = (
      proof: CodexModelExecutionProof | undefined,
      target: ModelTarget,
      basis = false,
    ) =>
      !!proof &&
      instance(proof.target) === instance(target) &&
      (!proof.target.native_id ||
        !target.native_id ||
        proof.target.native_id === target.native_id) &&
      (basis ? proof.target.model === target.model : sameCombination(proof.target, target)) &&
      proof.generation === generation &&
      isCurrentGeneration();
    return {
      access,
      catalogGeneration: generation.id,
      observeVersion: (cwd: string, snapshot: CatalogSnapshot) =>
        this.catalogVersion(generation.id, home, cwd, snapshot, sequence),
      assertScope,
      assertCurrent,
      block,
      denied: (model: string) => denied.has(model),
      project,
      readModels,
      recheck,
      prove: (target: ModelTarget): CodexModelExecutionProof | undefined =>
        isCurrentGeneration()
          ? { target: { ...target }, session: new WeakRef(session), generation }
          : undefined,
      matches: (proof: CodexModelExecutionProof | undefined, target: ModelTarget, basis = false) =>
        matches(proof, target, basis) &&
        (proof?.session.deref() === session || (access.identified && generation.transferable)),
      carries: (proof: CodexModelExecutionProof | undefined, target: ModelTarget) =>
        matches(proof, target) &&
        (proof?.session.deref() === session || (access.cacheable && generation.transferable)),
      local: (proof: CodexModelExecutionProof | undefined, target: ModelTarget) =>
        matches(proof, target) && proof?.session.deref() === session,
    };
  }

  async read(session: CodexAppServerSession, home: string, cwd: string) {
    const observation = await this.observe(session, home, true);
    const snapshot: CatalogSnapshot = await observation
      .readModels()
      .catch(() => ({ models: [], complete: false }));
    await observation.recheck();
    return {
      ...observation,
      snapshot,
      isLatest: observation.observeVersion(cwd, snapshot),
      models: observation.project(snapshot.models, snapshot.ambiguous),
    };
  }

  #applicable(observation: ModelProofReader, target: ModelTarget, action: CodexModelAction) {
    const id = target.id;
    const choice = this.#choices.get(id);
    const binding = this.#bindings.get(id);
    const execution = this.#executions.get(id);
    const basis = action === "correct-combination";
    const selection = observation.matches(choice, target, basis);
    const requiresChoice = choice && action !== "current-turn" && !selection;
    return {
      selection,
      binding:
        !requiresChoice &&
        (action === "correct-combination"
          ? observation.matches(binding, target, true)
          : action === "current-turn"
            ? observation.local(binding, target)
            : observation.carries(binding, target)),
      execution: !requiresChoice && observation.carries(execution, target),
    };
  }

  #refusal(
    observation: ModelProofReader,
    snapshot: CatalogSnapshot,
    target: ModelTarget,
    action: CodexModelAction,
    matchesDelivery = true,
  ) {
    const { model, effort, service_tier: tier } = target;
    if (!model) return REMOTE_ERROR_CODES.modelUnverified;
    const candidates = snapshot.models.filter((row) => row.id === model);
    const row = candidates[0];
    const combination =
      effort && row && !row.efforts.includes(effort)
        ? "unsupported-effort"
        : tier && row && !row.serviceTiers.includes(tier)
          ? "unsupported-service-tier"
          : undefined;
    const verdict = decideCodexModelAdmission({
      action,
      identity: observation.access.verified
        ? observation.access.cacheable
          ? "transferable"
          : "connected"
        : "invalid",
      matchesDelivery,
      catalog:
        candidates.length > 1 || snapshot.ambiguous?.includes(model)
          ? "conflict"
          : combination
            ? "unsupported"
            : row
              ? "offered"
              : snapshot.complete
                ? "omitted"
                : "unverified",
      ...this.#applicable(observation, target, action),
      denial: observation.denied(model) ? "model" : "none",
    });
    switch (verdict) {
      case "offered":
      case "verified-continuation":
        return;
      case "denied":
        return REMOTE_ERROR_CODES.accountRestricted;
      case "unsupported-combination":
        return action === "selection" || action === "correct-combination"
          ? combination
          : REMOTE_ERROR_CODES.modelUnverified;
      case "unoffered":
        return action === "selection" ? "unsupported-model" : REMOTE_ERROR_CODES.modelUnverified;
      default:
        return REMOTE_ERROR_CODES.modelUnverified;
    }
  }

  availability(
    observation: ModelProofReader,
    snapshot: CatalogSnapshot,
    target: ModelTarget,
  ): ModelAvailability {
    const reason = this.#refusal(observation, snapshot, target, "next-turn");
    return reason
      ? {
          available: false,
          reason:
            reason === REMOTE_ERROR_CODES.accountRestricted
              ? reason
              : REMOTE_ERROR_CODES.modelUnverified,
        }
      : { available: true, verification: "on-use" };
  }

  prepareSelection(
    observation: ModelProofReader & {
      assertScope: () => void;
      isLatest?: () => boolean;
      prove: (target: ModelTarget) => CodexModelExecutionProof | undefined;
    },
    snapshot: CatalogSnapshot,
    target: ModelTarget,
    request: { model?: string | null; resetDefaults?: boolean },
  ) {
    const action = request.model || request.resetDefaults ? "selection" : "correct-combination";
    const prior = this.#choices.get(target.id);
    const revision = this.#settingsRevisions.get(target.id);
    const validate = () => {
      observation.assertScope();
      const reason = this.#refusal(
        observation,
        snapshot,
        target,
        action,
        this.#choices.get(target.id) === prior &&
          this.#settingsRevisions.get(target.id) === revision &&
          observation.isLatest?.() !== false,
      );
      if (reason) throw new Error(reason);
    };
    validate();
    return {
      validate,
      commit: () => {
        const proof = observation.prove(target);
        if (proof) this.#choices.set(target.id, proof);
      },
    };
  }

  async prepareDispatch(
    session: CodexAppServerSession,
    target: ModelTarget,
    source: CodexDispatchSource,
  ) {
    const { id, model, home, cwd } = target;
    const catalog = await this.read(session, home, cwd);
    const action =
      source.kind === "create" ||
      ((source.kind === "fork" || source.kind === "reattach") && source.firstImport)
        ? "selection"
        : source.kind === "fork"
          ? "reattach"
          : source.kind;
    const choice = this.#choices.get(id);
    const binding = this.#bindings.get(id);
    const revision = this.#settingsRevisions.get(id);
    const validate = () => {
      catalog.assertCurrent();
      if (catalog.access.loggedOut && source.kind === "reattach")
        throw new Error(REMOTE_ERROR_CODES.accountUnavailable);
      if (!catalog.access.verified) throw new Error(REMOTE_ERROR_CODES.modelUnverified);
      if (
        !catalog.isLatest() ||
        (action !== "current-turn" &&
          (this.#choices.get(id) !== choice || this.#settingsRevisions.get(id) !== revision)) ||
        this.#bindings.get(id) !== binding
      )
        throw new Error(REMOTE_ERROR_CODES.modelUnverified);
      if (!model) {
        if (
          (source.kind === "create" &&
            !source.request.model &&
            !source.request.effort &&
            !source.request.service_tier) ||
          (source.kind === "reattach" && source.firstImport)
        )
          return;
        throw new Error(REMOTE_ERROR_CODES.modelUnverified);
      }
      const reason = this.#refusal(catalog, catalog.snapshot, target, action);
      if (reason) throw new Error(reason);
    };
    validate();
    const consumed = new Set<string>();
    return {
      models: catalog.models,
      consume: (step: string) => {
        validate();
        if (consumed.has(step)) throw new Error(REMOTE_ERROR_CODES.modelUnverified);
        consumed.add(step);
      },
      block: () => !!model && consumed.size > 0 && catalog.block(model),
      acceptTurn: () => {
        if (!model || !consumed.size) return;
        const proof = catalog.prove(target);
        if (proof) this.#bindings.set(id, proof);
      },
      bind: (bound: ModelTarget) => {
        const proof = catalog.prove(bound);
        if (!proof) return;
        this.#bindings.set(bound.id, proof);
        if (source.kind === "create" && source.request.model) {
          this.#choices.set(bound.id, proof);
        }
      },
      confirm: () => {
        if (
          !model ||
          !consumed.size ||
          catalog.denied(model) ||
          this.#choices.get(id) !== choice ||
          this.#settingsRevisions.get(id) !== revision
        )
          return;
        const proof = catalog.prove(target);
        if (proof) this.#executions.set(id, proof);
      },
    };
  }
}

type CodexModelExecutionProof = {
  target: ModelTarget;
  session: WeakRef<CodexAppServerSession>;
  generation: ModelLogin;
};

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
