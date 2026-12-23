import { statSync } from "node:fs";
import path from "node:path";
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { canonicalize, lexicalPathIdentity } from "../paths";
import { assertReadDeliveryDatabase, type ReadDeliveryDatabase } from "./read-delivery-database";
import { assertReadDeliveryHistory, type ReadDeliveryHistory } from "./read-delivery-history";
import { assertReadDeliveryLease, type ReadDeliveryLease } from "./read-delivery-lease";
import {
  assertReadDeliveryExecutables,
  type ReadDeliveryExecutables,
} from "./read-delivery-executable";

const directoryRoles = [
  "home",
  "registered-home",
  "workspace",
  "registered-workspace",
  "execution-directory",
  "native-directory",
  "native-confirmation",
] as const;
type DirectoryRole = (typeof directoryRoles)[number];
type DirectoryState =
  | { readonly state: "directory"; readonly canonical: string; readonly identity: string }
  | { readonly state: "absent" | "not-directory" | "unverifiable" | "probe-failed" };
export type ReadDeliveryDirectory = DirectoryState & {
  readonly role: DirectoryRole;
  readonly entry: string;
};
export type ReadDeliveryDirectoryIdentity = ReadDeliveryDirectory & { state: "directory" };

const location = [
  "home",
  "registered-home",
  "workspace",
  "registered-workspace",
  "execution-directory",
] as const;
const native = [...location, "native-directory"] as const;
const requirements = {
  registered: location,
  native,
  partial: [...native, "native-confirmation"],
  "owner-wait-empty": [],
  "limited-capabilities": ["workspace", "registered-workspace"],
} satisfies Record<string, readonly DirectoryRole[]>;

export type ReadDeliverySourceKind = keyof typeof requirements;
export type ReadDeliverySource = {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly kind: ReadDeliverySourceKind;
  readonly directories: readonly ReadDeliveryDirectory[];
  readonly storage: readonly ReadDeliveryDatabase[];
  readonly executables?: ReadDeliveryExecutables;
  readonly settingsFiles?: ReadDeliveryExecutables;
  readonly credentialFiles?: ReadDeliveryExecutables;
  readonly nativeHistory?: ReadDeliveryHistory;
  readonly aliasHistory?: ReadDeliveryHistory;
  readonly nativeLease?: ReadDeliveryLease;
  readonly deadline?: { readonly until: number; readonly blocked: boolean };
};

function unavailable() {
  return new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
}

function sampleDirectory(entry: string): DirectoryState {
  const physical = canonicalize(entry);
  const info = statSync(physical, { bigint: true });
  if (!info.isDirectory()) return { state: "not-directory" };
  if (canonicalize(entry) !== physical) return { state: "unverifiable" };
  return {
    state: "directory",
    canonical: physical,
    identity: JSON.stringify([
      physical,
      String(info.dev),
      String(info.ino),
      String(info.birthtimeNs),
    ]),
  };
}

function readDirectory(
  role: DirectoryRole,
  entry: string,
): {
  directory: ReadDeliveryDirectory;
  unexpected?: unknown;
} {
  if (!path.isAbsolute(entry)) throw unavailable();
  try {
    return { directory: { role, entry, ...sampleDirectory(entry) } };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR")
      return { directory: { role, entry, state: "absent" } };
    if (code === "EACCES" || code === "EPERM")
      return { directory: { role, entry, state: "unverifiable" } };
    return { directory: { role, entry, state: "probe-failed" }, unexpected: error };
  }
}

export function observeReadDeliveryDirectory(
  role: DirectoryRole,
  entry: string,
): ReadDeliveryDirectory {
  return readDirectory(role, entry).directory;
}

function changed(directory: ReadDeliveryDirectory, current: DirectoryState): never {
  if (directory.role === "home" || directory.role === "registered-home")
    throw new HostReadRefusal(
      current.state === "directory"
        ? REMOTE_ERROR_CODES.codexHomeChanged
        : REMOTE_ERROR_CODES.codexHomeUnavailable,
      "conflict",
    );
  if (directory.role === "workspace" || directory.role === "registered-workspace")
    throw new HostReadRefusal(
      REMOTE_ERROR_CODES.nativeSessionWorkspaceMismatch,
      "workspace-mismatch",
    );
  throw new HostReadRefusal(
    current.state === "absent"
      ? REMOTE_ERROR_CODES.codexSessionDirectoryMissing
      : current.state === "not-directory"
        ? REMOTE_ERROR_CODES.codexSessionDirectoryNotDirectory
        : REMOTE_ERROR_CODES.codexSessionDirectoryUnverified,
    "ineligible",
  );
}

export function requireReadDeliveryDirectory(
  role: DirectoryRole,
  entry: string,
): ReadDeliveryDirectoryIdentity {
  const { directory, unexpected } = readDirectory(role, entry);
  if (unexpected !== undefined) throw unexpected;
  if (directory.state !== "directory") changed(directory, directory);
  return directory;
}

