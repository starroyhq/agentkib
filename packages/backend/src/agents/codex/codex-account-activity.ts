import path from "node:path";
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

async function observedQueueItem(session: CodexAppServerSession, threadId: string) {
  // Compatibility: The first supported Codex writer predates native queues.
  // Skipping this service's RPC contributes no proof about other writers.
  if (codexServerVersion(session.userAgent) === MINIMUM_CODEX_WRITER_VERSION) return false;
  const page = await session.request("thread/queue/list", { threadId, limit: 1 }, undefined, 650);
  if (!page || typeof page !== "object" || !("data" in page) || !Array.isArray(page.data))
    return false;
  if ("nextCursor" in page && page.nextCursor != null && typeof page.nextCursor !== "string")
    return false;
  const [item] = page.data;
  return (
    page.data.length === 1 &&
    item != null &&
    typeof item === "object" &&
    typeof item.id === "string" &&
    item.id.length > 0
  );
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
  const home = codexSessionHome(environment);
  if (!path.isAbsolute(home)) throw new Error("account_unavailable");
  let unresolved = false;
  for (const record of catalog.records) {
    const id = record.native_id;
    if (id == null || record.released || record.snapshot?.unwrittenNativeThread === true) continue;
    if (record.archived) {
      if (sameCodexHome(record.home, () => home)) archived.add(id.toLowerCase());
      continue;
    }
    try {
      if (!path.isAbsolute(record.home)) throw new Error("account_unavailable");
      if (pathIdentity(canonicalize(record.home)) !== pathIdentity(canonicalize(home))) continue;
    } catch {
      unresolved = true;
      continue;
    }
    if (!id.trim() || !hasManagedCatalogWorkspace(store, record)) unresolved = true;
    else cold.add(id);
  }
  const activity = async () => {
    const excluded = new Set(archived);
    for (const runner of runners.values()) {
      const id = runner.state.nativeId;
      if (id && !runner.retiring && runner.session.connected) excluded.add(id.toLowerCase());
    }
    const active = await activeAccountThreads(home, excluded);
    host.assertOpen();
    for (const id of follower.activeThreadIds()) {
      if (!archived.has(id.toLowerCase())) active.add(id.toLowerCase());
    }
    if (active.size) return { reason: "running-turn", count: active.size } as const;
  };
  const initial = await activity();
  if (initial) return initial;
  // A warm service's thread ID cannot establish that a cold read uses the same store.
  const connected: [string, CodexAppServerSession][] = [];
  for (const runner of runners.values()) {
    const id = runner.state.nativeId;
    if (!id) continue;
    if (runner.retiring || !runner.session.connected) unresolved = true;
    else connected.push([id, runner.session]);
  }
  if (!cold.size && !connected.length) {
    if (unresolved) throw new Error("account_unavailable");
    return;
  }

  const blocked = { reason: "codex-native-queue" } as const;
  const signal = AbortSignal.timeout(5_000);
  const inspect = async (server: CodexAppServerSession, id: string) => {
    host.assertOpen();
    signal.throwIfAborted();
    // A failed page leaves the evidence incomplete, but another target can still
    // supply a concrete refusal while the same deadline leaves time to read it.
    return observedQueueItem(server, id).catch(() => false);
  };
  const checkConnected = async () => {
    for (const [id, server] of connected) if (await inspect(server, id)) return true;
    return false;
  };
  if (await checkConnected()) return blocked;
  const checkCold = async (reader?: CodexAppServerSession) => {
    if (reader) for (const id of cold) if (await inspect(reader, id)) return true;
    return false;
  };
  const diagnose = async (reader?: CodexAppServerSession) => {
    if (await checkCold(reader)) return true;
    // One bounded repeat can improve the refusal reason. An empty result here
    // still provides no protection against other clients during terminal handoff.
    return connected.length + cold.size > 1 && ((await checkConnected()) || checkCold(reader));
  };
  const executable = cold.size ? codexExecutable(environment) : null;
  const pending = executable
    ? await withCodexAccountServer(executable, environment, signal, diagnose)
    : await diagnose();
  host.assertOpen();
  if (pending) return blocked;
  signal.throwIfAborted();
  const latest = await activity();
  if (latest) return latest;
  throw new Error("account_unavailable");
}
