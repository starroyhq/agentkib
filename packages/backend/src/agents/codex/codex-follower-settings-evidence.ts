import path from "node:path";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import {
  assertReadDeliveryExecutables,
  executableEvidenceUnavailable,
  observeReadDeliveryExecutables,
  observeReadDeliveryFile,
} from "../../sessions/read-delivery-executable";
import {
  captureReadDeliverySettings,
  readDeliveryObservation,
} from "../../sessions/read-delivery-observation";
import {
  assertReadDeliveryDirectory,
  requireReadDeliveryDirectory,
  type ReadDeliveryDirectoryIdentity,
} from "../../sessions/read-delivery-source";
import type { CodexAppServerReader } from "./codex-app-server";
import { CodexCatalogCache } from "./codex-catalog-cache";
import { projectManagedModels, type ManagedModelOption } from "./codex-managed-models";
import { codexBundledExecutableEntries } from "./codex-executable";
import { publishCodexReadFacts } from "./codex-follower-read-evidence";
import type { CodexFollowerBridge } from "./codex-follower-bridge";
import type { CodexFollowerState, FollowerModelSettings } from "./codex-follower-state";
import { sampleCodexCredentialFile } from "./codex-send-auth";

type Readback = {
  dataDir: string;
  sessionId: string;
  value?: { signature: string };
};
type SettingsReader = Pick<CodexFollowerBridge, "readModelSettings">;
const readbacks = new WeakMap<SettingsReader, Readback>();

export async function publishFollowerSettingsReadback(
  bridge: CodexFollowerBridge,
  state: CodexFollowerState,
  settings: FollowerModelSettings | null,
): Promise<void> {
  const readback = readbacks.get(bridge);
  if (!readback || bridge.selectedState !== state) return;
  const signature = JSON.stringify(
    settings && [settings.model, settings.effort, settings.modelProvider],
  );
  if (readback.value?.signature === signature) return;
  await publishCodexReadFacts(readback.dataDir, readback.sessionId, () => {
    if (bridge.selectedState === state) readback.value = { signature };
  });
}

type CatalogInput = Readonly<{
  executable: string;
  home: string;
  cwd: string;
  settings: Pick<FollowerModelSettings, "modelProvider">;
}>;
type CatalogVerdict = "available" | "empty" | "provider-mismatch";
type CatalogState = Readonly<{ verdict: CatalogVerdict }>;
type CatalogOwner = { observed?: CatalogSource; published?: CatalogSource };
type CatalogSource = Readonly<{
  key: string;
  stamp: string;
  request: CatalogInput;
  proof: ReturnType<typeof observeReadDeliveryExecutables>;
  directory: ReadDeliveryDirectoryIdentity;
  configs: readonly ConfigInput[];
  owner: CatalogOwner;
  state: { result?: CatalogState; content?: object; pending?: CatalogResult };
}>;
type CatalogResult = Readonly<{
  source: CatalogSource;
  models: readonly ManagedModelOption[];
  verdict: CatalogState;
  content: object;
}>;

function catalogInputs({ executable, home, cwd, settings }: CatalogInput) {
  return JSON.stringify([executable, home, cwd, settings.modelProvider]);
}

type ConfigInput = ReturnType<typeof sampleConfigInput>;

function sampleConfigInput(file: string) {
  const sample = observeReadDeliveryFile(file);
  let destination = file;
  if (sample.physical) destination = sample.physical;
  else if (sample.absent) {
    // Existing parent aliases identify the same absent file as well as an existing one.
    try {
      destination = path.join(canonicalize(path.dirname(file)), path.basename(file));
    } catch {
      // The cwd and logical file entry still bind a missing or inaccessible parent.
    }
  }
  return {
    proof: sample.proof,
    destination: lexicalPathIdentity(destination),
    entity: sample.stat && `${sample.stat.dev}:${sample.stat.ino}`,
    stamp: sample.targetStamp ?? sample.proof[0]?.[1],
  };
}

/** A model list may be reused, but only its producer may admit or replace it. */
export class CodexFollowerSettingsEvidence {
  readonly #catalog = new CodexCatalogCache<CatalogResult>();
  // Keep semantic evidence independently of the LRU. Entries or live observations
  // retain their owners; unused generations cannot keep the registry alive.
  readonly #sources = new Map<string, WeakRef<CatalogOwner>>();
  readonly #cleanup = new FinalizationRegistry<readonly [string, WeakRef<CatalogOwner>]>(
    ([key, reference]) => {
      if (this.#sources.get(key) === reference) this.#sources.delete(key);
    },
  );
  #sequence = 0;

