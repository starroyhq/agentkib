import { statSync } from "node:fs";
import { codexCredentialVersion } from "./codex-send-auth";
import { observeReadDeliveryDirectory } from "../../sessions/read-delivery-source";

type LoadCatalog<T> = (observed: (value: T) => void) => Promise<T>;

/**
 * The last model catalog Codex returned, per CLI build, login file version and directory.
 *
 * Reading a catalog without a running session starts a whole app-server, and
 * that process may first refresh the shared `models_cache.json` from the
 * network. A read therefore answers at once with the catalog it holds and, once
 * that is older than `freshMs`, refreshes it in the background. Only the first
 * read for a key waits for Codex. A failed refresh keeps the last catalog.
 *
 * Callers still check a selection against the live catalog before a turn or a
 * settings change, so an older list is only ever a display.
 */
export class CodexCatalogCache<T> {
  readonly #entries = new Map<string, { value: T; at: number }>();
  readonly #loading = new Map<string, Promise<T>>();
  readonly #waiting: Array<() => void> = [];
  #active = 0;

  constructor(
    readonly maxConcurrentLoads = Infinity,
    readonly freshMs = 5 * 60_000,
    readonly maxEntries = 32,
    readonly now: () => number = Date.now,
  ) {}

  coalesce(key: string, load: () => Promise<T>): Promise<T> {
    return this.#load(key, load, () => undefined);
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  peek(key: string): T | undefined {
    return this.#entries.get(key)?.value;
  }

  peekFresh(key: string): T | undefined {
    const entry = this.#entries.get(key);
    if (!entry || this.now() - entry.at >= this.freshMs) return;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T): void {
    this.#entries.delete(key);
    this.#entries.set(key, { value, at: this.now() });
    while (this.#entries.size > this.maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  read(
    key: string,
    load: LoadCatalog<T>,
    publish?: (store: () => void, value: T) => Promise<void> | undefined,
  ): Promise<T> {
    const entry = this.#entries.get(key);
    if (!entry) return this.#load(key, load, publish);
    // Keep the most recently used key last, so eviction drops the oldest one.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    if (this.now() - entry.at >= this.freshMs)
      this.#load(key, load, publish).catch(() => {
        // The last catalog stays in place until a refresh succeeds.
      });
    return Promise.resolve(entry.value);
  }

  /** A control preflight waits its turn and always makes a new native request. */
  refresh(
    key: string,
    load: LoadCatalog<T>,
    publish: (store: () => void, value: T) => Promise<void> | undefined,
  ): Promise<T> {
    return this.#load(key, load, publish, true);
  }

  clear(): void {
    this.#entries.clear();
  }

  #load(
    key: string,
    load: LoadCatalog<T>,
    publish: ((store: () => void, value: T) => Promise<void> | undefined) | undefined,
    force = false,
  ): Promise<T> {
    const running = this.#loading.get(key);
    if (running && !force) return running;
    // Queue a forced read behind the current load and publication, including a failed load.
    const ready = running
      ? running.then(
          () => {},
          () => {},
        )
      : Promise.resolve();
    const settle = (value: T) => {
      const store = () => this.set(key, value);
      if (!publish) store();
      return Promise.resolve(publish?.(store, value)).then(() => value);
    };
    let observation: Promise<T> | undefined;
    const observe = (value: T) => {
      // A native observation can be conclusive before process cleanup.
      // The next forced load still waits for both cleanup and publication.
      observation ??= settle(value);
      void observation.catch(() => {});
    };
    const pending = ready
      .then(() => this.#readWithSlot(() => load(observe)))
      .then(
        (value) => observation ?? settle(value),
        (error: unknown) => {
          if (observation) return observation;
          throw error;
        },
      )
      .finally(() => {
        if (this.#loading.get(key) === pending) this.#loading.delete(key);
      });
    this.#loading.set(key, pending);
    return pending;
  }

  async #readWithSlot(load: () => Promise<T>): Promise<T> {
    if (this.#active >= this.maxConcurrentLoads)
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    else this.#active++;
    try {
      return await load();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#active--;
    }
  }
}

/** A catalog also belongs to the login generation under which the CLI listed it. */
export function codexCatalogKey(
  executable: string,
  home: string,
  cwd: string,
  accountScope = "unverified",
): string {
  const info = statSync(executable);
  const cwdProof = observeReadDeliveryDirectory("execution-directory", cwd);
  return JSON.stringify([
    executable,
    info.mtimeMs,
    info.size,
    home,
    cwd,
    cwdProof,
    codexCredentialVersion(home),
    accountScope,
  ]);
}
