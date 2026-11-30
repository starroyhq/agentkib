import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir, type NetworkInterfaceInfo } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SESSION_COLLECTIONS } from "@agentkib/runtime-protocol";
import { afterEach, vi } from "vitest";
import { CodexSessions } from "../../../../packages/backend/src/agents/codex/codex-sessions";
import { Commands } from "../../../../packages/backend/src/commands";
import { canonicalize } from "../../../../packages/backend/src/paths";
import { RemoteAgent } from "../../../../packages/backend/src/remote-agent";
import {
  exchangeRemotePeer,
  loadRemoteTlsIdentity,
  type RemoteTlsIdentity,
  type RemoteTlsRequestHandler,
} from "../../../../packages/backend/src/remote-tls";
import { ScopeVersions } from "../../../../packages/backend/src/scope-versions";
import { SessionIndex } from "../../../../packages/backend/src/session-index";
import { SessionReaders } from "../../../../packages/backend/src/session-readers";
import { BackendStore } from "../../../../packages/backend/src/store";

type HandlerOutcome = { result: unknown } | { error: unknown };
type PairingAttempt = { nonce: string; challenge: string };
type PairingRequest = { id: string; name: string; expires_at: number };
type RequestObserver = (
  request: Record<string, unknown>,
  signal: AbortSignal,
  peerId: string,
  address: string,
) => void;

const peerWire = vi.hoisted(() => ({
  address: "192.168.20.10:39091",
  interfaceAddresses: ["192.168.20.10"],
  interfacesWithoutMac: new Set<string>(),
  hasInterface: true,
  browsers: new Map<EventEmitter, EventEmitter>(),
  advertisements: new Map<string, unknown[]>(),
  endpoints: new Map<string, string>(),
  beforeListen: undefined as ((address: string) => void | Promise<void>) | undefined,
  beforeRequest: undefined as
    | ((...args: Parameters<RequestObserver>) => void | Promise<void>)
    | undefined,
  requestStarted: undefined as RequestObserver | undefined,
  afterReply: undefined as
    | ((operation: unknown, outcome: HandlerOutcome) => void | Promise<void>)
    | undefined,
  afterExchange: undefined as
    | ((request: Record<string, unknown>, outcome: HandlerOutcome, address: string) => void)
    | undefined,
}));
export { peerWire };

function fixtureInterfaces(): Record<string, NetworkInterfaceInfo[]> {
  return {
    fixture: peerWire.hasInterface
      ? peerWire.interfaceAddresses.map((address) => ({
          address,
          family: "IPv4",
          internal: false,
          mac: peerWire.interfacesWithoutMac.has(address)
            ? "00:00:00:00:00:00"
            : "01:23:45:67:89:ab",
          netmask: "255.255.255.0",
          cidr: `${address}/24`,
        }))
      : [],
  };
}

vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  networkInterfaces: fixtureInterfaces,
}));

