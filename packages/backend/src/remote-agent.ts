import {
  isConversationReadStateMark,
  isPeerResponseDeclaration,
  isPeerCatalogVersion,
  peerResponseCapabilities,
  REMOTE_CONVERSATION_CLAUDE_UPDATES,
  withoutClaudeUpdateSummaries,
  projectCatalogSourceIssues,
  sessionHistoryReadReason,
  REMOTE_ERROR_CODES,
  REMOTE_FEATURE_VERSIONS,
  type ScopeStamp,
} from "@agentkib/runtime-protocol";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { constants } from "node:fs";
import Bonjour, { type Browser, type Service } from "bonjour-service";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  exchangeRemotePeer,
  listenRemoteAgent,
  loadRemoteTlsIdentity,
  prepareRemoteDirectory,
  RemotePeerScopeError,
  restrictRemotePath,
  type RemoteTlsIdentity,
  type RemoteTlsListener,
  type RemoteTlsWriteGuard,
} from "./remote-tls";
import type { BackendStore } from "./store";
import type { SessionReaders } from "./session-readers";
import type { SessionIndex } from "./session-index";
import { projectIncompleteSessionSources } from "./session-source-reasons";
import { sessionHistoryError } from "./session-history-errors";
import { peerSessionScope } from "./remote-peer-session-scope";
import { exchangePeerAtKnownAddress } from "./remote-peer-address";
import {
  isPeerPairingNonce,
  matchesPeerPairingCommitment,
  newPeerPairingNonce,
  peerPairingCommitment,
  peerPairingVerification,
} from "./remote-peer-pairing";
import { projectPairedManagedSessions } from "./agents/codex/managed-session-catalog";
import {
  CATALOG_CHECKOUT_TIMEOUT_MS,
  catalogCheckoutInput,
  readCatalogCheckoutWithinBudget,
  type CatalogCheckoutWork,
} from "./catalog-checkout-work";
import {
  readCatalogCheckoutFacts,
  type CatalogCheckoutInput,
  type CheckoutWorkspace,
} from "./git-checkouts";
import { projectCatalog } from "./sessions/scoped-catalog";
import { recentCatalogRows } from "./sessions/catalog-window";
import type { ConversationReadStates } from "./conversation-read-state";

type Device = {
  id: string;
  name: string;
  approved_at: number;
  last_seen: number | null;
  grant_id: string;
};
type Connection = {
  id: string;
  name: string;
  address: string;
  status: string;
  last_seen: number | null;
  error: string | null;
};
type Pending = {
  id: string;
  device_id: string;
  name: string;
  verification: string;
  expires_at: number;
  status: "pending" | "approved" | "rejected";
};
type Config = {
  name: string;
  enabled: boolean;
  address: string | null;
  authorized: Record<string, Device>;
  connections: Record<string, Connection>;
};
type PairingCode = {
  value: string;
  expires_at: number;
  attempts: number;
  challenge?: { peerId: string; commitment: string; nonce: string };
};
type PairingEndReason =
  | typeof REMOTE_ERROR_CODES.peerPairingAttemptsExhausted
  | typeof REMOTE_ERROR_CODES.peerPairingTimedOut;
type CatalogCheckoutEvidence = {
  revision: string;
  input: CatalogCheckoutInput;
  fingerprint: string;
  checkedAt: number;
  refresh?: { done: Promise<void>; deadlineAt: number };
};

const codeTtl = 300;
const pairingAttemptLimit = 5;
const LISTENER_CHECK_MS = 30_000;
const LAST_SEEN_FLUSH_MS = 60_000;
const catalogRowLimit = 20_000;
const catalogCheckoutRecheckMs = 15_000;
function catalogCheckoutFingerprint(facts: ReturnType<typeof readCatalogCheckoutFacts>): string {
  return createHash("sha256")
    .update(JSON.stringify([[...facts.workspaces], facts.sessions]))
    .digest("hex");
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validName(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    [...value].length > 64 ||
    [...value].some((character) => {
      const code = character.codePointAt(0)!;
      return code < 32 || code === 127;
    })
  )
    throw new Error("invalid device name");
  return value.trim();
}
function validText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value || Buffer.byteLength(value) > 1024)
    throw new Error(`invalid ${field}`);
  return value;
}
function isPrivateHost(host: string): boolean {
  const octets = host.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
  )
    return false;
  const [first, second] = octets;
  return (
    first === 10 ||
    (first === 172 && second! >= 16 && second! <= 31) ||
    (first === 192 && second === 168)
  );
}
function defaultConfig(): Config {
  return { name: "AgentKib", enabled: false, address: null, authorized: {}, connections: {} };
}
function readConfig(file: string): Config {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return defaultConfig();
  if (info.isSymbolicLink() || !info.isFile() || info.size >= 1024 * 1024)
    throw new Error("invalid device configuration");
  restrictRemotePath(file);
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    !record(raw) ||
    typeof raw.name !== "string" ||
    typeof raw.enabled !== "boolean" ||
    !(raw.address === null || typeof raw.address === "string") ||
    !record(raw.authorized) ||
    !record(raw.connections)
  )
    throw new Error("invalid device configuration");
  const result = defaultConfig();
  result.name = validName(raw.name);
  result.enabled = raw.enabled;
  result.address = typeof raw.address === "string" ? raw.address : null;
  for (const [id, value] of Object.entries(raw.authorized)) {
    if (
      !record(value) ||
      value.id !== id ||
      typeof value.name !== "string" ||
      typeof value.approved_at !== "number" ||
      !(value.last_seen === null || typeof value.last_seen === "number") ||
      typeof value.grant_id !== "string"
    )
      throw new Error("invalid device configuration");
    result.authorized[id] = value as unknown as Device;
  }
  for (const [id, value] of Object.entries(raw.connections)) {
    if (
      !record(value) ||
      value.id !== id ||
      typeof value.name !== "string" ||
      typeof value.address !== "string" ||
      typeof value.status !== "string" ||
      !(value.last_seen === null || typeof value.last_seen === "number")
    )
      throw new Error("invalid device configuration");
    result.connections[id] = {
      ...(value as unknown as Connection),
      status: "disconnected",
      error: null,
    };
  }
  return result;
}
function privateAddress(value: unknown): { host: string; port: number; address: string } {
  if (typeof value !== "string" || value.length > 64)
    throw new Error("use a private IPv4 address and port");
  const match = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(value);
  if (!match) throw new Error("use a private IPv4 address and port");
  const octets = match[1]!.split(".").map(Number);
  const port = Number(match[2]);
  const loopback = octets[0] === 127;
  if ((!isPrivateHost(match[1]!) && !loopback) || port > 65535)
    throw new Error("private IPv4 address required");
  return { host: match[1]!, port, address: `${match[1]}:${port}` };
}
function localInterfaces() {
  return Object.entries(networkInterfaces()).flatMap(([name, entries]) =>
    (entries ?? [])
      .filter((entry) => entry.family === "IPv4" && !entry.internal && isPrivateHost(entry.address))
      .map((entry) => ({ name, address: entry.address })),
  );
}
/** TypeScript implementation of the AgentKib paired-device service. */
export class RemoteAgent {
  static open(...args: ConstructorParameters<typeof RemoteAgent>): RemoteAgent | undefined {
    try {
      return new RemoteAgent(...args);
    } catch {
      console.warn("Could not load peer connection configuration");
    }
  }

