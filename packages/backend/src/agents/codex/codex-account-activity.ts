import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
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
import type { ManagedCodexState } from "./managed-codex-state";
import {
  hasManagedCatalogWorkspace,
  managedRecordSchema,
  readManagedCatalog,
} from "./managed-session-catalog";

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
  state: Pick<ManagedCodexState, "nativeId" | "record">;
  retiring?: boolean;
};

async function readQueueEvidence(session: CodexAppServerSession, threadId: string) {
  // Compatibility: The first supported Codex writer predates native queues.
  // Skipping this service's RPC contributes no proof about other writers.
  if (codexServerVersion(session.userAgent) === MINIMUM_CODEX_WRITER_VERSION) return "unavailable";
  const page = await session.request("thread/queue/list", { threadId, limit: 1 }, undefined, 650);
  if (
    !page ||
    typeof page !== "object" ||
    Array.isArray(page) ||
    !("data" in page) ||
    !Object.hasOwn(page, "data") ||
    !Array.isArray(page.data)
  )
    return "unavailable";
  const hasCursor = "nextCursor" in page && Object.hasOwn(page, "nextCursor");
  const cursor = hasCursor ? page.nextCursor : undefined;
  // An empty first page needs explicit end-of-list evidence from this service.
  if (page.data.length === 0) return cursor === null ? "empty" : "unavailable";
  if (
    page.data.length !== 1 ||
    (hasCursor && cursor !== null && (typeof cursor !== "string" || !cursor))
  )
    return "unavailable";
  const item: unknown = page.data[0];
  return item != null &&
    typeof item === "object" &&
    !Array.isArray(item) &&
    "id" in item &&
    Object.hasOwn(item, "id") &&
    typeof item.id === "string" &&
    item.id.trim().length > 0
    ? "pending"
    : "unavailable";
}

function locationStamp(file: string, trackContents = false) {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return [
    pathIdentity(file),
    stat && `${stat.dev}:${stat.ino}`,
    trackContents && stat && `${stat.mtimeNs}:${stat.ctimeNs}`,
  ];
}

export function expandSqliteUserHome(
  value: string,
  environment: NodeJS.ProcessEnv,
  platform = process.platform,
) {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const prefix = /^~(?:\/+|$)/.exec(value) ?? (windows ? /^~\\+/.exec(value) : null);
  if (!prefix) return value;
  // Codex uses the service's HOME on Unix and the OS user profile on Windows.
  const home = (!windows && environment.HOME) || os.userInfo().homedir;
  if (!paths.isAbsolute(home)) throw new Error("account_unavailable");
  return paths.resolve(home, value.slice(prefix[0].length));
}

function accountStateIndexHome(home: string, configFile: string, environment: NodeJS.ProcessEnv) {
  try {
    const config = statSync(configFile, { throwIfNoEntry: false });
    if (config) {
      if (!config.isFile()) throw new Error("account_unavailable");
      const { sqlite_home } = parseToml(readFileSync(configFile, "utf8"));
      if (sqlite_home !== undefined) {
        if (typeof sqlite_home !== "string" || !sqlite_home.trim())
          throw new Error("account_unavailable");
        return path.resolve(home, expandSqliteUserHome(sqlite_home, environment));
      }
    }
    const override = environment.CODEX_SQLITE_HOME?.trim();
    const sqliteHome = override && expandSqliteUserHome(override, environment);
    if (sqliteHome && !path.isAbsolute(sqliteHome)) throw new Error("account_unavailable");
    return sqliteHome || home;
  } catch {
    throw new Error("account_unavailable");
  }
}