vi.mock("../../../../packages/backend/node_modules/bonjour-service", async (original) => {
  const { default: Bonjour } =
    await original<typeof import("../../../../packages/backend/node_modules/bonjour-service")>();
  const os = createRequire(import.meta.url)("node:os") as typeof import("node:os");
  return {
    default: class {
      #browser: InstanceType<typeof Bonjour.Browser> | undefined;

      find(options: ConstructorParameters<typeof Bonjour.Browser>[1]) {
        const mdns = Object.assign(new EventEmitter(), { query() {} });
        const browser = new Bonjour.Browser(mdns, options);
        this.#browser = browser;
        peerWire.browsers.set(browser, mdns);
        return browser;
      }

      publish(options: ConstructorParameters<typeof Bonjour.Service>[0]) {
        const id = options.txt?.id;
        const service = new Bonjour.Service(
          options,
          () => undefined,
          () => {
            if (typeof id === "string") peerWire.advertisements.delete(id);
          },
        );
        if (typeof id === "string") {
          const interfaces = vi
            .spyOn(os, "networkInterfaces")
            .mockImplementation(fixtureInterfaces);
          try {
            peerWire.advertisements.set(id, service.records());
          } finally {
            interfaces.mockRestore();
          }
        }
        return service;
      }

      destroy() {
        if (this.#browser) peerWire.browsers.delete(this.#browser);
      }
    },
  };
});

vi.mock("../../../../packages/backend/src/remote-tls", async (original) => {
  const tls = await original<typeof import("../../../../packages/backend/src/remote-tls")>();
  return {
    ...tls,
    // Synthetic endpoint names are only mapped to sockets opened by this fixture.
    listenRemoteAgent: async (
      identity: RemoteTlsIdentity,
      address: string,
      handler: RemoteTlsRequestHandler,
    ) => {
      if (peerWire.beforeListen) await peerWire.beforeListen(address);
      const listener = await tls.listenRemoteAgent(
        identity,
        "127.0.0.1:0",
        async (peerId, request, signal, guardWrite) => {
          if (peerWire.beforeRequest)
            await peerWire.beforeRequest(request, signal, peerId, address);
          const pending = handler(peerId, request, signal, guardWrite);
          peerWire.requestStarted?.(request, signal, peerId, address);
          let result: unknown;
          try {
            result = await pending;
          } catch (error) {
            if (peerWire.afterReply) await peerWire.afterReply(request.op, { error });
            throw error;
          }
          if (peerWire.afterReply) await peerWire.afterReply(request.op, { result });
          return result;
        },
        { allowLoopback: true },
      );
      peerWire.endpoints.set(address, listener.address);
      return {
        ...listener,
        address,
        close() {
          if (peerWire.endpoints.get(address) === listener.address)
            peerWire.endpoints.delete(address);
          return listener.close();
        },
      };
    },
    exchangeRemotePeer: async (
      identity: RemoteTlsIdentity,
      address: string,
      pin: string | null,
      body: Record<string, unknown>,
      options?: Parameters<typeof tls.exchangeRemotePeer>[4],
    ) => {
      const endpoint = peerWire.endpoints.get(address);
      try {
        if (!endpoint) throw new Error("REMOTE_OFFLINE");
        const exchanged = await tls.exchangeRemotePeer(identity, endpoint, pin, body, {
          ...options,
          allowLoopback: true,
        });
        peerWire.afterExchange?.(body, { result: exchanged.result }, address);
        return exchanged;
      } catch (error) {
        peerWire.afterExchange?.(body, { error }, address);
        throw error;
      }
    },
  };
});

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  peerWire.interfaceAddresses = ["192.168.20.10"];
  peerWire.interfacesWithoutMac.clear();
  peerWire.hasInterface = true;
  peerWire.beforeListen = undefined;
  peerWire.beforeRequest = undefined;
  peerWire.requestStarted = undefined;
  peerWire.afterReply = undefined;
  peerWire.afterExchange = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  peerWire.browsers.clear();
  peerWire.advertisements.clear();
  peerWire.endpoints.clear();
});

export function announcePeer(id: string, address: string) {
  const [host, port] = address.split(":");
  for (const browser of peerWire.browsers.keys())
    browser.emit("up", {
      fqdn: `fixture-peer-${id}.local`,
      addresses: [host],
      port: Number(port),
      txt: { id, name: "Discovered fixture" },
    });
}

export function announcePublishedPeer(id: string) {
  const answers = peerWire.advertisements.get(id);
  if (!answers) throw new Error("Missing fixture advertisement");
  for (const mdns of peerWire.browsers.values())
    mdns.emit("response", { answers, additionals: [] });
}

export const message = "Synthetic peer history";
export const workspaceId = "fixture-workspace";
const nativeId = "thread-0";

