import type { LocalAgentAccountStatus } from "../../local-runtime-ipc";
import { canonicalize, pathIdentity } from "../../paths";
import type { BackendStore } from "../../store";
import type { CodexAppServerSession } from "./codex-app-server";
import { codexExecutable } from "./codex-executable";
import { activeAccountThreads } from "./codex-external-turns";
import { withCodexAccountServer } from "./codex-quota-reader";
import { codexServerVersion, MINIMUM_CODEX_WRITER_VERSION } from "./codex-runtime-preflight";
import { codexSessionHome } from "./codex-sessions";
import type { CodexDesktopFollower } from "./desktop-follower";
import { hasManagedCatalogWorkspace, readManagedCatalog } from "./managed-session-catalog";

type Resident = {
  session: { connected: boolean; closed: boolean };
  retiring?: boolean;
  state: { status: string; turnId: string | null; pendingTurnStart?: boolean };
};

export function* runningCodexSessions(
  starting: ReadonlyMap<string, Resident>,
  runners: ReadonlyMap<string, Resident>,
  inspect?: (id: string) => void,
) {
  for (const [id, runner] of new Map([...starting, ...runners])) {
    // A disconnect or a shutdown timeout says nothing about an unsettled native write.
    if (runner.session.closed) continue;
    const { status, turnId, pendingTurnStart } = runner.state;
    if (status === "running" && runner.session.connected && !runner.retiring) yield id;
    else if (
      starting.has(id) ||
      pendingTurnStart ||
      ["running", "starting", "awaiting-approval", "waiting-input"].includes(status) ||
      (status === "outcome-unknown" && turnId !== null)
    )
      inspect?.(id);
  }
}

export function sameCodexHome(home: string, current: () => string): boolean {
  try {
    return pathIdentity(canonicalize(home)) === pathIdentity(canonicalize(current()));
  } catch {
    return false;
  }
}

type QueueOwner = {
  session: CodexAppServerSession;
  state: { nativeId: string | null };
  retiring?: boolean;
};

async function queued(session: CodexAppServerSession, threadId: string) {
  // Compatibility: The first supported Codex writer predates native queues.
  // Every later release must return an unambiguous empty page.
  if (codexServerVersion(session.userAgent) === MINIMUM_CODEX_WRITER_VERSION) return false;
  const result = await session.request("thread/queue/list", { threadId, limit: 1 }, undefined, 650);
  if (!result || typeof result !== "object" || !("data" in result) || !Array.isArray(result.data))
    throw new Error("account_unavailable");
  if (result.data.length) return true;
  if ("nextCursor" in result && result.nextCursor != null) throw new Error("account_unavailable");
  return false;
}

export async function codexAccountBlock(
  host: {
    dataDir: string;
    store: BackendStore;
    environment: NodeJS.ProcessEnv;
    assertOpen(): void;
  },
  runners: ReadonlyMap<string, QueueOwner>,
  follower: Pick<CodexDesktopFollower, "activeThreadIds">,
): Promise<LocalAgentAccountStatus["blocking"]> {
  const { dataDir, store, environment } = host;
  const catalog = readManagedCatalog(dataDir);
  if (!catalog.complete) throw new Error("account_unavailable");
  const cold = new Set<string>();
  const archived = new Set<string>();
  const home = () => codexSessionHome(environment);
  for (const record of catalog.records) {
    const id = record.native_id;
    if (!id || !sameCodexHome(record.home, home)) continue;
    if (record.archived) archived.add(id.toLowerCase());
    if (
      record.archived ||
      record.released ||
      record.snapshot?.unwrittenNativeThread === true ||
      !hasManagedCatalogWorkspace(store, record)
    )
      continue;
    cold.add(id);
  }
  const activity = async () => {
    const excluded = new Set(archived);
    for (const runner of runners.values()) {
      const id = runner.state.nativeId;
      if (id && !runner.retiring && runner.session.connected) excluded.add(id.toLowerCase());
    }
    const active = await activeAccountThreads(home(), excluded);
    host.assertOpen();
    for (const id of follower.activeThreadIds()) {
      if (!archived.has(id.toLowerCase())) active.add(id.toLowerCase());
    }
    if (active.size) return { reason: "running-turn", count: active.size } as const;
  };
  const initial = await activity();
  if (initial) return initial;
  const connected = new Map<string, CodexAppServerSession>();
  for (const runner of runners.values()) {
    const id = runner.state.nativeId;
    if (!id || runner.retiring || !runner.session.connected) continue;
    cold.delete(id);
    connected.set(id, runner.session);
  }
  if (!cold.size && !connected.size) return;
  const blocked = { reason: "codex-native-queue" } as const;
  const signal = AbortSignal.timeout(5_000);
  const checkQueues = async (coldReader?: CodexAppServerSession) => {
    const inspect = (server: CodexAppServerSession, id: string) => {
      host.assertOpen();
      signal.throwIfAborted();
      return queued(server, id);
    };
    const anyColdQueued = async (ids: Iterable<string>) => {
      if (!coldReader) return false;
      for (const id of ids) if (await inspect(coldReader, id)) return true;
      return false;
    };
    const anyConnectedQueued = async () =>
      (await Promise.all([...connected].map(([id, server]) => inspect(server, id)))).some(Boolean);
    if ((await anyColdQueued(cold)) || (await anyConnectedQueued())) return blocked;
    // Without an atomic profile-wide queue snapshot, recheck the first reads
    // after the whole batch, with the earliest cold thread checked last.
    if (
      cold.size + connected.size > 1 &&
      ((await anyConnectedQueued()) || (await anyColdQueued([...cold].reverse())))
    )
      return blocked;
  };
  let pending: typeof blocked | undefined;
  if (cold.size) {
    const executable = codexExecutable(environment);
    if (!executable) throw new Error("account_unavailable");
    // One bounded reader, with no writer leases or thread/resume.
    pending = await withCodexAccountServer(executable, environment, signal, checkQueues);
  } else pending = await checkQueues();
  signal.throwIfAborted();
  host.assertOpen();
  // Queue reads and cold server shutdown may outlive the first observation.
  return pending ?? activity();
}
