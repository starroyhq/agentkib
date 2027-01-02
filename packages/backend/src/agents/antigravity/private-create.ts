import { lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed-ledger";
import {
  managedBindingHostId,
  type ManagedBinding,
  type ManagedBindingIdentity,
} from "../../sessions/managed-bindings";
import { AcpUndispatchedError } from "./antigravity-acp";
import {
  AntigravityLocalStore,
  type AntigravityTrajectoryVersion,
} from "./antigravity-local-store";
import {
  acquireAntigravityDefaultLibraryLease,
  acquireAntigravitySessionLease,
  AntigravitySessionLease,
} from "./session-lease";
import type { AntigravitySessionHost } from "./session-host";
import { assertPrivateBindingAction } from "./private-create-ledger";

export function privateCreateConfigured(environment: NodeJS.ProcessEnv) {
  return environment.AGENTKIB_ANTIGRAVITY_PRIVATE_ROOT !== undefined;
}

function inside(root: string, child: string) {
  const path = relative(root, child);
  return !!path && path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

function directory(path: string) {
  if (!isAbsolute(path) || realpathSync(path) !== path) throw new Error("invalid-private-root");
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid?.() ?? -1))
    throw new Error("invalid-private-root");
  return stat;
}

/** Explicit isolation contract for the effective environment of the ACP child. */
export function privateCreateScope(
  host: Pick<AntigravitySessionHost, "environment" | "dataDir">,
  workspace?: string,
) {
  const environment = { ...process.env, ...host.environment };
  const root = host.environment.AGENTKIB_ANTIGRAVITY_PRIVATE_ROOT;
  try {
    if (!root || !environment.HOME) throw new Error("invalid-private-root");
    const home = environment.HOME;
    const isolated = directory(root);
    const data = host.dataDir;
    const children = [home, data, ...(workspace ? [workspace] : [])];
    if (
      (isolated.mode & 0o077n) !== 0n ||
      home === realpathSync(userInfo().homedir) ||
      children.some((path) => !inside(root, path)) ||
      children.some((path, index) =>
        children.some(
          (other, otherIndex) => index !== otherIndex && (path === other || inside(path, other)),
        ),
      )
    )
      throw new Error("invalid-private-root");
    const directories = [
      root,
      ...children,
      join(home, ".gemini"),
      join(home, ".gemini", "antigravity-cli"),
    ];
    const identities = directories.map((path) => {
      const { dev, ino } = directory(path);
      return `${dev}:${ino}`;
    });
    // The default CLI must derive its library from this HOME, as the local reader does.
    for (const key of ["USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "GEMINI_HOME"])
      delete environment[key];
    return {
      environment,
      root,
      home,
      verify: () => {
        try {
          directories.forEach((path, index) => {
            const { dev, ino, mode } = directory(path);
            if (`${dev}:${ino}` !== identities[index] || (index === 0 && (mode & 0o077n) !== 0n))
              throw new Error("private-root-changed");
          });
        } catch {
          throw new AcpUndispatchedError("session-open-elsewhere");
        }
      },
    };
  } catch {
    throw new AcpUndispatchedError("session-unavailable");
  }
}

export async function preparePrivateCreate(host: AntigravitySessionHost, workspace: string) {
  const scope = privateCreateScope(host, workspace);
  const local = new AntigravityLocalStore(scope.environment);
  const originalTrajectories = await local.cliTrajectorySnapshot();
  let transferred = false;
  let exited = false;
  let releaseSession: (() => void) | undefined;
  let releaseLibrary: (() => void) | undefined;
  const lease = new AntigravitySessionLease(() => {
    exited = true;
    try {
      releaseSession?.();
    } finally {
      releaseLibrary?.();
    }
  });
  const prove = (nativeId: string) => {
    if (exited) throw new AcpUndispatchedError("session-unavailable");
    scope.verify();
    const version = local.provePrivateWorkspace(nativeId, workspace);
    scope.verify();
    return version;
  };
  return {
    ...scope,
    lease,
    lifecycle: {
      transfer: () => {
        transferred = true;
      },
      release: lease.confirmExit,
    },
    finish: () => {
      if (!transferred) lease.confirmExit();
    },
    bind(
      request: { requestId: string; workspaceId: string },
      nativeId: string,
      provePreflight: (
        database: DatabaseSync,
        identity: ManagedBindingIdentity,
        physicalIdentity: string,
        sessionKey: (native: string) => string,
        trajectory: (native: string) => string | null,
      ) => void,
    ) {
      if (originalTrajectories.has(nativeId.toLowerCase()))
        throw new AcpUndispatchedError("session-open-elsewhere");
      const version = prove(nativeId);
      if (!version.cli || !version.cliDatabaseIdentity)
        throw new AcpUndispatchedError("session-unavailable");
      const sessions = host.store.sessions;
      const sessionId = sessions.id("antigravity", nativeId);
      releaseSession = acquireAntigravitySessionLease(host.dataDir, sessionId);
      releaseLibrary = acquireAntigravityDefaultLibraryLease(
        scope.home,
        version.cliDatabaseIdentity,
      );
      const identity: ManagedBindingIdentity = {
        sessionId,
        provider: "antigravity",
        nativeId,
        slotId: null,
        verifiedCwd: workspace,
        workspaceId: request.workspaceId,
        workspaceRoot: workspace,
        hostId: managedBindingHostId(sessions.identitySalt()),
        storageScope: "provider-default",
        ownershipMode: "agentkib-managed",
        originRequestId: request.requestId,
      };
      const sessionKey = (id: string) => sessions.id("antigravity", id);
      const trajectory = (id: string) =>
        local.trajectoryVersion(id, true, true).cliDatabaseIdentity;
      if (
        !withManagedLedgerReader(
          host.dataDir,
          (database) => {
            database.exec("BEGIN");
            try {
              if (!version.cliDatabaseIdentity) return false;
              provePreflight(
                database,
                identity,
                version.cliDatabaseIdentity,
                sessionKey,
                trajectory,
              );
              return true;
            } finally {
              database.exec("ROLLBACK");
            }
          },
          "no-wait",
        )
      )
        throw new AcpUndispatchedError("session-unavailable");
      return {
        identity,
        version,
        sessionKey,
        trajectory,
        verify: (beforePrompt: boolean) => {
          const current = prove(nativeId);
          if (
            current.cliDatabaseIdentity !== version.cliDatabaseIdentity ||
            (beforePrompt && current.cli !== version.cli)
          )
            throw new AcpUndispatchedError("session-open-elsewhere");
        },
      };
    },
  };
}

export function verifyPrivateCreateOrigin(
  host: AntigravitySessionHost,
  binding: ManagedBinding,
  version: AntigravityTrajectoryVersion,
  database?: DatabaseSync,
) {
  const local = new AntigravityLocalStore(host.environment);
  assertPrivateBindingAction(
    host.dataDir,
    binding,
    host.runtimeBootId,
    version.cliDatabaseIdentity,
    (id) => host.store.sessions.id("antigravity", id),
    (id) => local.trajectoryVersion(id, true, true).cliDatabaseIdentity,
    (physicalIdentity) => {
      const scope = privateCreateScope(host, binding.verifiedCwd);
      const current = new AntigravityLocalStore(scope.environment).provePrivateWorkspace(
        binding.nativeId,
        binding.verifiedCwd,
      );
      scope.verify();
      if (current.cliDatabaseIdentity !== physicalIdentity)
        throw new AcpUndispatchedError("session-unavailable");
    },
    database,
  );
}