  readonly #identity: RemoteTlsIdentity;
  readonly #file: string;
  #config = defaultConfig();
  #code: PairingCode | null = null;
  #pairingEndReason?: PairingEndReason;
  #pending = new Map<string, Pending>();
  #discovered = new Map<string, { id: string; name: string; address: string }>();
  #mdns: { instance: Bonjour; browser: Browser; service: Service | null } | null = null;
  #listener: RemoteTlsListener | null = null;
  #listenerWork?: Promise<void>;
  #listenerMonitor?: ReturnType<typeof setInterval>;
  #lastSeenTimer?: ReturnType<typeof setTimeout>;
  #closing?: Promise<void>;
  #generation = 0;
  #pairAttempts = new Map<string, symbol>();
  readonly #outgoingPairing = new Map<symbol, string>();
  #stopped = false;
  #heartbeat = new Map<string, ReturnType<typeof setInterval>>();
  #catalogCheckout?: CatalogCheckoutEvidence;

  constructor(
    directory: string,
    readonly store: BackendStore,
    readonly readers: SessionReaders,
    readonly index: SessionIndex,
    readonly readStates:
      | (Pick<ConversationReadStates, "get" | "update" | "project"> &
          Partial<Pick<ConversationReadStates, "touchCatalogObservation">>)
      | undefined,
    readonly scopeStamp: () => ScopeStamp,
    readonly catalogRevision: () => number = () => 0,
    readonly checkoutWork?: Pick<CatalogCheckoutWork, "read">,
  ) {
    const remoteDirectory = prepareRemoteDirectory(directory);
    this.#file = path.join(remoteDirectory, "devices.json");
    this.#updateConfig((config) => Object.assign(config, readConfig(this.#file)), "load");
    this.#identity = loadRemoteTlsIdentity(directory);
  }