  constructor(
    readonly dataDir: string,
    private readonly server: Pick<CodexAppServerReader, "requestMany">,
  ) {}

  source(request: CatalogInput): CatalogSource {
    const { executable, home, cwd } = request;
    const paths = [executable, ...codexBundledExecutableEntries([executable])];
    const directory = requireReadDeliveryDirectory("execution-directory", cwd);
    const credentials = sampleCodexCredentialFile(home);
    if (!credentials.proof || (!credentials.absent && !credentials.stat?.isFile()))
      throw executableEvidenceUnavailable();
    let proof: CatalogSource["proof"];
    let configs: CatalogSource["configs"];
    try {
      configs = [
        sampleConfigInput(path.join(home, "config.toml")),
        sampleConfigInput(path.join(cwd, ".codex", "config.toml")),
      ];
      proof = Object.freeze([
        ...observeReadDeliveryExecutables(paths),
        ...configs.flatMap((config) => config.proof),
        ...credentials.proof,
      ]);
    } catch {
      throw executableEvidenceUnavailable();
    }
    this.#invalidateChangedSources(proof, configs);
    const key = catalogInputs(request);
    const stamp = JSON.stringify([proof, directory.identity, directory.canonical]);
    const existing = this.#sources.get(key)?.deref();
    if (existing?.observed?.stamp === stamp) return existing.observed;
    const owner: CatalogOwner = existing ?? {};
    const source = Object.freeze({
      key: String(++this.#sequence),
      stamp,
      request: Object.freeze({
        ...request,
        settings: Object.freeze({ modelProvider: request.settings.modelProvider }),
      }),
      proof,
      directory,
      configs,
      owner,
      state: {},
    });
    owner.observed = source;
    if (existing) {
      void publishCodexReadFacts(this.dataDir, undefined, () => {
        owner.published = source;
      });
    } else {
      owner.published = source;
      const reference = new WeakRef(owner);
      this.#sources.set(key, reference);
      this.#cleanup.register(owner, [key, reference]);
    }
    return source;
  }

  /** A shared physical input changes every source that observed that input. */
  #invalidateChangedSources(
    proof: CatalogSource["proof"],
    configs: CatalogSource["configs"],
  ): void {
    const current = new Map(proof);
    for (const reference of this.#sources.values()) {
      const owner = reference.deref();
      const observed = owner?.observed;
      if (!owner || !observed) continue;
      const changed =
        observed.proof.some(
          ([entry, stamp]) => current.has(entry) && current.get(entry) !== stamp,
        ) ||
        observed.configs.some((before) =>
          configs.some(
            (now) =>
              (before.destination === now.destination ||
                (before.entity !== undefined && before.entity === now.entity)) &&
              before.stamp !== now.stamp,
          ),
        );
      if (changed) {
        owner.observed = undefined;
        owner.published = undefined;
      }
    }
  }

  /** Bind the inputs before target validation so an unavailable entry has an absence witness. */
  capture(source: CatalogSource, bridge: SettingsReader, sessionId: string) {
    const protectedRead = readDeliveryObservation.getStore() !== undefined;
    let currentReadback = () => true;
    let currentCatalog = () => true;
    if (protectedRead)
      captureReadDeliverySettings({
        proof: source.proof,
        current: () =>
          this.#current(source) &&
          this.#directoryCurrent(source) &&
          currentReadback() &&
          currentCatalog(),
      });

    return async () => {
      const readback = readbacks.get(bridge) ?? { dataDir: this.dataDir, sessionId };
      readbacks.set(bridge, readback);
      const [observed, catalog] = await Promise.all([
        bridge.readModelSettings(() => {
          const first = readback.value;
          currentReadback = () => readback.value === first;
        }),
        this.#read(source).then(
          (catalog) => {
            currentCatalog = () =>
              source.state.result === catalog.verdict &&
              (!source.state.pending || source.state.pending.verdict === catalog.verdict);
            if (!currentCatalog()) throw executableEvidenceUnavailable();
            return catalog;
          },
          (error: unknown) => {
            const prior = source.state.result;
            currentCatalog = () => !source.state.pending && source.state.result === prior;
            throw error;
          },
        ),
      ]);
      this.#assertSource(source);
      if (!currentCatalog() || (!protectedRead && !this.#contentsCurrent(source, catalog)))
        throw executableEvidenceUnavailable();
      return [observed, structuredClone(catalog.models)] as const;
    };
  }

  async refresh(source: CatalogSource) {
    const result = await this.#read(source, true);
    this.#assertSource(source);
    if (result.verdict.verdict === "provider-mismatch")
      throw new Error("follower-operation-unverified");
    return {
      models: structuredClone(result.models),
      current: () => this.#contentsCurrent(source, result),
    };
  }

  matches(source: CatalogSource, request: CatalogInput): boolean {
    if (catalogInputs(source.request) !== catalogInputs(request)) return false;
    try {
      this.#assertSource(source);
      return true;
    } catch {
      return false;
    }
  }

  #current(source: CatalogSource): boolean {
    return source.owner.observed === source && source.owner.published === source;
  }