function collectQueueTargets(
  {
    dataDir,
    store,
    environment,
  }: { dataDir: string; store: BackendStore; environment: NodeJS.ProcessEnv },
  runners: ReadonlyMap<string, QueueOwner>,
) {
  const catalog = readManagedCatalog(dataDir);
  if (!catalog.complete) throw new Error("account_unavailable");
  const bySession = new Map(catalog.records.map((record) => [record.id, record]));
  const cold = new Map<
    string,
    { threadId: string; sessionId: string; workspaceId: string; workspace: string; cwd?: string }
  >();
  const archived = new Set<string>();
  const claimed = new Set<string>();
  const home = codexSessionHome(environment);
  if (!path.isAbsolute(home)) throw new Error("account_unavailable");
  const configFile = path.join(home, "config.toml");
  const sqliteHome = accountStateIndexHome(home, configFile, environment);
  const executable = codexExecutable(environment);
  const configuration = [
    locationStamp(home),
    locationStamp(configFile, true),
    locationStamp(sqliteHome),
    executable && locationStamp(executable, true),
  ];
  let unresolved = false;
  for (const record of catalog.records) {
    const id = record.native_id;
    if (id == null || record.released) continue;
    const key = id.toLowerCase();
    if (record.archived) {
      if (record.snapshot?.unwrittenNativeThread !== true && sameCodexHome(record.home, () => home))
        archived.add(key);
      continue;
    }
    try {
      if (!path.isAbsolute(record.home)) throw new Error("account_unavailable");
      if (pathIdentity(canonicalize(record.home)) !== pathIdentity(canonicalize(home))) continue;
    } catch {
      unresolved = true;
      continue;
    }
    claimed.add(key);
    if (record.snapshot?.unwrittenNativeThread === true) continue;
    if (!id.trim() || !hasManagedCatalogWorkspace(store, record) || cold.has(key)) {
      unresolved = true;
    } else {
      cold.set(key, {
        threadId: id,
        sessionId: record.id,
        workspaceId: record.workspace_id,
        workspace: record.workspace,
        cwd: record.cwd,
      });
    }
  }
  // Archived records can share a native ID with a separate, still active owner.
  for (const key of claimed) archived.delete(key);
  // A warm service's thread ID cannot establish that a cold read uses the same store.
  const connected = new Map<string, { threadId: string; server: CodexAppServerSession }>();
  for (const [sessionId, runner] of runners) {
    const { nativeId, record } = runner.state;
    if (runner.retiring || !runner.session.connected || !nativeId || !nativeId.trim()) {
      unresolved = true;
      continue;
    }
    const binding = managedRecordSchema.safeParse(record);
    if (
      !binding.success ||
      !sameCodexHome(binding.data.home, () => home) ||
      !hasManagedCatalogWorkspace(store, binding.data)
    ) {
      unresolved = true;
      continue;
    }
    const key = nativeId.toLowerCase();
    const expected = cold.get(key);
    const persisted = bySession.get(sessionId);
    if (
      persisted?.native_id?.toLowerCase() !== key ||
      persisted.workspace_id !== binding.data.workspace_id ||
      !sameCodexHome(persisted.home, () => home) ||
      persisted.archived ||
      persisted.released ||
      (expected && expected.sessionId !== sessionId)
    )
      unresolved = true;
    connected.set(sessionId, { threadId: nativeId, server: runner.session });
  }
  const fingerprint = JSON.stringify([configuration, [...archived].sort(), [...cold].sort()]);
  return { home, sqliteHome, archived, cold, connected, executable, unresolved, fingerprint };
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
  const readEnvironment = () => ({ ...process.env, ...host.environment });
  const environment = readEnvironment();
  const budgetMs = 5_000;
  const deadline = performance.now() + budgetMs;
  const signal = AbortSignal.timeout(budgetMs);
  const assertCurrent = () => {
    host.assertOpen();
    if (signal.aborted || performance.now() >= deadline) throw new Error("account_unavailable");
  };
  const targets = collectQueueTargets({ ...host, environment }, runners);
  const activity = async () => {
    const excluded = new Set(targets.archived);
    for (const { threadId } of targets.connected.values()) excluded.add(threadId.toLowerCase());
    const active = await activeAccountThreads(targets.home, targets.sqliteHome, excluded);
    host.assertOpen();
    for (const id of follower.activeThreadIds()) {
      if (!targets.archived.has(id.toLowerCase())) active.add(id.toLowerCase());
    }
    if (active.size) return { reason: "running-turn", count: active.size } as const;
  };
  const initial = await activity();
  if (initial) return initial;
  const blocked = { reason: "codex-native-queue" } as const;
  const { cold, connected, executable } = targets;
  let unavailable = targets.unresolved;
  const inspect = async (server: CodexAppServerSession, id: string) => {
    assertCurrent();
    // A failed page leaves the evidence incomplete, but another target can still
    // supply a concrete refusal while the same deadline leaves time to read it.
    const evidence = await readQueueEvidence(server, id).catch(() => "unavailable");
    if (evidence === "unavailable") unavailable = true;
    return evidence === "pending";
  };
  const checkConnected = async () => {
    for (const { threadId, server } of connected.values())
      if (await inspect(server, threadId)) return true;
    return false;
  };
  if (await checkConnected()) return blocked;
  const checkCold = async (reader?: CodexAppServerSession) => {
    if (reader)
      for (const { threadId } of cold.values()) if (await inspect(reader, threadId)) return true;
    return false;
  };
  const diagnose = async (reader?: CodexAppServerSession) => {
    if (await checkCold(reader)) return true;
    // One bounded repeat can improve the refusal reason. An empty result here
    // still provides no protection against other clients during terminal handoff.
    return connected.size + cold.size > 1 && ((await checkConnected()) || checkCold(reader));
  };
  if (cold.size && !executable) unavailable = true;
  const markUnavailable = () => {
    unavailable = true;
  };
  const pending =
    cold.size && executable
      ? await withCodexAccountServer(
          executable,
          environment,
          signal,
          diagnose,
          markUnavailable,
        ).catch(() => {
          markUnavailable();
          return false;
        })
      : await diagnose();
  host.assertOpen();
  if (pending) return blocked;
  assertCurrent();
  const latest = await activity();
  if (latest) return latest;
  const current = collectQueueTargets({ ...host, environment: readEnvironment() }, runners);
  if (
    unavailable ||
    current.unresolved ||
    current.fingerprint !== targets.fingerprint ||
    current.connected.size !== connected.size ||
    [...connected].some(([id, seen]) => {
      const owner = current.connected.get(id);
      return owner?.server !== seen.server || owner.threadId !== seen.threadId;
    })
  )
    throw new Error("account_unavailable");
  assertCurrent();
  // Login accepts empty queues from every observed service. External writes were confirmed
  // 18–31 ms before simulated terminal handoff in earlier probes and up to 91.97 ms in review.
  // These are samples, not a bound. Tasks can run during login after a late write or in an
  // undiscovered store, and changing accounts can affect which account accrues their usage.
}