  async start(): Promise<void> {
    if (this.#stopped || this.#listenerMonitor) return;
    this.#listenerMonitor = setInterval(() => this.#recoverListener(), LISTENER_CHECK_MS);
    this.#listenerMonitor.unref();
    await this.#recoverListener();
  }

  close(): Promise<void> {
    if (this.#stopped) return this.#closing ?? Promise.resolve();
    this.#stopped = true;
    this.#generation++;
    clearInterval(this.#listenerMonitor);
    this.#flushLastSeen();
    this.#pairAttempts.clear();
    this.#outgoingPairing.clear();
    for (const timer of this.#heartbeat.values()) clearInterval(timer);
    this.#heartbeat.clear();
    this.#mdns?.browser.stop();
    this.#mdns?.service?.stop();
    this.#mdns?.instance.destroy();
    this.#mdns = null;
    this.#discovered.clear();
    const listener = this.#listener;
    this.#listener = null;
    return (this.#closing = Promise.all([listener?.close(), this.#listenerWork]).then(
      () => undefined,
    ));
  }

  async request(value: unknown): Promise<unknown> {
    if (this.#stopped) throw new Error("remote service stopped");
    if (!record(value) || typeof value.operation !== "string")
      throw new Error("invalid remote request");
    switch (value.operation) {
      case "status":
      case "discover":
        this.#refreshMdns();
        this.#mdns?.browser.update();
        return this.#status();
      case "configure":
        if (typeof value.enabled !== "boolean") throw new Error("enabled required");
        return this.#configure(
          value.enabled,
          validText(value.address, "address"),
          validName(value.name),
        );
      case "generate-code": {
        if (!this.#listener) throw new Error("enable sharing first");
        let n: number;
        do {
          n = randomBytes(4).readUInt32BE();
        } while (n >= 4_200_000_000);
        this.#pending.clear();
        this.#pairingEndReason = undefined;
        this.#code = {
          value: String(n % 100_000_000).padStart(8, "0"),
          expires_at: this.#now() + codeTtl,
          attempts: 0,
        };
        return this.#status();
      }
      case "approve":
      case "reject":
        return this.#decide(validText(value.id, "id"), value.operation);
      case "revoke":
        return this.#revoke(validText(value.id, "id"));
      case "pair":
        return this.#pair(validText(value.address, "address"), validText(value.code, "code"));
      case "disconnect":
      case "remove":
        return this.#disconnect(validText(value.id, "id"), value.operation);
      case "connect":
      case "catalog":
      case "events":
      case "read-state":
      case "read-state-update":
        return this.#requestPeer(value);
      default:
        throw new Error("unsupported remote operation");
    }
  }

  #now(): number {
    return Math.floor(Date.now() / 1000);
  }

  #updateConfig(
    edit: (next: Config) => void,
    write: "now" | "batch" | "load" | "best-effort" = "now",
  ): void {
    const next = structuredClone(this.#config);
    edit(next);
    if (write === "now" || write === "best-effort") {
      try {
        this.#persist(next);
        clearTimeout(this.#lastSeenTimer);
        this.#lastSeenTimer = undefined;
      } catch (error) {
        if (write === "now") throw error;
        this.#scheduleLastSeen();
      }
    }
    this.#config = next;
    if (write === "batch") this.#scheduleLastSeen();
  }

  #scheduleLastSeen(): void {
    if (this.#lastSeenTimer || this.#stopped) return;
    this.#lastSeenTimer = setTimeout(() => this.#flushLastSeen(), LAST_SEEN_FLUSH_MS);
    this.#lastSeenTimer.unref();
  }

  #flushLastSeen(): void {
    if (!this.#lastSeenTimer) return;
    clearTimeout(this.#lastSeenTimer);
    this.#lastSeenTimer = undefined;
    try {
      this.#persist(this.#config);
    } catch {
      this.#scheduleLastSeen();
    }
  }
  #persist(config: Config): void {
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    let descriptor: number | undefined;
    try {
      descriptor = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      restrictRemotePath(temporary);
      writeFileSync(descriptor, JSON.stringify(config));
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      renameSync(temporary, this.#file);
      restrictRemotePath(this.#file);
      const directory = openSync(path.dirname(this.#file), constants.O_RDONLY);
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    } catch (error) {
      if (descriptor !== undefined) closeSync(descriptor);
      try {
        unlinkSync(temporary);
      } catch {}
      throw error;
    }
  }
  #status() {
    const now = this.#now();
    for (const [id, pending] of this.#pending) {
      if (pending.expires_at > now) continue;
      if (pending.status === "pending")
        this.#pairingEndReason = REMOTE_ERROR_CODES.peerPairingTimedOut;
      this.#pending.delete(id);
    }
    this.#expirePairingCode(now);
    const outgoing = [...new Set(this.#outgoingPairing.values())].map((address) => ({
      address,
      phase: "waiting-for-peer" as const,
    }));
    return {
      local: {
        id: this.#identity.id,
        name: this.#config.name,
        enabled: this.#config.enabled,
        listening: this.#listener !== null,
        address: this.#config.address,
      },
      interfaces: localInterfaces(),
      discovered: [...this.#discovered.values()],
      pending: [...this.#pending.values()]
        .filter((item) => item.status === "pending")
        .map((item) => ({ ...item, phase: "compare-digits" as const })),
      authorized: Object.values(this.#config.authorized),
      connections: Object.values(this.#config.connections),
      pairing_code: this.#code?.value ?? null,
      pairing_expires_at: this.#code?.expires_at ?? null,
      ...(this.#pairingEndReason && { pairing_reason: this.#pairingEndReason }),
      ...(outgoing.length && { outgoing_pairing: outgoing }),
    };
  }
  #serializeListener<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.#listenerWork ? this.#listenerWork.then(operation) : operation();
    const finished = work.then(
      () => undefined,
      () => undefined,
    );
    this.#listenerWork = finished;
    void finished.then(() => {
      if (this.#listenerWork === finished) this.#listenerWork = undefined;
    });
    return work;
  }

  async #bind(address: string): Promise<RemoteTlsListener> {
    let listener: RemoteTlsListener | undefined;
    listener = await listenRemoteAgent(this.#identity, address, (peer, request, signal, guard) => {
      const assertListening = () => {
        if (!listener || listener !== this.#listener || this.#stopped)
          throw new Error("sharing-disabled");
      };
      assertListening();
      guard?.(assertListening);
      return this.#serveRequest(
        peer,
        request,
        signal,
        guard &&
          ((authorize) => {
            guard(() => {
              assertListening();
              authorize();
            });
          }),
      );
    });
    return listener;
  }

  #replaceListener(listener: RemoteTlsListener | null): Promise<void> | undefined {
    const old = this.#listener;
    this.#listener = listener;
    this.#generation++;
    this.#code = null;
    this.#pairingEndReason = undefined;
    this.#pending.clear();
    this.#advertise();
    return old?.close();
  }

  #configure(enabled: boolean, address: string, name: string) {
    return this.#serializeListener(async () => {
      if (this.#stopped) throw new Error("remote service stopped");
      const target = enabled ? privateAddress(address) : null;
      if (target && !localInterfaces().some((item) => item.address === target.host))
        throw new Error("select a local network interface");
      const same = target?.address === this.#listener?.address;
      const candidate = target && !same ? await this.#bind(target.address) : null;
      try {
        if (this.#stopped) throw new Error("remote service stopped");
        if (candidate && !localInterfaces().some((item) => item.address === target?.host))
          throw new Error("select a local network interface");
        this.#updateConfig((config) => {
          config.enabled = enabled;
          config.name = name;
          if (target) config.address = candidate?.address ?? target.address;
        });
      } catch (error) {
        await candidate?.close();
        throw error;
      }
      if (same) this.#advertise();
      else await this.#replaceListener(candidate);
      return this.#status();
    });
  }

  async #recoverListener(): Promise<void> {
    if (this.#stopped || this.#listenerWork) return;
    await this.#serializeListener(async () => {
      this.#refreshMdns();
      const { enabled, address } = this.#config;
      if (!enabled || !address) return;
      const available = () =>
        localInterfaces().some((item) => item.address === privateAddress(address).host);
      try {
        if (!available()) {
          if (this.#listener) await this.#replaceListener(null);
        } else if (!this.#listener) {
          const listener = await this.#bind(address);
          if (this.#stopped || !available()) await listener.close();
          else await this.#replaceListener(listener);
        }
      } catch {
        // Preserve the saved sharing intent so the next interface check can recover.
      }
    });
  }

  #refreshMdns(): void {
    if (this.#mdns) return;
    if (localInterfaces().length === 0) return;
    const instance = new Bonjour({}, () => undefined);
    const browser = instance.find({ type: "agentkib", protocol: "tcp" });
    browser.on("up", (service) => this.#serviceUp(service));
    browser.on("down", (service) => this.#discovered.delete(service.fqdn));
    browser.on("srv-update", (service) => this.#serviceUp(service));
    browser.on("txt-update", (service) => this.#serviceUp(service));
    this.#mdns = { instance, browser, service: null };
    browser.start();
    this.#advertise();
  }

  #serviceUp(service: Service): void {
    const properties = service.txt;
    const id = properties && typeof properties.id === "string" ? properties.id : "";
    if (!/^[a-fA-F0-9]{64}$/.test(id) || id === this.#identity.id) return;
    const listenIp: unknown = properties.listenIp;
    // Bonjour omits some interfaces from A records. The address is only a hint;
    // the paired device certificate is still verified before saving it.
    // Legacy announcements omitted the listener IP.
    const address =
      typeof listenIp === "string" && isIPv4(listenIp) && isPrivateHost(listenIp)
        ? listenIp
        : service.addresses?.find(isPrivateHost);
    if (!address || !Number.isInteger(service.port) || service.port < 1 || service.port > 65535)
      return;
    let name = "AgentKib";
    try {
      name = validName(properties.name);
    } catch {
      // Untrusted TXT names never affect whether a valid peer can be listed.
    }
    if (!this.#discovered.has(service.fqdn) && this.#discovered.size >= 128) return;
    this.#discovered.set(service.fqdn, { id, name, address: `${address}:${service.port}` });
  }

  #advertise(): void {
    if (!this.#mdns) return;
    this.#mdns.service?.stop();
    this.#mdns.service = null;
    if (!this.#listener) return;
    const target = privateAddress(this.#listener.address);
    const name = this.#identity.id.slice(0, 32);
    try {
      this.#mdns.service = this.#mdns.instance.publish({
        name,
        type: "agentkib",
        protocol: "tcp",
        host: `${name}.local.`,
        port: target.port,
        // Bonjour publishes all interface addresses and only detects SRV and TXT changes.
        txt: {
          id: this.#identity.id,
          name: this.#config.name,
          version: "1",
          listenIp: target.host,
        },
        disableIPv6: true,
      });
      this.#mdns.service.on("error", () => undefined);
    } catch {
      // mDNS is best effort; direct private IPv4 pairing remains available.
    }
  }
  #decide(id: string, operation: "approve" | "reject") {
    const pending = this.#pending.get(id);
    if (!pending || pending.status !== "pending" || pending.expires_at <= this.#now())
      throw new Error("pairing expired");
    if (operation === "approve") {
      if (Object.keys(this.#config.authorized).length >= 128)
        throw new Error("device limit reached");
      this.#updateConfig((config) => {
        config.authorized[pending.device_id] = {
          id: pending.device_id,
          name: pending.name,
          approved_at: this.#now(),
          last_seen: null,
          grant_id: pending.id,
        };
      });
    }
    pending.status = operation === "approve" ? "approved" : "rejected";
    this.#code = null;
    for (const [key] of this.#pending) if (key !== id) this.#pending.delete(key);
    return this.#status();
  }
  #revoke(id: string) {
    this.#updateConfig((config) => {
      delete config.authorized[id];
    });
    this.#listener?.disconnectPeer(id);
    this.#pending.forEach((item, key) => {
      if (item.device_id === id) this.#pending.delete(key);
    });
    this.#generation++;
    return this.#status();
  }
  async #pair(address: string, code: string) {
    privateAddress(address);
    if (!/^\d{8}$/.test(code)) throw new Error("8 digit pairing code required");
    const exchange = Symbol();
    this.#outgoingPairing.set(exchange, address);
    try {
      return await this.#pairWithPeer(address, code);
    } finally {
      this.#outgoingPairing.delete(exchange);
    }
  }

  async #pairWithPeer(address: string, code: string) {
    const nonce = newPeerPairingNonce();
    const challenge = await exchangeRemotePeer(this.#identity, address, null, {
      op: "pair-begin",
      commitment: peerPairingCommitment(nonce),
    });
    if (challenge.peerId === this.#identity.id) throw new Error("cannot pair with this device");
    const hostNonce = record(challenge.result) ? challenge.result.nonce : undefined;
    if (!isPeerPairingNonce(hostNonce)) throw new Error("invalid pairing response");
    if (this.#stopped) throw new Error("remote service stopped");
    const result = await exchangeRemotePeer(this.#identity, address, challenge.peerId, {
      op: "pair-finish",
      challenge: hostNonce,
      nonce,
      code,
      name: this.#config.name,
    });
    if (!record(result.result)) throw new Error("invalid pairing response");
    const pendingId = validText(result.result.id, "id");
    const expires =
      typeof result.result.expires_at === "number"
        ? Math.min(result.result.expires_at, this.#now() + codeTtl)
        : this.#now() + codeTtl;
    if (
      Object.keys(this.#config.connections).length >= 128 &&
      !this.#config.connections[result.peerId]
    )
      throw new Error("host limit reached");
    if (this.#stopped) throw new Error("remote service stopped");
    const connection = {
      id: result.peerId,
      name: validName(result.result.name),
      address,
      status: "pending",
      last_seen: null,
      error: null,
    };
    this.#updateConfig((config) => {
      config.connections[result.peerId] = connection;
    });
    const heartbeat = this.#heartbeat.get(result.peerId);
    if (heartbeat) clearInterval(heartbeat);
    this.#heartbeat.delete(result.peerId);
    const attempt = Symbol();
    this.#pairAttempts.set(result.peerId, attempt);
    void this.#pollPair(result.peerId, pendingId, expires, attempt)
      .finally(() => {
        if (this.#pairAttempts.get(result.peerId) === attempt)
          this.#pairAttempts.delete(result.peerId);
      })
      .catch(() => undefined);
    return {
      id: result.peerId,
      name: connection.name,
      phase: "compare-digits" as const,
      verification: peerPairingVerification(this.#identity.id, result.peerId, nonce, hostNonce),
      status: "pending",
      expires_at: expires,
    };
  }
  async #pollPair(peerId: string, pendingId: string, expires: number, attempt: symbol) {
    const current = () =>
      !this.#stopped &&
      this.#pairAttempts.get(peerId) === attempt &&
      this.#config.connections[peerId]?.status === "pending";
    while (current() && this.#now() < expires) {
      const connection = this.#config.connections[peerId];
      if (!connection || connection.status === "disconnected") return;
      try {
        const response = await exchangeRemotePeer(this.#identity, connection.address, peerId, {
          op: "pair-status",
          id: pendingId,
        });
        if (!current()) return;
        if (
          record(response.result) &&
          ["approved", "rejected"].includes(String(response.result.status))
        ) {
          const approved = response.result.status === "approved";
          this.#updateConfig((config) => {
            const entry = config.connections[peerId]!;
            entry.status = approved ? "online" : "rejected";
            entry.error = null;
            entry.last_seen = this.#now();
          });
          if (approved) this.#startHeartbeat(peerId);
          return;
        }
      } catch (error) {
        if (!current()) return;
        if (error instanceof Error && error.message.includes("IDENTITY_CHANGED")) {
          this.#updateConfig((config) => {
            const entry = config.connections[peerId]!;
            entry.status = "identity-changed";
            entry.error = "identity-changed";
          });
          return;
        }
        if (error instanceof Error && error.message === "REMOTE_PAIRING_INVALID") {
          const reason =
            this.#now() < expires ? error.message : REMOTE_ERROR_CODES.peerPairingTimedOut;
          this.#expirePairing(peerId, reason);
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    if (!current()) return;
    this.#expirePairing(peerId, REMOTE_ERROR_CODES.peerPairingTimedOut);
  }

  #expirePairing(
    id: string,
    reason: "REMOTE_PAIRING_INVALID" | typeof REMOTE_ERROR_CODES.peerPairingTimedOut,
  ) {
    this.#updateConfig((config) => {
      config.connections[id]!.status = "expired";
      config.connections[id]!.error = reason;
    });
  }

