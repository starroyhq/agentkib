import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  REMOTE_ERROR_CODES,
  type ModelAvailability,
  type RemoteErrorCode,
} from "@agentkib/runtime-protocol";
import {
  CodexAppServerError,
  codexAccountUpdateChangesIdentity,
  type CodexAppServerSession,
} from "./codex-app-server";
import { codexAccountModelRejection } from "./codex-turn-error";
import type { EffectSourceCheck } from "../../managed/effect-permission";
import { projectManagedModels, type ManagedModelOption } from "./codex-managed-models";
import { requireCodexTurnMode } from "./codex-model-settings";
import {
  CodexQuitEvidencePending,
  codexQuitModelWitness,
  readCodexQuitBackend,
  type CodexQuitModelContext,
  type CodexQuitModelOrigin,
  type CodexQuitModelSource,
  type CodexQuitModelTarget,
} from "./codex-quit-model-source";
import {
  CodexModelIdentity,
  modelRefusal,
  type ModelAccountEvidence,
  type ModelLogin,
} from "./codex-model-identity";
import { decideCodexModelAdmission, type CodexModelAction } from "./codex-model-admission";
import { observeReadDeliveryFile } from "../../sessions/read-delivery-executable";
import { observeReadDeliveryDirectory } from "../../sessions/read-delivery-source";
import {
  captureCodexSendAccountGeneration,
  CODEX_ACCOUNT_READ,
  CODEX_ACCOUNT_READ_PARAMS,
  codexCredentialVersion,
  invalidateCodexSendAccount,
  readFreshCodexRunnerAccount,
  type CodexStartupAccountCheck,
  type CodexAccountStartupProbe,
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
  const backendOrigin = identifier(routing?.backendOrigin);
  const routingMode = routing?.accountRoutingOverride;
  const routed =
    !!workspace &&
    !!backendOrigin &&
    (routingMode === "NO_CONSTRAINT" || routingMode === "us" || routingMode === "us_cr");
  const explicitlyUnrouted = response?.workspaceRouting === null;
  const chatgpt = account?.type === "chatgpt";
  const signedIn = chatgpt
    ? !!identifier(account.planType) &&
      (typeof account.email === "string" || account.email === null) &&
      (!!user || response?.userId === null || response?.userId === undefined) &&
      (routed || explicitlyUnrouted || response?.workspaceRouting === undefined)
    : account?.type === "apiKey" || account?.type === "amazonBedrock" || account?.type === "gcp";
  const external = response?.account === null && response.requiresOpenaiAuth === false;
  const verified = typeof response?.requiresOpenaiAuth === "boolean" && (signedIn || external);
  const identified = verified && chatgpt && !!user && (routed || explicitlyUnrouted);
  const loggedOut = response?.account === null && response.requiresOpenaiAuth === true;
  let evidence: ModelAccountEvidence = "invalid";
  if (loggedOut) evidence = "signed-out";
  else if (identified) evidence = "identified-chatgpt";
  else if (verified) evidence = chatgpt ? "unscoped-chatgpt" : "other-account";
  const scopeKey = createHash("sha256")
    .update(
      JSON.stringify([
        account?.type,
        user,
        workspace,
        explicitlyUnrouted ? "unrouted" : routing ? "routed" : "unknown-routing",
        routing?.backendOrigin,
        routing?.accountRoutingOverride,
        null, // Preserve the fingerprint of persisted witnesses with a comparable subject.
        response?.requiresOpenaiAuth,
      ]),
    )
    .digest("hex");
  return {
    scopeKey,
    evidence,
    verified,
    cacheable: identified && routed,
    comparable: identified && routed,
    explicitlyUnrouted: identified && explicitlyUnrouted,
    loggedOut,
  };
}

type AccountScope = ReturnType<typeof accountScope>;

class CodexAccountSignedOut extends Error {
  constructor() {
    super(REMOTE_ERROR_CODES.accountUnavailable);
  }
}