export function holdReply(operation: string) {
  const settled = Promise.withResolvers<HandlerOutcome>();
  const send = Promise.withResolvers<void>();
  let held = false;
  peerWire.afterReply = async (requestOperation, outcome) => {
    if (requestOperation !== operation || held) return;
    held = true;
    settled.resolve(outcome);
    await send.promise;
  };
  cleanups.push(send.resolve);
  return { settled: settled.promise, send: send.resolve };
}

export interface PeerStatus {
  local: { enabled: boolean; address: string | null; id: string; name: string };
  pairing_code: string | null;
  pairing_expires_at: number | null;
  pending: { id: string; device_id: string; status: string; verification: string }[];
  authorized: { id: string; grant_id: string }[];
  connections: { id: string; address: string; status: string; error: string | null }[];
}

export function peerStatus(agent: RemoteAgent) {
  return agent.request({ operation: "status" }) as Promise<PeerStatus>;
}

export async function peerFixture({
  readStates,
  pair = true,
}: {
  readStates?: ConstructorParameters<typeof RemoteAgent>[4];
  pair?: boolean | { existingGrantId: string };
} = {}) {
  const root = canonicalize(mkdtempSync(path.join(tmpdir(), "agentkib-peer-scope-tls-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "codex");
  const workspace = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(workspace);
  const versions = new ScopeVersions(() => {});
  const store = new BackendStore(path.join(root, "agentkib.db"), {
    onWorkspaceRegistryChanged: versions.registryChanged,
    onSessionAttributionChanged: versions.attributionChanged,
  });
  cleanups.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES (?,?,?,'healthy',0)",
    workspaceId,
    workspace,
    "Fixture workspace",
  );
  const transcript = path.join(home, `${nativeId}.jsonl`);
  writeFileSync(
    transcript,
    [
      {
        type: "session_meta",
        payload: { id: nativeId, cwd: workspace, source: "cli" },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: message }],
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  const nativeDb = new DatabaseSync(path.join(home, "state_1.sqlite"));
  try {
    nativeDb.exec(
      "CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,title TEXT,source TEXT,thread_source TEXT)",
    );
    nativeDb
      .prepare("INSERT INTO threads VALUES(?,?,?,?,NULL,'user')")
      .run(nativeId, transcript, workspace, "Fixture conversation");
  } finally {
    nativeDb.close();
  }
  const environment = { CODEX_HOME: home, HOME: root, USERPROFILE: root, PATH: "" };
  const native = new CodexSessions(environment);
  cleanups.push(() => native.close());
  store.sessions.sync(
    workspaceId,
    "codex",
    native.list(workspace).sessions.map((item) => item.session),
  );
  const sessionId = store.sessions.id("codex", nativeId);
  const commands = new Commands();
  cleanups.push(() => commands.close());
  const readers = new SessionReaders(store.sessions, commands, environment, { profiles: () => [] });
  cleanups.push(() => readers.close());
  // Use real index reads and explicit committed fixture updates, with no background file watcher.
  const index = new SessionIndex(store.sessions, { list: readers.list.bind(readers) }, () => true);
  cleanups.push(() => index.close());
  function makeAgent(directory: string) {
    const agent = new RemoteAgent(directory, store, readers, index, readStates, () =>
      versions.stamp(),
    );
    cleanups.push(() => agent.close());
    return agent;
  }
  const address = peerWire.address;
  const viewerDirectory = path.join(root, "viewer");
  const viewer = loadRemoteTlsIdentity(viewerDirectory);
  if (typeof pair !== "boolean") {
    const directory = path.join(root, "remote");
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(
      path.join(directory, "devices.json"),
      JSON.stringify({
        name: "Fixture host",
        enabled: true,
        address,
        authorized: {
          [viewer.id]: {
            id: viewer.id,
            name: "Fixture viewer",
            approved_at: 1,
            last_seen: null,
            grant_id: pair.existingGrantId,
          },
        },
        connections: {},
      }),
      { mode: 0o600 },
    );
  }
  let host = makeAgent(root);
  let deviceCount = 0;
  const configureHost = (enabled: boolean, endpoint = address, name = "Fixture host") =>
    host.request({
      operation: "configure",
      enabled,
      address: endpoint,
      name,
    }) as Promise<PeerStatus>;
  const { local } = await configureHost(true);
  const exchange = async (
    request: Record<string, unknown>,
    identity = viewer,
    endpoint = address,
  ) => (await exchangeRemotePeer(identity, endpoint, local.id, request)).result;
  const generateCode = async () => {
    const status = (await host.request({ operation: "generate-code" })) as PeerStatus;
    if (!status.pairing_code) throw new Error("Missing fixture pairing code");
    return status.pairing_code;
  };
  const beginPairing = async (identity = viewer): Promise<PairingAttempt> => {
    const nonce = randomBytes(32);
    const { nonce: challenge } = (await exchange(
      { op: "pair-begin", commitment: createHash("sha256").update(nonce).digest("hex") },
      identity,
    )) as { nonce: string };
    return { nonce: nonce.toString("hex"), challenge };
  };
  const finishPairing = async (attempt: PairingAttempt, code: string, identity = viewer) =>
    (await exchange(
      { op: "pair-finish", ...attempt, name: "Fixture viewer", code },
      identity,
    )) as PairingRequest;
  const requestPairing = async (code: string, identity = viewer) =>
    finishPairing(await beginPairing(identity), code, identity);
  const approveViewer = async () => {
    const { id } = await requestPairing(await generateCode());
    await host.request({ operation: "approve", id });
    return id;
  };
  if (pair === true) await approveViewer();

  return {
    store,
    readers,
    index,
    versions,
    workspaceId,
    sessionId,
    address,
    hostId: local.id,
    viewer,
    get host() {
      return host;
    },
    configureHost,
    generateCode,
    beginPairing,
    finishPairing,
    requestPairing,
    approveViewer,
    exchange,
    newIdentity: () => loadRemoteTlsIdentity(path.join(root, `identity-${++deviceCount}`)),
    makeController: () => makeAgent(path.join(root, `controller-${++deviceCount}`)),
    pairedController: async () => {
      writeFileSync(
        path.join(viewerDirectory, "remote", "devices.json"),
        JSON.stringify({
          name: "Fixture viewer",
          enabled: false,
          address: null,
          authorized: {},
          connections: {
            [local.id]: {
              id: local.id,
              name: local.name,
              address,
              status: "disconnected",
              last_seen: null,
              error: null,
            },
          },
        }),
        { mode: 0o600 },
      );
      const controller = makeAgent(viewerDirectory);
      await controller.request({ operation: "connect", id: local.id });
      return controller;
    },
    async restartHost() {
      await host.close();
      host = makeAgent(root);
      await host.start();
      return peerStatus(host);
    },
    readHostConfig() {
      return JSON.parse(readFileSync(path.join(root, "remote", "devices.json"), "utf8")) as {
        enabled: boolean;
        address: string | null;
        authorized: Record<string, { grant_id: string }>;
      };
    },
    readViewerConfig() {
      return JSON.parse(
        readFileSync(path.join(viewerDirectory, "remote", "devices.json"), "utf8"),
      ) as {
        connections: Record<string, PeerStatus["connections"][number]>;
      };
    },
    catalog: () => exchange({ op: "catalog" }),
    history: (limit = 50) => exchange({ op: "events", session_id: sessionId, limit }),
    disableIndex: () =>
      writeFileSync(
        path.join(root, "preferences.json"),
        JSON.stringify({ session_index_enabled: false }),
      ),
    moveToProjectless: () => {
      writeFileSync(
        path.join(home, ".codex-global-state.json"),
        JSON.stringify({ "projectless-thread-ids": [nativeId] }),
      );
      store.sessions.sync(
        SESSION_COLLECTIONS.projectless,
        "codex",
        native.list(null, { collection: "projectless" }).sessions.map((item) => item.session),
      );
    },
  };
}