  #startHeartbeat(peerId: string) {
    if (this.#stopped || this.#heartbeat.has(peerId)) return;
    let pending = false;
    const check = async () => {
      if (pending) return;
      pending = true;
      try {
        await this.#heartbeatPeer(peerId, timer);
      } finally {
        pending = false;
      }
    };
    const timer = setInterval(check, 10_000);
    timer.unref();
    this.#heartbeat.set(peerId, timer);
    void check();
  }
  async #heartbeatPeer(peerId: string, timer: ReturnType<typeof setInterval>) {
    const connection = this.#config.connections[peerId];
    const generation = this.#generation;
    const current = () =>
      !this.#stopped &&
      generation === this.#generation &&
      this.#heartbeat.get(peerId) === timer &&
      this.#config.connections[peerId]?.address === connection?.address &&
      ["online", "offline"].includes(this.#config.connections[peerId]?.status ?? "");
    if (!connection || !current()) return;
    try {
      const { address } = await this.#exchangePaired(connection, { op: "heartbeat" }, current);
      if (!current()) return;
      this.#updateConnection(peerId, "online", null, address);
    } catch (error) {
      if (!current()) return;
      const status = this.#errorStatus(error);
      this.#updateConnection(peerId, status, status);
      if (status !== "offline") {
        clearInterval(timer);
        this.#heartbeat.delete(peerId);
      }
    }
  }
  #updateConnection(id: string, status: string, error: string | null, address?: string) {
    const current = this.#config.connections[id];
    if (!current) return;
    const lastSeen = status === "online" ? this.#now() : current.last_seen;
    const endpoint = address ?? current.address;
    const changed =
      status !== current.status || error !== current.error || endpoint !== current.address;
    if (!changed && lastSeen === current.last_seen) return;
    this.#updateConfig(
      (config) => {
        const entry = config.connections[id]!;
        entry.status = status;
        entry.error = error;
        entry.address = endpoint;
        entry.last_seen = lastSeen;
      },
      changed ? "best-effort" : "batch",
    );
  }

  #disconnect(id: string, operation: "disconnect" | "remove") {
    this.#updateConfig((config) => {
      const entry = config.connections[id];
      if (operation === "remove") delete config.connections[id];
      else if (entry) {
        entry.status = "disconnected";
        entry.error = null;
      }
    });
    const timer = this.#heartbeat.get(id);
    if (timer) clearInterval(timer);
    this.#heartbeat.delete(id);
    this.#pairAttempts.delete(id);
    this.#generation++;
    return this.#status();
  }

  #exchangePaired(connection: Connection, body: Record<string, unknown>, current: () => boolean) {
    const { id, address } = connection;
    return exchangePeerAtKnownAddress({
      id,
      address,
      discover: () => this.#discovered.values(),
      isCurrent: current,
      send: (target) => exchangeRemotePeer(this.#identity, target, id, body),
      replayable: body.op !== "read-state-update",
    });
  }

  async #requestPeer(value: Record<string, unknown>) {
    const id = validText(value.id, "id");
    const connection = this.#config.connections[id];
    if (!connection) throw new Error("unknown host");
    if (["pending", "rejected", "expired"].includes(connection.status))
      throw new Error("pairing not approved");
    if (value.operation !== "connect" && connection.status === "disconnected")
      throw new Error("REMOTE_DISCONNECTED");
    let body: Record<string, unknown> = { op: value.operation === "connect" ? "hello" : "catalog" };
    if (value.operation === "read-state" || value.operation === "read-state-update") {
      body = { op: value.operation, session_id: validText(value.sessionId, "sessionId") };
      if (value.operation === "read-state-update") {
        if (!(value.seenResultId === null || typeof value.seenResultId === "string"))
          throw new Error("invalid seenResultId");
        if (value.mark !== undefined && !isConversationReadStateMark(value.mark))
          throw new Error("invalid read-state request");
        body.expectedVersion = validText(value.expectedVersion, "expectedVersion");
        body.seenResultId =
          value.seenResultId === null ? null : validText(value.seenResultId, "seenResultId");
        if (value.mark !== undefined) body.mark = value.mark;
      }
    }
    if (value.operation === "events") {
      const limit = value.limit ?? 50;
      if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 100)
        throw new Error("invalid page limit");
      const sessionId = validText(value.sessionId, "sessionId");
      if (value.cursor != null && (typeof value.cursor !== "string" || value.cursor.length > 1024))
        throw new Error("invalid cursor");
      body = { op: "events", session_id: sessionId, cursor: value.cursor ?? null, limit };
    }
    if ((body.op === "catalog" || body.op === "events") && isPeerResponseDeclaration(value.accepts))
      body.accepts = value.accepts;
    if (
      body.op === "catalog" &&
      (value.ifCatalogVersion === null || isPeerCatalogVersion(value.ifCatalogVersion))
    )
      body.ifCatalogVersion = value.ifCatalogVersion;
    const generation = this.#generation;
    const current = () => {
      const latest = this.#config.connections[id];
      return (
        !this.#stopped &&
        generation === this.#generation &&
        latest?.address === connection.address &&
        (latest.status === connection.status || ["online", "offline"].includes(latest.status))
      );
    };
    let result;
    try {
      result = await this.#exchangePaired(connection, body, current);
    } catch (error) {
      if (!current()) throw new Error("REMOTE_DISCONNECTED");
      if (
        error instanceof Error &&
        (/^REMOTE_READ_STATE_(CONFLICT|UNAVAILABLE|UNSUPPORTED)$/.test(error.message) ||
          (value.operation === "events" && sessionHistoryReadReason(error.message)) ||
          (value.operation === "catalog" &&
            (error.message === "REMOTE_CATALOG_TOO_LARGE" ||
              error.message === REMOTE_ERROR_CODES.catalogStaleDetail)))
      )
        throw error;
      const status = this.#errorStatus(error);
      this.#updateConnection(id, status, status);
      if (status !== "offline") {
        const timer = this.#heartbeat.get(id);
        if (timer) clearInterval(timer);
        this.#heartbeat.delete(id);
      }
      throw error;
    }
    if (!current()) throw new Error("REMOTE_DISCONNECTED");
    this.#updateConnection(id, "online", null, result.address);
    this.#startHeartbeat(id);
    return value.operation === "connect" ? this.#status() : result.response.result;
  }
  #errorStatus(error: unknown) {
    const code = error instanceof Error ? error.message : "REMOTE_OFFLINE";
    return code.includes("REMOTE_REVOKED")
      ? "revoked"
      : code.includes("REMOTE_SHARING_DISABLED")
        ? "sharing-disabled"
        : code.includes("REMOTE_INDEX_DISABLED")
          ? "index-disabled"
          : code.includes("IDENTITY_CHANGED")
            ? "identity-changed"
            : "offline";
  }
  #expirePairingCode(now: number) {
    if (this.#code && this.#code.expires_at <= now) {
      this.#code = null;
      this.#pairingEndReason = REMOTE_ERROR_CODES.peerPairingTimedOut;
    }
  }
  #activePairingCode() {
    this.#expirePairingCode(this.#now());
    if (!this.#code) throw new Error(this.#pairingEndReason ?? "pairing-invalid");
    return this.#code;
  }
  #beginPairing(peerId: string, commitment: unknown) {
    if (peerId === this.#identity.id || !isPeerPairingNonce(commitment))
      throw new Error("pairing-invalid");
    const code = this.#activePairingCode();
    if (code.attempts >= pairingAttemptLimit)
      throw new Error(REMOTE_ERROR_CODES.peerPairingAttemptsExhausted);
    const nonce = newPeerPairingNonce();
    code.attempts++;
    code.challenge = { peerId, commitment, nonce };
    return { nonce };
  }
  #finishPairing(peerId: string, request: Record<string, unknown>) {
    const code = this.#activePairingCode();
    const challenge = code.challenge;
    const { nonce, code: entered } = request;
    if (
      !challenge ||
      challenge.peerId !== peerId ||
      request.challenge !== challenge.nonce ||
      !isPeerPairingNonce(nonce) ||
      typeof entered !== "string" ||
      !/^\d{8}$/.test(entered)
    )
      throw new Error("pairing-invalid");
    const name = validName(request.name);
    // The authenticated peer can reveal this challenge once. The attempt was charged at begin.
    code.challenge = undefined;
    const exhausted = code.attempts >= pairingAttemptLimit;
    if (exhausted) {
      this.#code = null;
      this.#pairingEndReason = REMOTE_ERROR_CODES.peerPairingAttemptsExhausted;
    }
    if (!matchesPeerPairingCommitment(nonce, challenge.commitment))
      throw new Error(REMOTE_ERROR_CODES.peerPairingMismatch);
    if (!timingSafeEqual(Buffer.from(entered), Buffer.from(code.value))) {
      throw new Error(
        exhausted
          ? REMOTE_ERROR_CODES.peerPairingAttemptsExhausted
          : REMOTE_ERROR_CODES.peerPairingWrongCode,
      );
    }
    this.#code = null;
    this.#pairingEndReason = undefined;
    this.#pending.clear();
    const pending: Pending = {
      id: randomUUID(),
      device_id: peerId,
      name,
      verification: peerPairingVerification(peerId, this.#identity.id, nonce, challenge.nonce),
      expires_at: code.expires_at,
      status: "pending",
    };
    this.#pending.set(pending.id, pending);
    return { id: pending.id, name: this.#config.name, expires_at: pending.expires_at };
  }
  async #serveRequest(
    peerId: string,
    request: Record<string, unknown>,
    signal: AbortSignal,
    guardWrite?: RemoteTlsWriteGuard,
  ): Promise<unknown> {
    if (!this.#config.enabled) throw new Error("sharing-disabled");
    const op = validText(request.op, "op");
    // Reject legacy pairing without affecting the stored grant.
    if (op === "pair") throw new Error(REMOTE_ERROR_CODES.peerPairingUpdateRequired);
    if (op === "pair-begin") return this.#beginPairing(peerId, request.commitment);
    if (op === "pair-finish") return this.#finishPairing(peerId, request);
    if (op === "pair-status") {
      const pending = this.#pending.get(validText(request.id, "id"));
      if (!pending || pending.device_id !== peerId || pending.expires_at <= this.#now())
        throw new Error("pairing-invalid");
      return { status: pending.status };
    }
    const device = this.#config.authorized[peerId];
    if (!device) throw new Error("revoked");
    const capabilities = ["catalog", "events", ...(this.readStates ? ["read-state"] : [])];
    if (op === "hello") return { id: this.#identity.id, capabilities, version: 1 };
    if (op === "heartbeat") {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 5000);
        timer.unref();
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("REMOTE_DISCONNECTED"));
          },
          { once: true },
        );
      });
      if (
        !this.#config.enabled ||
        !this.#config.authorized[peerId] ||
        this.#config.authorized[peerId]!.grant_id !== device.grant_id
      )
        throw new Error("revoked");
      this.#ensureIndex();
      this.#touchDevice(peerId);
      return { capabilities };
    }
    if (!["catalog", "events", "read-state", "read-state-update"].includes(op))
      throw new Error("unsupported operation");
    this.#ensureIndex();
    const epoch = this.index.generation();
    const authorize = () => {
      if (signal.aborted) throw new Error("REMOTE_DISCONNECTED");
      this.#ensureIndex();
      if (this.index.generation() !== epoch) throw new RemotePeerScopeError("index-disabled");
      if (!this.#config.enabled || this.#config.authorized[peerId]?.grant_id !== device.grant_id)
        throw new RemotePeerScopeError("revoked");
    };
    guardWrite?.(authorize);
    if (op === "catalog") {
      const { agents } = peerResponseCapabilities(request.accepts);
      const previous = request.ifCatalogVersion;
      const legacyCatalogResponse = previous !== null && !isPeerCatalogVersion(previous);
      const catalogVersion = () => this.#catalogVersion(peerId, device.grant_id, agents);
      let checkoutDeadline: number | undefined;
      if (isPeerCatalogVersion(previous) && previous === catalogVersion()) {
        const refresh = this.#refreshCatalogCheckout();
        if (refresh) {
          checkoutDeadline = refresh.deadlineAt;
          await refresh.done;
          authorize();
        }
        if (previous === catalogVersion()) {
          guardWrite?.(() => {
            authorize();
            if (previous !== catalogVersion())
              throw new RemotePeerScopeError(REMOTE_ERROR_CODES.catalogStaleDetail);
          });
          this.readStates?.touchCatalogObservation?.(peerId);
          this.#touchDevice(peerId);
          return { notModified: true, catalogVersion: previous };
        }
      }
      // A directory assembled across ownership changes may carry an old workspace ID.
      for (let attempt = 0; attempt < 2; attempt++) {
        const stamp = this.scopeStamp();
        const revision = this.#catalogRevisionKey();
        const current = () => {
          authorize();
          return this.#sameScope(stamp);
        };
        guardWrite?.(() => {
          if (!current()) throw new RemotePeerScopeError("request-failed");
        });
        let assembled;
        try {
          assembled = await this.#catalog(checkoutDeadline);
        } catch (error) {
          if (current()) throw error;
          continue;
        }
        if (!current() || revision !== this.#catalogRevisionKey()) continue;
        this.#touchDevice(peerId);
        const { catalog, input, facts, checkedAt, ownershipComplete } = assembled;
        const registrations = this.store.workspaces.registrations();
        const workspaces = new Set(registrations.map(({ id }) => id));
        const projected = projectCatalog(catalog, { workspaces, agents }, registrations);
        const sessions = recentCatalogRows(projected.sessions);
        const version =
          !legacyCatalogResponse &&
          ownershipComplete &&
          input &&
          facts &&
          input.workspaces.length <= catalogRowLimit &&
          input.directories.length <= catalogRowLimit &&
          revision === this.#catalogRevisionKey() &&
          this.#recordCatalogCheckout(revision, input, facts, checkedAt)
            ? catalogVersion()
            : undefined;
        this.readStates?.touchCatalogObservation?.(peerId, sessions);
        return {
          ...projected,
          sessions,
          complete: !projected.incompleteSources?.length,
          ...(catalog.sourceIssues && { sourceIssues: projected.sourceIssues ?? [] }),
          ...(version && { catalogVersion: version }),
        };
      }
      throw new RemotePeerScopeError("request-failed");
    }
    const sessionId = validText(request.session_id, "session_id");
    const history = op === "events";
    const update = op === "read-state-update";
    const read = history
      ? this.#prepareEvents(request, sessionId)
      : this.#prepareReadState(request, sessionId, update);
    const unavailable = history
      ? REMOTE_ERROR_CODES.historyReadFailed
      : REMOTE_ERROR_CODES.readStateUnsupportedDetail;
    const changed = history
      ? REMOTE_ERROR_CODES.historyReadFailed
      : update
        ? REMOTE_ERROR_CODES.readStateConflictDetail
        : REMOTE_ERROR_CODES.readStateUnavailableDetail;
    const stamp = this.scopeStamp();
    const session = this.#sessionScope(sessionId, history);
    if (!session) throw new RemotePeerScopeError(unavailable);
    const checkScope = () => {
      authorize();
      if (!this.#sameScope(stamp)) throw new RemotePeerScopeError(changed);
      const current = this.#sessionScope(sessionId, history);
      if (
        !current ||
        current.workspaceId !== session.workspaceId ||
        current.path !== session.path ||
        current.agent !== session.agent ||
        current.availability !== session.availability
      )
        throw new RemotePeerScopeError(changed);
    };
    guardWrite?.(checkScope);
    let output: unknown;
    try {
      if (
        !peerSessionScope(
          this.store,
          this.readers,
          path.dirname(path.dirname(this.#file)),
          sessionId,
        )
      )
        throw new RemotePeerScopeError(unavailable);
      checkScope();
      output = await read();
    } catch (error) {
      checkScope();
      throw history ? sessionHistoryError(error) : error;
    }
    checkScope();
    this.#touchDevice(peerId);
    return output;
  }
  #catalogVersion(peerId: string, grant: string, agents: ReadonlySet<string>) {
    const checkout = this.#catalogCheckout;
    if (!checkout || checkout.revision !== this.#catalogRevisionKey()) return;
    return createHash("sha256")
      .update(
        JSON.stringify([
          checkout.revision,
          checkout.fingerprint,
          peerId,
          grant,
          [...agents].sort(),
        ]),
      )
      .digest("hex");
  }
  #catalogRevisionKey(): string {
    return JSON.stringify([
      this.scopeStamp(),
      this.index.generation().toString(),
      this.catalogRevision(),
    ]);
  }
  #readCatalogCheckout(input: CatalogCheckoutInput, deadlineAt: number) {
    return readCatalogCheckoutWithinBudget(
      input,
      this.checkoutWork?.read.bind(this.checkoutWork) ?? readCatalogCheckoutFacts,
      deadlineAt,
    );
  }
  #recordCatalogCheckout(
    revision: string,
    input: CatalogCheckoutInput,
    facts: ReturnType<typeof readCatalogCheckoutFacts>,
    checkedAt: number,
  ): boolean {
    const fingerprint = catalogCheckoutFingerprint(facts);
    const current = this.#catalogCheckout;
    if (current?.revision === revision && current.checkedAt > checkedAt)
      return current.fingerprint === fingerprint;
    this.#catalogCheckout = { revision, input, fingerprint, checkedAt };
    return true;
  }
  #refreshCatalogCheckout() {
    const evidence = this.#catalogCheckout;
    const checkedAt = performance.now();
    if (!evidence || checkedAt - evidence.checkedAt < catalogCheckoutRecheckMs) return;
    // The time limit controls only when to check Git. It never changes the token by itself.
    if (!evidence.refresh) {
      const deadlineAt = Date.now() + CATALOG_CHECKOUT_TIMEOUT_MS;
      const done = this.#readCatalogCheckout({ ...evidence.input, fresh: true }, deadlineAt)
        .then((facts) => {
          if (this.#catalogCheckout !== evidence) return;
          if (facts)
            this.#recordCatalogCheckout(evidence.revision, evidence.input, facts, checkedAt);
          else this.#catalogCheckout = undefined;
        })
        .finally(() => {
          evidence.refresh = undefined;
        });
      evidence.refresh = { done, deadlineAt };
    }
    return evidence.refresh;
  }
  #sameScope(stamp: ScopeStamp): boolean {
    const current = this.scopeStamp();
    return (
      current.boot === stamp.boot &&
      current.registry === stamp.registry &&
      current.attribution === stamp.attribution
    );
  }
  #ensureIndex() {
    const enabled = this.indexEnabled();
    if (!enabled) throw new Error("index-disabled");
  }
  indexEnabled(): boolean {
    try {
      const preferences = JSON.parse(
        readFileSync(path.join(path.dirname(path.dirname(this.#file)), "preferences.json"), "utf8"),
      ) as unknown;
      return (
        !record(preferences) ||
        preferences.session_index_enabled === undefined ||
        preferences.session_index_enabled === true
      );
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  #sessionScope(id: string, history: boolean) {
    const scope = this.store.sessions.registeredCatalogScope(id);
    return history && scope?.availability !== "readable" ? undefined : scope;
  }
  async #indexedSessions(workspaceIds: string[]) {
    const sessions: ReturnType<BackendStore["sessions"]["list"]> = [];
    for (const id of workspaceIds) for (const row of await this.index.read(id)) sessions.push(row);
    try {
      return await projectPairedManagedSessions(
        this.store,
        this.readers,
        path.dirname(path.dirname(this.#file)),
        sessions,
      );
    } catch {
      // Ownership enrichment is optional. Never log native/ledger paths or IDs,
      // and retain the untouched native catalog when ownership cannot be proved.
      console.warn("Managed session catalog projection unavailable");
      return { sessions, complete: false };
    }
  }
  async #catalog(checkoutDeadline?: number) {
    const pendingWorkspaces = this.store.listWorkspaces() as Array<
      CheckoutWorkspace & Record<string, unknown>
    >;
    const { sessions: indexed, complete: ownershipComplete } = await this.#indexedSessions(
      pendingWorkspaces.map(({ id }) => id),
    );
    const registered = new Set(this.store.workspaces.registrations().map(({ id }) => id));
    const workspaces = pendingWorkspaces.filter(({ id }) => registered.has(id));
    const sessions = indexed.filter((session) => registered.has(session.workspace_id));
    const deadlineAt = checkoutDeadline ?? Date.now() + CATALOG_CHECKOUT_TIMEOUT_MS;
    const checkedAt = performance.now();
    const input =
      Date.now() < deadlineAt
        ? catalogCheckoutInput(
            this.store,
            this.readers.env,
            workspaces.map(({ id, path, repository_group_id }) => ({
              id,
              path,
              repository_group_id,
            })),
            sessions,
          )
        : undefined;
    const facts = input && (await this.#readCatalogCheckout(input, deadlineAt));
    const sources = this.index.catalogSources(workspaces.map(({ id }) => id));
    const incompleteSources = projectIncompleteSessionSources(sources);
    const sourceIssues = projectCatalogSourceIssues(sources, registered);
    const sourceStates = this.index.catalogSourceStates(workspaces.map(({ id }) => id));
    const catalogComplete = incompleteSources.length === 0;
    const catalog = {
      complete: catalogComplete,
      incompleteSources,
      ...(this.readStates
        ? { readStateMarkVersion: REMOTE_FEATURE_VERSIONS.readStateMarkVersion }
        : {}),
      ...(sourceIssues.length ? { sourceIssues } : {}),
      taskSummarySourceCoverage: {
        indexEnabled: true,
        managedComplete: catalogComplete,
        sources,
        ...(sourceStates.length ? { sourceStates } : {}),
      },
      workspaces: workspaces.map((workspace) => {
        const checkout = facts?.workspaces.get(workspace.id);
        return {
          id: workspace.id,
          path: workspace.path,
          name: workspace.name,
          status: workspace.status,
          asset_count: workspace.asset_count,
          warning_count: workspace.warning_count,
          last_active_at: workspace.last_active_at,
          last_scanned_at: workspace.last_scanned_at,
          ...(checkout && { checkout }),
        };
      }),
      sessions: (this.readStates?.project(sessions, "local", null) ?? sessions).map(
        (row, index) => {
          const worktree = facts?.sessions[index];
          return worktree ? { ...row, worktree } : row;
        },
      ),
    };
    return { catalog, input, facts, checkedAt, ownershipComplete };
  }
  #prepareReadState(request: Record<string, unknown>, sessionId: string, update: boolean) {
    const states = this.readStates;
    if (!states) throw new Error(REMOTE_ERROR_CODES.readStateUnsupportedDetail);
    const allowed = update
      ? ["op", "session_id", "expectedVersion", "seenResultId", "mark"]
      : ["op", "session_id"];
    const mark = request.mark;
    if (
      Object.keys(request).some((key) => !allowed.includes(key)) ||
      (mark !== undefined && !isConversationReadStateMark(mark))
    )
      throw new Error("invalid read-state request");
    if (!update) return async () => ({ readState: await states.get(sessionId, "local") });
    const seen = request.seenResultId;
    if (seen !== null && typeof seen !== "string") throw new Error("invalid seenResultId");
    const expectedVersion = validText(request.expectedVersion, "expectedVersion");
    const seenResultId = seen === null ? null : validText(seen, "seenResultId");
    return async () => ({
      readState: await states.update(sessionId, "local", expectedVersion, seenResultId, mark),
    });
  }
  #prepareEvents(request: Record<string, unknown>, sessionId: string) {
    if (
      !Number.isInteger(request.limit) ||
      Number(request.limit) < 1 ||
      Number(request.limit) > 100
    )
      throw new Error("limit");
    if (
      request.cursor != null &&
      (typeof request.cursor !== "string" || request.cursor.length > 1024)
    )
      throw new Error("limit");
    const params = { sessionId, cursor: request.cursor ?? null, limit: request.limit };
    const { eventKinds } = peerResponseCapabilities(request.accepts);
    const updates =
      isPeerResponseDeclaration(request.accepts) &&
      request.accepts.eventKinds.includes(REMOTE_CONVERSATION_CLAUDE_UPDATES.peerEventCapability);
    return async () => {
      const page = await this.readers.events(params);
      // Keep the underlying page cursor and warnings even when no rows survive.
      const supported = { ...page, events: page.events.filter(({ kind }) => eventKinds.has(kind)) };
      return updates ? supported : withoutClaudeUpdateSummaries(supported);
    };
  }
  #touchDevice(id: string) {
    const now = this.#now();
    const device = this.#config.authorized[id];
    if (!device || device.last_seen === now) return;
    this.#updateConfig((config) => {
      config.authorized[id]!.last_seen = now;
    }, "batch");
  }
}