async function readScope(session: CodexAppServerSession, timeout?: number): Promise<AccountScope> {
  try {
    return accountScope(
      await session.request(CODEX_ACCOUNT_READ, CODEX_ACCOUNT_READ_PARAMS, undefined, timeout),
    );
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
type ModelTarget = CodexQuitModelTarget;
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
  carriesBinding: (proof: CodexModelExecutionProof | undefined, target: ModelTarget) => boolean;
  denied: (model: string) => boolean;
  refusalPending: (model: string) => boolean;
  local: (proof: CodexModelExecutionProof | undefined, target: ModelTarget) => boolean;
};

export type CodexDispatchSource =
  | { kind: "create"; request: DesiredModel }
  | { kind: "reattach"; firstImport: boolean }
  | { kind: "fork"; firstImport: boolean }
  | { kind: "current-turn" }
  | { kind: "next-turn"; turnMode?: string | null };

export type CodexTurnAccountWitness = {
  current(): boolean;
  recheck(): Promise<void>;
  transfer?: CodexRestartTransfer;
};

export type CodexRestartTransfer = {
  requireListed: boolean;
  matchesTarget(target: ModelTarget): boolean;
  matchesReceiver(target: ModelTarget, generation: number | undefined): boolean;
};

function continueComparableLogin(
  login: ModelLogin,
  epoch: number,
  home: string,
  credentials: string | undefined,
) {
  return () =>
    !login.retired &&
    login.transferable &&
    login.transferEpoch === epoch &&
    codexCredentialVersion(home) === credentials;
}

function sameOrigin(a: CodexQuitModelOrigin, b: CodexQuitModelOrigin) {
  return a.scopedLogin === b.scopedLogin && a.configuration === b.configuration;
}

function sameCombination(a: DesiredModel, b: DesiredModel) {
  return (
    a.model === b.model &&
    (a.effort ?? null) === (b.effort ?? null) &&
    (a.service_tier ?? null) === (b.service_tier ?? null) &&
    (a.mode ?? "default") === (b.mode ?? "default")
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

function configurationStamp(home: string, cwd: string) {
  try {
    const inputs = [join(home, "config.toml"), join(cwd, ".codex", "config.toml")];
    const configs = inputs.map(observeReadDeliveryFile);
    if (configs.some(({ absent, stat }) => !absent && !stat?.isFile())) return;
    const directory = observeReadDeliveryDirectory("execution-directory", cwd);
    if (!directory) return;
    return JSON.stringify([directory, ...configs.map(({ proof }) => proof)]);
  } catch {
    return undefined;
  }
}

function catalogIncludesCombination(snapshot: CatalogSnapshot, target: ModelTarget) {
  const { model, effort, service_tier: tier } = target;
  if (!model || snapshot.ambiguous?.includes(model)) return false;
  const rows = snapshot.models.filter(({ id }) => id === model);
  const row = rows[0];
  return (
    rows.length === 1 &&
    !!row &&
    (!effort || row.efforts.includes(effort)) &&
    (!tier || row.serviceTiers.includes(tier))
  );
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

/** Observations and explicit native denials are scoped to the current login and home. */
export class CodexAccountModelCatalog {
  #identity = new CodexModelIdentity();
  #choices = new Map<string, CodexModelExecutionProof>();
  #modeIntents = new Map<string, { previous: ModelTarget; next: ModelTarget }>();
  #firstImport = new Map<string, ModelTarget>();
  #bindings = new Map<string, CodexModelExecutionProof>();
  #executions = new Map<string, CodexModelExecutionProof>();
  #catalogVersions = new Map<
    string,
    { fingerprint: string; sequence: number; snapshot: CatalogSnapshot }
  >();
  #catalogSequence = 0;
  #settingsRevisions = new Map<string, object>();
  #acceptedTurns = new Map<
    string,
    { turnId: string; proof: CodexModelExecutionProof; origin?: CodexQuitModelOrigin }
  >();
  #quitBindings = new Map<string, { turnId: string; proof: CodexModelExecutionProof }>();
  #verifiedQuitSources = new Map<string, { digest: string; stillCurrent: () => boolean }>();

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
      version = { fingerprint, sequence, snapshot };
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

  async observe(
    session: CodexAppServerSession,
    home: string,
    resident = false,
    startup?: CodexStartupAccountCheck,
  ) {
    const sequence = ++this.#catalogSequence;
    const sameAccount = captureCodexSendAccountGeneration(session);
    const credentials = codexCredentialVersion(home);
    const initial = this.#identity.begin(home, session, resident);
    const sameTransport = () => sameAccount() && codexCredentialVersion(home) === credentials;
    const sampled = await (
      startup
        ? readFreshCodexRunnerAccount(
            session,
            home,
            startup,
            (value) => {
              const result = accountScope(value);
              if (result.loggedOut && sameTransport())
                initial.commit(JSON.stringify([credentials, result.scopeKey]), "signed-out");
            },
            (failure) => {
              if (startup.quitWitness && failure.reason !== "not-logged-in")
                throw new CodexQuitEvidencePending(REMOTE_ERROR_CODES.accountUnavailable);
            },
          ).then(accountScope)
        : readScope(session)
    ).catch((error: unknown) => {
      if (sameTransport()) initial.fail();
      else initial.finish();
      throw error;
    });
    if (!session.connected || !sameTransport()) {
      initial.finish();
      throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
    }
    const fingerprint = JSON.stringify([credentials, sampled.scopeKey]);
    const evidence = (sample: AccountScope) =>
      credentials === undefined && !sample.loggedOut ? "invalid" : sample.evidence;
    const initialEvidence = evidence(sampled);
    let generation = initial.needsConfirmation(fingerprint, initialEvidence)
      ? undefined
      : initial.commit(fingerprint, initialEvidence);
    const access = generation?.retired
      ? {
          ...sampled,
          verified: false,
          cacheable: false,
          comparable: false,
          explicitlyUnrouted: false,
        }
      : sampled;
    let transferEpoch = generation?.transferEpoch;
    let connectionEpoch = this.#identity.connectionEpoch(session);
    const sameScope = () =>
      sameTransport() &&
      !!generation &&
      generation.transferEpoch === transferEpoch &&
      (!access.verified ||
        (this.#identity.current(session, generation) && (resident || generation.transferable)));
    const isCurrentGeneration = () => access.verified && sameScope();
    const accountWitness = (
      target: ModelTarget,
      config: string | undefined,
      executionCurrent?: () => boolean,
    ): CodexTurnAccountWitness => {
      const epoch = connectionEpoch;
      const original = generation;
      // A fresh sample can verify the same account again, but it cannot restore
      // the original connection epoch after an observed identity loss.
      const current = () =>
        original !== undefined &&
        isCurrentGeneration() &&
        this.#identity.matchesResident(session, original, epoch);
      const matchesTarget = (next: ModelTarget) =>
        current() &&
        executionCurrent?.() !== false &&
        original?.transferable === true &&
        !!target.model &&
        !modelRefusal(original, target.model) &&
        !!target.native_id &&
        target.native_id === next.native_id &&
        target.workspace === next.workspace &&
        instance(target) === instance(next) &&
        sameCombination(target, next) &&
        config !== undefined &&
        config === configurationStamp(next.home, next.cwd);
      const fromSender = (next: ModelTarget) => {
        if (!matchesTarget(next)) return false;
        const key = JSON.stringify([original?.id, next.home, next.cwd]);
        const latest = this.#catalogVersions.get(key);
        if (!latest) return !access.explicitlyUnrouted;
        const { snapshot } = latest;
        if (catalogIncludesCombination(snapshot, next)) return true;
        const execution = this.#executions.get(next.id);
        // A model present with a contradictory combination is hard evidence on
        // either route. Only the routed case can consider a wholly omitted model.
        return (
          !access.explicitlyUnrouted &&
          !!next.model &&
          snapshot.complete &&
          !snapshot.ambiguous?.includes(next.model) &&
          !snapshot.models.some(({ id }) => id === next.model) &&
          !!execution &&
          execution.generation === original &&
          execution.transferEpoch === transferEpoch &&
          execution.config === config &&
          sameCombination(execution.target, next) &&
          instance(execution.target) === instance(next)
        );
      };
      return {
        current,
        recheck: () => recheck(2_500),
        transfer:
          access.comparable || access.explicitlyUnrouted
            ? {
                requireListed: access.explicitlyUnrouted,
                matchesTarget: fromSender,
                matchesReceiver: (next, nextGeneration) =>
                  original?.id === nextGeneration && matchesTarget(next),
              }
            : undefined,
      };
    };
    const assertScope = () => {
      if (!sameScope()) throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
    };
    const assertCurrent = () => {
      if (!session.connected) throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
      assertScope();
    };
    const refusal = (model: string, basis: object, state?: "pending" | "denied") => {
      if (
        !generation ||
        (state !== undefined &&
          (codexCredentialVersion(home) !== credentials ||
            !(
              this.#identity.current(session, generation) ||
              this.#identity.recognizes(session, generation)
            )))
      )
        return false;
      const before = modelRefusal(generation, model);
      let sources = generation.refusals.get(model);
      if (state !== undefined) {
        if (!sources) generation.refusals.set(model, (sources = new Map()));
        if (sources.get(basis) !== state) this.#identity.recordDenial(generation);
        sources.set(basis, state);
      } else if (sources?.delete(basis) && !sources.size) generation.refusals.delete(model);
      return before !== modelRefusal(generation, model);
    };
    const project = (
      models: ManagedModelOption[],
      ambiguous: readonly string[] = [],
    ): ManagedModelOption[] =>
      models.map((model) => {
        const restriction = modelRefusal(generation, model.id);
        const unavailable =
          restriction === "denied"
            ? REMOTE_ERROR_CODES.accountRestricted
            : restriction || !generation || !access.verified || ambiguous.includes(model.id)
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
    const sampleScope = () => {
      if (!generation) {
        return {
          accept: (after: AccountScope) => {
            if (!sameTransport() || !session.connected) {
              initial.finish();
              throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
            }
            if (after.scopeKey !== sampled.scopeKey || evidence(after) !== initialEvidence) {
              initial.fail();
              if (after.loggedOut) throw new CodexAccountSignedOut();
              throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
            }
            generation = initial.commit(fingerprint, initialEvidence);
            transferEpoch = generation.transferEpoch;
            connectionEpoch = this.#identity.connectionEpoch(session);
          },
          fail: () => (sameTransport() ? initial.fail() : initial.finish()),
        };
      }
      const sample = this.#identity.begin(home, session, resident);
      const accept = (after: AccountScope) => {
        try {
          assertCurrent();
        } catch (error) {
          sample.finish();
          throw error;
        }
        if (after.scopeKey === access.scopeKey && after.evidence === access.evidence) {
          const current = generation;
          if (current) sample.confirmed(current);
          return;
        }
        if (!after.verified)
          sample.commit(JSON.stringify([credentials, after.scopeKey]), evidence(after));
        else sample.fail();
        if (after.loggedOut) throw new CodexAccountSignedOut();
        if (!after.verified) throw new Error(REMOTE_ERROR_CODES.modelUnverified);
        throw new Error(REMOTE_ERROR_CODES.sessionRetiring);
      };
      const fail = () => {
        if (sameTransport()) sample.fail();
        else sample.finish();
      };
      return { accept, fail };
    };
    const recheck = async (timeout?: number) => {
      const { accept, fail } = sampleScope();
      accept(
        await readScope(session, timeout).catch((error: unknown) => {
          fail();
          throw error;
        }),
      );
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
      (proof.session.deref() === session
        ? proof.connectionEpoch === connectionEpoch
        : proof.transferEpoch === transferEpoch) &&
      isCurrentGeneration();
    const transferable = (proof: CodexModelExecutionProof | undefined, target: ModelTarget) =>
      generation?.transferable === true &&
      proof?.config !== undefined &&
      proof.config === configurationStamp(target.home, target.cwd);
    return {
      access,
      get catalogGeneration() {
        return generation?.id;
      },
      catalogCacheKey: () => `${access.scopeKey}:${generation?.id}`,
      accountWitness,
      canSaveSelection: () => resident || access.cacheable || access.explicitlyUnrouted,
      retainComparableContinuity: () =>
        access.comparable && generation && transferEpoch !== undefined
          ? continueComparableLogin(generation, transferEpoch, home, credentials)
          : undefined,
      observeVersion: (cwd: string, snapshot: CatalogSnapshot) => {
        if (!generation) throw new Error(REMOTE_ERROR_CODES.modelUnverified);
        return this.catalogVersion(generation.id, home, cwd, snapshot, sequence);
      },
      assertScope,
      assertCurrent,
      refusal,
      prepareAccountObservation: () => {
        const { accept, fail } = sampleScope();
        const read = (value: unknown) => {
          const after = accountScope(value);
          try {
            accept(after);
          } catch (error) {
            if (after.loggedOut) throw new CodexAccountSignedOut();
            if (error instanceof Error && error.message === REMOTE_ERROR_CODES.sessionRetiring)
              throw new Error(REMOTE_ERROR_CODES.modelUnverified);
            throw error;
          }
        };
        return { read, fail };
      },
      denied: (model: string) => modelRefusal(generation, model) === "denied",
      refusalPending: (model: string) => modelRefusal(generation, model) === "pending",
      origin: async (
        target: ModelTarget,
        quitWitness = false,
      ): Promise<CodexQuitModelOrigin | undefined> => {
        if (!access.comparable || credentials === undefined) return;
        const config = configurationStamp(home, target.cwd);
        if (config === undefined) {
          if (quitWitness) throw new CodexQuitEvidencePending();
          return;
        }
        const backend = await readCodexQuitBackend(session, target.cwd).catch(() => {
          if (quitWitness) throw new CodexQuitEvidencePending();
        });
        if (!backend) return;
        await recheck(2_500).catch((error: unknown) => {
          if (quitWitness && !(error instanceof CodexAccountSignedOut))
            throw new CodexQuitEvidencePending(REMOTE_ERROR_CODES.accountUnavailable);
          throw error;
        });
        if (configurationStamp(home, target.cwd) !== config) {
          if (quitWitness) throw new CodexQuitEvidencePending();
          return;
        }
        return { scopedLogin: fingerprint, configuration: JSON.stringify([config, backend]) };
      },
      project,
      readModels,
      recheck,
      prove: (target: ModelTarget): CodexModelExecutionProof | undefined =>
        generation && transferEpoch !== undefined && isCurrentGeneration()
          ? {
              target: { ...target },
              session: new WeakRef(session),
              generation,
              transferEpoch,
              connectionEpoch,
              config: configurationStamp(target.home, target.cwd),
            }
          : undefined,
      matches: (proof: CodexModelExecutionProof | undefined, target: ModelTarget, basis = false) =>
        matches(proof, target, basis) &&
        (proof?.session.deref() === session ||
          ((access.cacheable || access.explicitlyUnrouted) && transferable(proof, target))),
      carries: (proof: CodexModelExecutionProof | undefined, target: ModelTarget) =>
        matches(proof, target) &&
        (proof?.session.deref() === session || (access.cacheable && transferable(proof, target))),
      carriesBinding: (proof: CodexModelExecutionProof | undefined, target: ModelTarget) =>
        matches(proof, target) &&
        (proof?.session.deref() === session ||
          ((access.cacheable || access.explicitlyUnrouted) &&
            !!proof?.target.native_id &&
            proof.target.native_id === target.native_id &&
            transferable(proof, target))),
      local: (proof: CodexModelExecutionProof | undefined, target: ModelTarget) =>
        matches(proof, target) && proof?.session.deref() === session,
    };
  }

  async read(
    session: CodexAppServerSession,
    home: string,
    cwd: string,
    startup?: CodexStartupAccountCheck,
    resident = true,
  ) {
    const observation = await this.observe(session, home, resident, startup);
    const snapshot: CatalogSnapshot = await observation
      .readModels()
      .catch(() => ({ models: [], complete: false }));
    await observation.recheck().catch((error: unknown) => {
      if (startup?.quitWitness && !(error instanceof CodexAccountSignedOut))
        throw new CodexQuitEvidencePending();
      throw error;
    });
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
    const modeIntent = this.#modeIntents.get(id);
    const previousMode =
      modeIntent &&
      instance(modeIntent.next) === instance(target) &&
      modeIntent.next.native_id === target.native_id &&
      sameCombination(modeIntent.next, target)
        ? modeIntent.previous
        : undefined;
    const selection =
      observation.matches(choice, target, basis) ||
      (!!previousMode &&
        action !== "current-turn" &&
        (observation.matches(choice, previousMode) ||
          (observation.matches(choice, target, true) &&
            observation.carriesBinding(binding, previousMode))));
    const requiresChoice = choice && action !== "current-turn" && !selection;
    return {
      selection,
      binding:
        !requiresChoice &&
        (action === "correct-combination"
          ? observation.matches(binding, target, true)
          : action === "current-turn"
            ? observation.local(binding, target)
            : observation.carriesBinding(binding, target) ||
              (!!previousMode && observation.carriesBinding(binding, previousMode))),
      execution: !requiresChoice && observation.carries(execution, target),
    };
  }

  #refusal(
    observation: ModelProofReader,
    snapshot: CatalogSnapshot,
    target: ModelTarget,
    action: CodexModelAction,
    matchesDelivery = true,
    trustedQuitSource = false,
    requireListed = trustedQuitSource,
  ) {
    const { model, effort, service_tier: tier } = target;
    if (!model) return REMOTE_ERROR_CODES.modelUnverified;
    if (observation.refusalPending(model)) return REMOTE_ERROR_CODES.modelUnverified;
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
      ...(trustedQuitSource
        ? { selection: false, binding: true, execution: false }
        : this.#applicable(observation, target, action)),
      ...(requireListed && { execution: false }),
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

  stageFirstImport(target: ModelTarget) {
    this.#firstImport.set(target.id, target);
  }

  hasStagedFirstImport(target: ModelTarget) {
    const source = this.#firstImport.get(target.id);
    return (
      !!source && instance(source) === instance(target) && source.native_id === target.native_id
    );
  }

  stageMode(previous: ModelTarget, next: ModelTarget) {
    const prior = this.#modeIntents.get(previous.id);
    const origin =
      prior &&
      instance(prior.next) === instance(previous) &&
      prior.next.native_id === previous.native_id &&
      sameCombination(prior.next, previous)
        ? prior.previous
        : previous;
    this.#modeIntents.set(previous.id, { previous: origin, next });
  }

  retainQuitBinding(target: ModelTarget, turnId: string) {
    this.#quitBindings.delete(target.id);
    const saved = this.#acceptedTurns.get(target.id);
    if (saved?.turnId === turnId && this.#validQuitBinding(saved.proof, target))
      this.#quitBindings.set(target.id, saved);
    this.#acceptedTurns.delete(target.id);
  }

  async recordQuitSource(session: CodexAppServerSession, target: ModelTarget, turnId: string) {
    const accepted = this.#acceptedTurns.get(target.id);
    if (!accepted || accepted.turnId !== turnId || !accepted.origin) return;
    const proof = accepted.proof;
    const stillOriginal = () =>
      this.#acceptedTurns.get(target.id) === accepted &&
      proof.session.deref() === session &&
      this.#validQuitBinding(proof, target) &&
      this.#identity.current(session, proof.generation) &&
      !modelRefusal(proof.generation, target.model!);
    if (!stillOriginal()) return;
    try {
      const observation = await this.observe(session, target.home, true, {});
      const current = await observation.origin(target);
      if (!current || !stillOriginal() || !sameOrigin(accepted.origin, current)) return;
      return (context: CodexQuitModelContext) =>
        stillOriginal() ? codexQuitModelWitness(current, target, context) : undefined;
    } catch {
      // An interrupted item can still be recorded for manual confirmation.
      return;
    }
  }

  async checkQuitSource(
    session: CodexAppServerSession,
    target: ModelTarget,
    source: CodexQuitModelSource,
    startupProbe: CodexAccountStartupProbe,
  ) {
    this.clearQuitSource(target.id);
    session.on("notification", (value: unknown) => {
      const notification = record(value);
      if (notification?.method !== "account/updated") return;
      const reason = record(notification.params)?.reason;
      invalidateCodexSendAccount(session, reason);
      if (codexAccountUpdateChangesIdentity(reason)) this.accountChanged(session);
    });
    let catalog;
    try {
      catalog = await this.read(
        session,
        target.home,
        target.cwd,
        { startupProbe, quitWitness: true },
        false,
      );
    } catch (error) {
      if (error instanceof CodexQuitEvidencePending) throw error;
      if (error instanceof Error && error.message === REMOTE_ERROR_CODES.accountUnavailable)
        return REMOTE_ERROR_CODES.accountUnavailable;
      throw new CodexQuitEvidencePending();
    }
    const { reason } = await this.#compareQuitSource(catalog, target, source).catch(
      (error: unknown) => {
        if (error instanceof CodexAccountSignedOut)
          return { reason: REMOTE_ERROR_CODES.accountUnavailable };
        throw error;
      },
    );
    if (reason) return reason;
    const stillCurrent = catalog.retainComparableContinuity();
    if (!stillCurrent?.()) throw new CodexQuitEvidencePending();
    // Keep the read-only check bound to this login generation after its connection closes.
    // At most the latest check for each session is needed until the execution connection claims it.
    if (this.#verifiedQuitSources.size >= 50) {
      const oldest = this.#verifiedQuitSources.keys().next();
      if (!oldest.done) this.clearQuitSource(oldest.value);
    }
    this.#verifiedQuitSources.set(target.id, {
      digest: source.witness.digest,
      stillCurrent,
    });
  }

  clearQuitSource(id: string) {
    this.#verifiedQuitSources.delete(id);
  }

  #assertQuitCatalog(
    catalog: Awaited<ReturnType<CodexAccountModelCatalog["read"]>>,
    model: string | null | undefined,
  ) {
    if (model && catalog.denied(model)) return REMOTE_ERROR_CODES.accountRestricted;
    if (
      !model ||
      !catalog.access.verified ||
      !catalog.isLatest() ||
      catalog.refusalPending(model) ||
      catalog.snapshot.ambiguous?.includes(model) ||
      (!catalog.snapshot.complete && !catalog.snapshot.models.some(({ id }) => id === model))
    )
      throw new CodexQuitEvidencePending();
  }

  async #compareQuitSource(
    catalog: Awaited<ReturnType<CodexAccountModelCatalog["read"]>>,
    target: ModelTarget,
    source: CodexQuitModelSource,
  ): Promise<{ origin?: CodexQuitModelOrigin; reason?: RemoteErrorCode }> {
    const before = this.#assertQuitCatalog(catalog, target.model);
    if (before) return { reason: before };
    const origin = await catalog.origin(target, true);
    const after = this.#assertQuitCatalog(catalog, target.model);
    if (after) return { reason: after };
    const witness =
      origin &&
      codexQuitModelWitness(origin, target, {
        ...source.context,
        requestId: source.requestId,
      });
    if (!origin || !witness || witness.digest !== source.witness.digest)
      return { reason: REMOTE_ERROR_CODES.modelUnverified };
    return {
      origin,
      reason: this.#refusal(catalog, catalog.snapshot, target, "reattach", true, true),
    };
  }

  canReopenQuitBinding(target: ModelTarget, turnId: string) {
    const saved = this.#quitBindings.get(target.id);
    return (
      saved?.turnId === turnId &&
      this.#bindings.get(target.id) === saved.proof &&
      this.#validQuitBinding(saved.proof, target)
    );
  }

  #validQuitBinding(proof: CodexModelExecutionProof, target: ModelTarget) {
    return (
      proof.executionCurrent?.() !== false &&
      instance(proof.target) === instance(target) &&
      !!target.native_id &&
      proof.target.native_id === target.native_id &&
      proof.target.workspace === target.workspace &&
      sameCombination(proof.target, target) &&
      !proof.generation.retired &&
      proof.generation.transferable &&
      proof.transferEpoch === proof.generation.transferEpoch &&
      proof.config !== undefined &&
      proof.config === configurationStamp(target.home, target.cwd)
    );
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
      canSaveSelection: () => boolean;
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
      if (!observation.canSaveSelection()) throw new Error(REMOTE_ERROR_CODES.modelUnverified);
    };
    validate();
    return {
      validate,
      commit: () => {
        const proof = observation.prove(target);
        if (proof) {
          this.#choices.set(target.id, proof);
          this.#modeIntents.delete(target.id);
        }
      },
    };
  }

  async prepareDispatch(
    session: CodexAppServerSession,
    target: ModelTarget,
    source: CodexDispatchSource,
    startup?: CodexStartupAccountCheck,
    quitSource?: CodexQuitModelSource,
    restartTransfer?: CodexRestartTransfer,
  ) {
    const { id, model, home, cwd } = target;
    const accountCheck =
      quitSource || startup?.startupProbe === "quit-work"
        ? { ...startup, quitWitness: true }
        : startup;
    const catalog = await this.read(session, home, cwd, accountCheck);
    let deliveryCatalog = catalog;
    const action =
      source.kind === "create" ||
      ((source.kind === "fork" || source.kind === "reattach") && source.firstImport)
        ? "selection"
        : source.kind === "fork"
          ? "reattach"
          : source.kind;
    const choice = this.#choices.get(id);
    let acceptedChoice = choice;
    const binding = this.#bindings.get(id);
    const execution = this.#executions.get(id);
    const priorExecution = model === execution?.target.model ? execution : undefined;
    const config = configurationStamp(home, cwd);
    const revision = this.#settingsRevisions.get(id);
    let origin: CodexQuitModelOrigin | undefined;
    if (!quitSource && source.kind === "next-turn")
      origin = await catalog.origin(target).catch(() => undefined);
    const checkedSource = quitSource && this.#verifiedQuitSources.get(id);
    if (quitSource) {
      const checked = await this.#compareQuitSource(catalog, target, quitSource);
      if (checked.reason) throw new Error(checked.reason);
      origin = checked.origin;
      if (checkedSource?.digest !== quitSource.witness.digest || !checkedSource.stillCurrent())
        throw new CodexQuitEvidencePending();
    }
    const trustedQuitBinding = !!quitSource && source.kind === "reattach";
    const checkTurnMode = async (current: typeof catalog) => {
      if (source.kind !== "next-turn" || !source.turnMode) return;
      await requireCodexTurnMode(session, source.turnMode, true);
      await current.recheck();
    };
    const validate = () => {
      try {
        catalog.assertCurrent();
        deliveryCatalog.assertCurrent();
      } catch (error) {
        if (accountCheck?.quitWitness) throw CodexQuitEvidencePending.from(error);
        throw error;
      }
      if (deliveryCatalog.access.loggedOut && source.kind === "reattach")
        throw new Error(REMOTE_ERROR_CODES.accountUnavailable);
      if (accountCheck?.quitWitness) {
        const reason = this.#assertQuitCatalog(deliveryCatalog, model);
        if (reason) throw new Error(reason);
      }
      if (!deliveryCatalog.access.verified) throw new Error(REMOTE_ERROR_CODES.modelUnverified);
      if (
        !deliveryCatalog.isLatest() ||
        (quitSource && !checkedSource?.stillCurrent()) ||
        (restartTransfer &&
          !restartTransfer.matchesReceiver(target, deliveryCatalog.catalogGeneration)) ||
        configurationStamp(home, cwd) !== config ||
        (action !== "current-turn" &&
          (this.#choices.get(id) !== choice || this.#settingsRevisions.get(id) !== revision)) ||
        this.#bindings.get(id) !== binding
      ) {
        if (accountCheck?.quitWitness) throw new CodexQuitEvidencePending();
        throw new Error(REMOTE_ERROR_CODES.modelUnverified);
      }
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
      const reason = this.#refusal(
        deliveryCatalog,
        deliveryCatalog.snapshot,
        target,
        action,
        true,
        trustedQuitBinding,
        !!quitSource || restartTransfer?.requireListed,
      );
      if (reason)
        throw new Error(
          source.kind === "fork" && reason === "unsupported-model"
            ? REMOTE_ERROR_CODES.modelUnverified
            : reason,
        );
    };
    if (source.kind === "next-turn" && source.turnMode) await checkTurnMode(catalog);
    validate();
    const consumed = new Map<string, () => boolean>();
    let confirmedExecution: CodexModelExecutionProof | undefined;
    let acceptedBinding: CodexModelExecutionProof | undefined;
    return {
      model,
      models: catalog.models,
      accountWitness: (executionCurrent?: () => boolean) =>
        deliveryCatalog.accountWitness(target, config, executionCurrent),
      consume: (step: string) => {
        validate();
        if (consumed.has(step)) throw new Error(REMOTE_ERROR_CODES.modelUnverified);
        const writtenCatalog = deliveryCatalog;
        const basis = {};
        consumed.set(step, () => !!model && writtenCatalog.refusal(model, basis, "denied"));
      },
      reject: (step: string) => consumed.get(step)?.() ?? false,
      refusal: (basis: object, state?: "pending" | "denied") =>
        !!model && consumed.size > 0 && catalog.refusal(model, basis, state),
      acceptTurn: (turnId: string, executionCurrent: () => boolean) => {
        if (!model || !consumed.size) return;
        const proof = catalog.prove(target);
        if (proof) {
          acceptedBinding = { ...proof, executionCurrent };
          if (this.#settingsRevisions.get(id) === revision && this.#choices.get(id) === choice) {
            if (choice && this.#applicable(catalog, target, action).selection) {
              this.#choices.set(id, proof);
              acceptedChoice = proof;
            }
            this.#modeIntents.delete(id);
          }
          this.#bindings.set(id, acceptedBinding);
          this.#acceptedTurns.set(id, { turnId, proof: acceptedBinding, origin });
          this.#quitBindings.delete(id);
        }
      },
      invalidateBinding: () => {
        const current = this.#bindings.get(id);
        if (current === (acceptedBinding ?? binding)) this.#bindings.delete(id);
        if (acceptedBinding && this.#acceptedTurns.get(id)?.proof === acceptedBinding)
          this.#acceptedTurns.delete(id);
      },
      invalidateRefusalSource: () => {
        const changedBinding = this.#bindings.get(id);
        let invalidated = false;
        if (changedBinding && changedBinding === (acceptedBinding ?? binding)) {
          this.#bindings.delete(id);
          invalidated = true;
        }
        if (acceptedBinding && this.#acceptedTurns.get(id)?.proof === acceptedBinding)
          this.#acceptedTurns.delete(id);
        if (acceptedBinding && this.#quitBindings.get(id)?.proof === acceptedBinding)
          this.#quitBindings.delete(id);
        const existingChoice = this.#choices.get(id);
        if (
          source.kind === "next-turn" &&
          existingChoice &&
          existingChoice === acceptedChoice &&
          this.#settingsRevisions.get(id) === revision
        ) {
          this.#choices.delete(id);
          invalidated = true;
        }
        const existingExecution = this.#executions.get(id);
        if (
          existingExecution &&
          (existingExecution === confirmedExecution || existingExecution === priorExecution)
        ) {
          this.#executions.delete(id);
          invalidated = true;
        }
        return invalidated;
      },
      prepareBinding: (bound: ModelTarget, staged: boolean, pendingMode?: string | null) => {
        validate();
        if (bound.model && catalog.denied(bound.model))
          throw new Error(REMOTE_ERROR_CODES.accountRestricted);
        if (bound.model && catalog.refusalPending(bound.model))
          throw new Error(REMOTE_ERROR_CODES.modelUnverified);
        if (model && !staged && source.kind === "reattach" && !sameCombination(target, bound))
          throw new Error(REMOTE_ERROR_CODES.modelUnverified);
        const delegated = !model && (source.kind === "create" || source.kind === "reattach");
        if (delegated) {
          const reason = this.#refusal(catalog, catalog.snapshot, bound, "selection");
          if (reason)
            throw new Error(
              source.kind === "reattach" && reason === "unsupported-model"
                ? REMOTE_ERROR_CODES.modelUnverified
                : reason,
            );
        }
        const proof = catalog.prove(bound);
        const selected =
          (source.kind === "create" && source.request.model) ||
          (bound.id === target.id && choice && this.#applicable(catalog, target, action).selection)
            ? source.kind === "create" || !staged
              ? proof
              : catalog.prove({ ...target, native_id: bound.native_id })
            : undefined;
        return () => {
          validate();
          if (!proof) return;
          this.#bindings.set(bound.id, proof);
          this.#firstImport.delete(id);
          if (delegated && pendingMode !== undefined && pendingMode !== bound.mode)
            this.stageMode(bound, { ...bound, mode: pendingMode });
          if (selected) {
            this.#choices.set(bound.id, selected);
            this.#modeIntents.delete(id);
          }
        };
      },
      prepareAccountObservation: catalog.prepareAccountObservation,
      recheck: async () => {
        const fresh = await this.read(session, home, cwd, accountCheck);
        catalog.assertCurrent();
        if (fresh.catalogGeneration !== catalog.catalogGeneration)
          throw new Error(REMOTE_ERROR_CODES.modelUnverified);
        if (quitSource) {
          const { reason } = await this.#compareQuitSource(fresh, target, quitSource);
          if (reason) throw new Error(reason);
        }
        await checkTurnMode(fresh);
        deliveryCatalog = fresh;
        validate();
      },
      revoke: () => {
        if (confirmedExecution && this.#executions.get(id) === confirmedExecution)
          this.#executions.delete(id);
      },
      confirm: () => {
        if (
          !model ||
          !consumed.size ||
          !acceptedBinding ||
          this.#bindings.get(id) !== acceptedBinding ||
          acceptedBinding.executionCurrent?.() !== true ||
          configurationStamp(home, cwd) !== config ||
          catalog.denied(model) ||
          catalog.refusalPending(model) ||
          this.#choices.get(id) !== acceptedChoice ||
          this.#settingsRevisions.get(id) !== revision
        )
          return;
        const proof = catalog.prove(target);
        if (proof) {
          this.#executions.set(id, proof);
          confirmedExecution = proof;
        }
      },
    };
  }
}

type CodexModelExecutionProof = {
  target: ModelTarget;
  session: WeakRef<CodexAppServerSession>;
  generation: ModelLogin;
  transferEpoch: number;
  connectionEpoch: number | undefined;
  config?: string;
  executionCurrent?: () => boolean;
};

export function isCodexAccountModelRejection(error: unknown): boolean {
  return (
    error instanceof CodexAppServerError &&
    codexAccountModelRejection(
      error.data,
      [400, -32600, -32602].includes(error.code ?? 0) ? error.message : undefined,
    )
  );
}

/** Only the native reply to this guarded physical write can deny its model. */
export async function requestCodexModelWrite(
  session: Pick<CodexAppServerSession, "request">,
  method: string,
  params: unknown,
  beforeWrite: () => void,
  onRefusal: ((step: string) => void) | undefined,
  timeout?: number,
  onResult?: (result: unknown) => void,
  source?: EffectSourceCheck,
) {
  let written = false;
  try {
    const write = () => {
      beforeWrite();
      written = true;
    };
    return await (onResult || source
      ? session.request(method, params, write, timeout, source, onResult)
      : session.request(method, params, write, timeout));
  } catch (error) {
    if (written && isCodexAccountModelRejection(error)) onRefusal?.(method);
    throw error;
  }
}
