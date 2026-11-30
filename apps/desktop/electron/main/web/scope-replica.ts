import {
  REMOTE_ERROR_CODES,
  type ScopeRegistry,
  type ScopeStamp,
  type ScopeVersion,
} from "@agentkib/runtime-protocol";
import { RuntimeUnavailableError } from "../runtime-host";

type ReplicaState =
  | { kind: "empty" | "stale" }
  | { kind: "fresh"; snapshot: ScopeRegistry }
  | { kind: "loading"; result: Promise<ScopeRegistry> };

interface Connection extends ScopeStamp {
  digest?: { value: string; request: number; registry: number };
  notice?: Promise<void>;
}

function unavailable() {
  return new RuntimeUnavailableError(new Error(REMOTE_ERROR_CODES.runtimeUnavailable));
}

/** The replica holds registrations only. Session ownership stays with the runtime. */
export class HostScopeReplica {
  #connection?: Connection;
  #state: ReplicaState = { kind: "empty" };
  #nextRequest = 0;
  #leases = new WeakMap<ScopeRegistry, Connection>();

  constructor(
    private readonly options: {
      registry: () => Promise<ScopeRegistry>;
      version: () => Promise<ScopeVersion>;
      onChange?: () => void;
    },
  ) {}

  connect(boot: string) {
    if (this.#connection?.boot === boot) return;
    this.#connection = { boot, registry: 0, attribution: 0 };
    this.#state = { kind: "empty" };
  }

  disconnect() {
    this.#connection = undefined;
    this.#state = { kind: "empty" };
  }

  watermark(): ScopeStamp | undefined {
    const connection = this.#connection;
    if (!connection?.registry || !connection.attribution) return;
    const { boot, registry, attribution } = connection;
    return { boot, registry, attribution };
  }

  observe(stamp: ScopeStamp): boolean {
    const connection = this.#connection;
    if (!connection || stamp.boot !== connection.boot) return false;
    const registrationNotice = stamp.registry > connection.registry;
    const advanced = this.#remember(connection, stamp);
    if (registrationNotice) this.#checkNotice(connection);
    return advanced;
  }

  observeProof(stamp: ScopeStamp): void {
    const connection = this.#connection;
    if (!connection || stamp.boot !== connection.boot) return;
    // The first proof seeds a watermark. No registration snapshot has been
    // leased on this connection yet, so there is no previous digest to confirm.
    if (!connection.registry) this.#remember(connection, stamp);
    else this.observe(stamp);
  }

  get pendingRegistrationNotice() {
    return this.#connection?.notice;
  }

  current(): ScopeRegistry | Promise<ScopeRegistry> {
    const connection = this.#connection;
    if (!connection) throw unavailable();
    if (this.#state.kind === "fresh") return this.#state.snapshot;
    if (this.#state.kind === "loading") return this.#state.result;

    const request = ++this.#nextRequest;
    const result = Promise.resolve()
      .then(this.options.registry)
      .then((registry) => {
        if (!this.#accept(connection, registry, request) || connection !== this.#connection)
          throw unavailable();
        const snapshot = { ...registry };
        this.#leases.set(snapshot, connection);
        this.#state = { kind: "fresh", snapshot };
        return snapshot;
      })
      .catch((error: unknown) => {
        if (this.#state.kind === "loading" && this.#state.result === result) {
          this.#state = { kind: connection.registry ? "stale" : "empty" };
        }
        throw error;
      });
    this.#state = { kind: "loading", result };
    return result;
  }

  async confirm(snapshot: ScopeRegistry): Promise<boolean> {
    const connection = this.#connection;
    if (!connection || this.#leases.get(snapshot) !== connection) return false;
    const version = await this.#readVersion(connection);
    return (
      connection === this.#connection &&
      version?.digest === snapshot.digest &&
      connection.digest?.value === snapshot.digest
    );
  }

  /** Authorization without a backend proof must check the version after its last awaited read. */
  verifiedCurrent(): Promise<ScopeRegistry> {
    return this.#verifiedRegistry(false);
  }

  /** Match catalog proofs against the current attribution even when registrations have not changed. */
  verifiedCatalogScope(): Promise<ScopeRegistry> {
    return this.#verifiedRegistry(true);
  }

  async #verifiedRegistry(includeAttribution: boolean): Promise<ScopeRegistry> {
    const connection = this.#connection;
    if (!connection || !(await this.#readVersion(connection))) throw unavailable();
    if (connection !== this.#connection) throw unavailable();
    const snapshot = await this.current();
    if (
      connection !== this.#connection ||
      this.#state.kind !== "fresh" ||
      this.#state.snapshot !== snapshot
    )
      throw unavailable();
    return includeAttribution ? { ...snapshot, attribution: connection.attribution } : snapshot;
  }

  async #readVersion(connection: Connection): Promise<ScopeVersion | undefined> {
    const request = ++this.#nextRequest;
    let version: ScopeVersion;
    try {
      version = await this.options.version();
    } catch {
      if (
        connection === this.#connection &&
        this.#state.kind === "fresh" &&
        (connection.digest?.request ?? 0) < request
      )
        this.#state = { kind: "stale" };
      throw unavailable();
    }
    if (this.#accept(connection, version, request)) return version;
  }

  #checkNotice(connection: Connection) {
    if (connection.notice) return;
    const registry = connection.registry;
    const settle = () => {
      connection.notice = undefined;
      if (connection !== this.#connection || connection.digest?.registry === connection.registry)
        return;
      if (connection.registry > registry) {
        this.#checkNotice(connection);
        return connection.notice;
      }
      // No current digest could be confirmed. Drop streams which may contain old scope.
      this.options.onChange?.();
    };
    connection.notice = this.#readVersion(connection).then(settle, settle);
  }

  #accept(connection: Connection, version: ScopeVersion, request: number): boolean {
    if (connection !== this.#connection) return false;
    if (typeof version.digest !== "string" || !version.digest) return false;
    if (connection.boot !== version.boot) {
      this.disconnect();
      this.options.onChange?.();
      return false;
    }
    if (version.registry < connection.registry) return false;
    const digest = connection.digest;
    // At the same version a late reply must not undo a newer digest observation.
    if (
      version.registry === connection.registry &&
      digest &&
      request < digest.request &&
      digest.value !== version.digest
    )
      return false;
    this.#remember(connection, version, {
      value: version.digest,
      request,
      registry: version.registry,
    });
    return true;
  }

  #remember(connection: Connection, stamp: ScopeStamp, digest?: Connection["digest"]): boolean {
    const registryAdvanced = stamp.registry > connection.registry;
    const digestChanged = digest && connection.digest && digest.value !== connection.digest.value;
    const attribution = stamp.attribution > connection.attribution;
    if (registryAdvanced) connection.registry = stamp.registry;
    if (digest && (!connection.digest || digest.request >= connection.digest.request))
      connection.digest = digest;
    if (attribution) connection.attribution = stamp.attribution;
    if ((registryAdvanced || digestChanged) && this.#state.kind === "fresh")
      this.#state = { kind: "stale" };
    if (digestChanged) this.options.onChange?.();
    return registryAdvanced || Boolean(digestChanged) || attribution;
  }
}