  #directoryCurrent(source: CatalogSource): boolean {
    try {
      assertReadDeliveryDirectory(source.directory);
      return true;
    } catch {
      return false;
    }
  }

  #contentsCurrent(source: CatalogSource, result: CatalogResult): boolean {
    return (
      this.#current(source) &&
      source.state.content === result.content &&
      (!source.state.pending || source.state.pending.content === result.content)
    );
  }

  #assertSource(source: CatalogSource): void {
    if (!this.#current(source)) throw executableEvidenceUnavailable();
    assertReadDeliveryExecutables(source.proof);
    assertReadDeliveryDirectory(source.directory);
  }

  #read(source: CatalogSource, force = false): Promise<CatalogResult> {
    if (!this.#current(source)) throw executableEvidenceUnavailable();
    const load = async (observed: (value: CatalogResult) => void) => {
      this.#assertSource(source);
      let observedCatalog: CatalogResult | undefined;
      const collect = ({ models, verdict }: RawCatalog) => {
        this.#assertSource(source);
        const prior = source.state.result;
        const cached = this.#catalog.peek(source.key);
        return Object.freeze({
          source,
          models,
          verdict: prior?.verdict === verdict ? prior : Object.freeze({ verdict }),
          content:
            cached && JSON.stringify(models) === JSON.stringify(cached.models)
              ? cached.content
              : {},
        });
      };
      const terminal = await readCodexFollowerCatalog(this.server, source.request, (sample) => {
        if (observedCatalog) return;
        observedCatalog = collect(sample);
        observed(observedCatalog);
      });
      return observedCatalog ?? collect(terminal);
    };
    const publish = (store: () => void, result: CatalogResult) => {
      const state = source.state;
      state.pending = result;
      // The key is shared by every matching thread. Only a changed qualifier
      // invalidates existing capability observations; form readers get the new list.
      const pending = publishCodexReadFacts(this.dataDir, undefined, () => {
        if (!this.#current(source)) return;
        state.result = result.verdict;
        state.content = result.content;
        store();
      });
      if (pending)
        return pending.finally(() => {
          state.pending = undefined;
        });
      state.pending = undefined;
    };
    return force
      ? this.#catalog.refresh(source.key, load, publish)
      : this.#catalog.read(source.key, load, publish);
  }
}

type RawCatalog = { models: readonly ManagedModelOption[]; verdict: CatalogVerdict };

function readCatalogProvider(result: unknown): string {
  const config = result && typeof result === "object" && "config" in result ? result.config : null;
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error("follower-operation-unverified");
  const provider = ("model_provider" in config ? config.model_provider : null) ?? "openai";
  if (typeof provider !== "string") throw new Error("follower-operation-unverified");
  return provider;
}

function projectCatalog(provider: string, expected: string, result: unknown): RawCatalog {
  if (provider !== expected) return { models: [], verdict: "provider-mismatch" };
  const models = projectManagedModels(result);
  return { models, verdict: models.length ? "available" : "empty" };
}

async function readCodexFollowerCatalog(
  server: Pick<CodexAppServerReader, "requestMany">,
  { executable, home, cwd, settings }: CatalogInput,
  observed: (value: RawCatalog) => void,
): Promise<RawCatalog> {
  const expectedProvider = settings.modelProvider;
  let provider: string | undefined;
  let projection: RawCatalog | undefined;
  const finish = (result: RawCatalog) => {
    projection = result;
    observed(result);
  };
  const [configResult, modelsResult] = await server.requestMany(
    executable,
    cwd,
    home,
    [
      ["config/read", { cwd }],
      ["model/list", { limit: 100 }],
    ],
    (index, result) => {
      if (index === 0) {
        provider = readCatalogProvider(result);
        if (provider !== expectedProvider)
          finish(projectCatalog(provider, expectedProvider, undefined));
      } else if (provider !== undefined && provider === expectedProvider) {
        finish(projectCatalog(provider, expectedProvider, result));
      }
    },
  );
  return (
    projection ?? projectCatalog(readCatalogProvider(configResult), expectedProvider, modelsResult)
  );
}
