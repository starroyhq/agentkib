import path from "node:path";
import {
  assertReadDeliveryExecutables,
  executableEvidenceUnavailable,
  observeReadDeliveryExecutables,
} from "../../sessions/read-delivery-executable";
import {
  captureReadDeliverySettings,
  readDeliveryObservation,
} from "../../sessions/read-delivery-observation";
import type { CodexAppServerReader } from "./codex-app-server";
import { CodexCatalogCache } from "./codex-catalog-cache";
import { projectManagedModels } from "./codex-managed-models";
import { codexBundledExecutableEntries } from "./codex-executable";
import { publishCodexReadFacts } from "./codex-follower-read-evidence";
import type { CodexFollowerBridge } from "./codex-follower-bridge";
import type { CodexFollowerState, FollowerModelSettings } from "./codex-follower-state";

/** A positive config reply choosing a different provider is distinct from a failed refresh. */
class CodexFollowerCatalogProviderMismatch extends Error {
  constructor() {
    super("follower-operation-unverified");
  }
}

type Readback = {
  dataDir: string;
  sessionId: string;
  value?: { signature: string };
};
const readbacks = new WeakMap<CodexFollowerBridge, Readback>();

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
    readback.value = { signature };
  });
}

type SettingsSource = {
  sessionId: string;
  home: string;
  cwd: string;
  executable: string;
  bridge: CodexFollowerBridge;
};
type CatalogObservation<T> = { models: T[]; epoch: object };

export class CodexFollowerSettingsEvidence<T> {
  readonly #catalog = new CodexCatalogCache<CatalogObservation<T>>();
  readonly #missing = new Map<string, object>();

  constructor(readonly dataDir: string) {}

  /** Bind the inputs before target validation so an unavailable entry has an absence witness. */
  capture(source: SettingsSource) {
    const { bridge, sessionId, home, cwd, executable } = source;
    const paths = [
      executable,
      ...codexBundledExecutableEntries([executable]),
      path.join(home, "auth.json"),
      path.join(home, "config.toml"),
      path.join(cwd, ".codex", "config.toml"),
    ];
    let proof: ReturnType<typeof observeReadDeliveryExecutables>;
    try {
      proof = observeReadDeliveryExecutables(paths);
    } catch {
      throw executableEvidenceUnavailable();
    }
    const protectedRead = readDeliveryObservation.getStore() !== undefined;
    let currentReadback = () => true;
    let currentCatalog = () => true;
    if (protectedRead)
      captureReadDeliverySettings({ proof, current: () => currentReadback() && currentCatalog() });

    return async (catalogKey: string, load: () => Promise<T[]>) => {
      const key = JSON.stringify([catalogKey, proof]);
      const readback = readbacks.get(bridge) ?? { dataDir: this.dataDir, sessionId };
      readbacks.set(bridge, readback);
      let readbackProof = () => true;
      let catalogProof = () => true;
      try {
        const [observed, catalog] = await Promise.all([
          bridge.readModelSettings(() => {
            const first = readback.value;
            readbackProof = () => readback.value === first;
          }),
          this.#catalog
            .read(
              key,
              async () => {
                let models: T[];
                try {
                  models = await load();
                } catch (error) {
                  if (!(error instanceof CodexFollowerCatalogProviderMismatch)) throw error;
                  models = [];
                }
                assertReadDeliveryExecutables(proof);
                const prior = this.#catalog.peek(key);
                const epoch =
                  prior && Boolean(prior.models.length) === Boolean(models.length)
                    ? prior.epoch
                    : {};
                return { models, epoch };
              },
              (store) =>
                publishCodexReadFacts(this.dataDir, sessionId, () => {
                  this.#missing.delete(key);
                  store();
                }),
            )
            .then(
              (catalog) => {
                catalogProof = () => this.#catalog.peek(key)?.epoch === catalog.epoch;
                return catalog;
              },
              (error: unknown) => {
                const absent = this.#missing.get(key) ?? {};
                this.#missing.delete(key);
                this.#missing.set(key, absent);
                if (this.#missing.size > this.#catalog.maxEntries) {
                  const oldest = this.#missing.keys().next().value;
                  if (oldest !== undefined) this.#missing.delete(oldest);
                }
                catalogProof = () => this.#missing.get(key) === absent && !this.#catalog.peek(key);
                throw error;
              },
            ),
        ]);
        return [observed, catalog.models] as const;
      } finally {
        currentReadback = readbackProof;
        currentCatalog = catalogProof;
      }
    };
  }
}

export async function readCodexFollowerCatalog(
  server: CodexAppServerReader,
  executable: string,
  home: string,
  cwd: string,
  modelProvider: string,
) {
  const [configResult, modelsResult] = await server.requestMany(executable, cwd, home, [
    ["config/read", { cwd }],
    ["model/list", { limit: 100 }],
  ]);
  const config =
    configResult && typeof configResult === "object" && "config" in configResult
      ? configResult.config
      : null;
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error("follower-operation-unverified");
  const provider = ("model_provider" in config ? config.model_provider : null) ?? "openai";
  if (typeof provider !== "string") throw new Error("follower-operation-unverified");
  if (provider !== modelProvider) throw new CodexFollowerCatalogProviderMismatch();
  return projectManagedModels(modelsResult);
}