export function sameReadDeliveryDirectory(
  left: ReadDeliveryDirectory,
  right: ReadDeliveryDirectory,
) {
  return (
    left.state === right.state &&
    (left.state !== "directory" ||
      (right.state === "directory" &&
        left.identity === right.identity &&
        left.canonical === right.canonical))
  );
}

export function assertReadDeliveryDirectory(directory: ReadDeliveryDirectory): void {
  const latest = observeReadDeliveryDirectory(directory.role, directory.entry);
  if (!sameReadDeliveryDirectory(directory, latest)) changed(directory, latest);
}

export function assertReadDeliverySource(
  source: ReadDeliverySource | undefined,
  target?: { sessionId: string; role: "queue" | "owner-wait" | "capabilities" },
  workspaceId?: string,
): asserts source is ReadDeliverySource {
  if (
    !source ||
    typeof source.sessionId !== "string" ||
    !source.sessionId ||
    typeof source.workspaceId !== "string" ||
    !source.workspaceId ||
    !Object.hasOwn(requirements, source.kind) ||
    !Array.isArray(source.directories) ||
    (workspaceId !== undefined && workspaceId !== source.workspaceId) ||
    (target &&
      (source.sessionId !== target.sessionId ||
        (source.kind === "owner-wait-empty" && target.role !== "owner-wait") ||
        (source.kind === "partial" && target.role !== "queue") ||
        (source.kind === "limited-capabilities" && target.role !== "capabilities")))
  )
    throw unavailable();
  const { storage } = source;
  if (
    !Array.isArray(storage) ||
    storage.length !== 2 ||
    !storage.some(
      (store) => store?.role === "session-index" && typeof store.database === "string",
    ) ||
    !storage.some((store) => store?.role === "managed-ledger")
  )
    throw unavailable();
  for (const database of storage) assertReadDeliveryDatabase(database);
  for (const proof of [source.executables, source.settingsFiles, source.credentialFiles]) {
    if (proof === undefined) continue;
    if (target && target.role !== "capabilities") throw unavailable();
    assertReadDeliveryExecutables(proof);
  }
  for (const proof of [source.nativeHistory, source.aliasHistory]) {
    if (proof === undefined) continue;
    if (target && target.role !== "capabilities") throw unavailable();
    assertReadDeliveryHistory(proof);
  }
  if (source.nativeLease !== undefined) {
    if (target && target.role !== "capabilities") throw unavailable();
    assertReadDeliveryLease(source.nativeLease);
  }
  if (source.deadline !== undefined) {
    if (
      (target && target.role !== "capabilities") ||
      !Number.isFinite(source.deadline?.until) ||
      typeof source.deadline?.blocked !== "boolean" ||
      Date.now() < source.deadline.until !== source.deadline.blocked
    )
      throw unavailable();
  }
  if (source.directories.length > directoryRoles.length) throw unavailable();
  const observed = new Map<DirectoryRole, ReadDeliveryDirectory>();
  for (const directory of source.directories) {
    if (!directory || !directoryRoles.includes(directory.role) || observed.has(directory.role))
      throw unavailable();
    if (
      directory.state !== "directory" &&
      (source.kind !== "limited-capabilities" ||
        directory.role === "workspace" ||
        directory.role === "registered-workspace")
    )
      throw unavailable();
    assertReadDeliveryDirectory(directory);
    observed.set(directory.role, directory);
  }
  for (const [left, right] of [
    ["workspace", "registered-workspace"],
    ["home", "registered-home"],
    ["native-directory", "native-confirmation"],
  ] as const) {
    const first = observed.get(left);
    const second = observed.get(right);
    if (
      first?.state === "directory" &&
      second?.state === "directory" &&
      first.identity !== second.identity &&
      (left !== "home" || source.kind !== "limited-capabilities")
    )
      throw unavailable();
  }
  if (source.kind !== "limited-capabilities") {
    const workspace = observed.get("workspace");
    if (workspace?.state === "directory")
      for (const role of [
        "execution-directory",
        "native-directory",
        "native-confirmation",
      ] as const) {
        const directory = observed.get(role);
        if (directory?.state !== "directory") continue;
        const root = lexicalPathIdentity(workspace.canonical);
        const current = lexicalPathIdentity(directory.canonical);
        if (
          current !== root &&
          !current.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
        )
          throw new HostReadRefusal(REMOTE_ERROR_CODES.codexContextOutsideWorkspace, "ineligible");
      }
  }
  if (source.kind === "owner-wait-empty" && observed.size) throw unavailable();
  if (!(requirements[source.kind] as readonly DirectoryRole[]).every((role) => observed.has(role)))
    throw unavailable();
}
