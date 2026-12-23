import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  type BigIntStats,
} from "node:fs";
import path from "node:path";
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { isReparseOrSymlink } from "../native-files";
import { canonicalize, lexicalPathIdentity, pathIdentity } from "../paths";
import { rereadBoundedNativeHistory } from "./native-history-fields";
import type { CodexNativePolicy } from "./native-history-policy";
import {
  assertReadDeliveryDirectoryRelations,
  type ReadDeliveryDirectoryRelation,
} from "./read-delivery-directory-relations";
import {
  captureNativeHistoryPaths,
  nativeHistoryPathsCurrent,
  type NativeHistoryPaths,
} from "./native-history-paths";
import {
  assertReadDeliveryExecutables,
  observeReadDeliveryExecutables,
  type ReadDeliveryExecutables,
} from "./read-delivery-executable";

type IndexProof = {
  readonly home: string;
  readonly files: ReadDeliveryExecutables;
};

type RolloutProof = {
  readonly entry: string;
  readonly file: string;
  readonly entity: string;
  readonly version: string;
  readonly decision:
    | {
        readonly nativeId: string;
        readonly cwd: string;
        readonly paths: NativeHistoryPaths;
        readonly policy: CodexNativePolicy | null;
      }
    | "exact";
};

export type ReadDeliveryHistory = {
  readonly index: IndexProof;
  readonly alternateFiles: ReadDeliveryExecutables;
  readonly directoryRelations?: readonly ReadDeliveryDirectoryRelation[];
  readonly rollout?: RolloutProof;
};

function unavailable() {
  return new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
}

function indexFiles(directory: string): string[] {
  try {
    const handle = opendirSync(directory);
    try {
      const entries: string[] = [];
      for (let count = 0; count < 1024; count++) {
        const entry = handle.readSync();
        if (!entry) return entries.sort();
        if (/^state_.*\.sqlite$/.test(entry.name)) entries.push(path.join(directory, entry.name));
      }
      throw unavailable();
    } finally {
      handle.closeSync();
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

export function observeReadDeliveryHistoryIndex(home: string): IndexProof {
  const directory = path.resolve(home);
  const primary = indexFiles(directory);
  const databases = primary.length ? primary : indexFiles(path.join(directory, "sqlite"));
  if (databases.length > 16) throw unavailable();
  return {
    home: directory,
    files: observeReadDeliveryExecutables(
      databases.flatMap((file) => [file, file + "-wal", file + "-journal"]),
    ),
  };
}

function entity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.mode, stat.uid, stat.gid].join(":");
}

function version(stat: BigIntStats): string {
  return [stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

export function observedReadDeliveryRollout(
  entry: string,
  file: string,
  stat: BigIntStats,
  decision: RolloutProof["decision"],
): RolloutProof {
  return {
    entry: path.resolve(entry),
    file,
    entity: entity(stat),
    version: version(stat),
    decision,
  };
}

export function observeExactReadDeliveryRollout(file: string): RolloutProof {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || isReparseOrSymlink(file, stat)) throw unavailable();
  return observedReadDeliveryRollout(file, pathIdentity(file), stat, "exact");
}

function verifyRollout(proof: RolloutProof): void {
  const { entry, file, decision } = proof;
  const pointsToFile = () => lexicalPathIdentity(canonicalize(entry)) === lexicalPathIdentity(file);
  if (decision !== "exact" && !nativeHistoryPathsCurrent(decision.paths)) throw unavailable();
  if (
    !path.isAbsolute(entry) ||
    !path.isAbsolute(file) ||
    isReparseOrSymlink(entry) ||
    !pointsToFile()
  )
    throw unavailable();
  // A rollout can change type between the path check and open. The handoff must not
  // wait on a special-file replacement; the descriptor still has to prove the same entity.
  const fd = openSync(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || entity(before) !== proof.entity) throw unavailable();
    if (version(before) !== proof.version) {
      if (decision === "exact") throw unavailable();
      const { value: observed } = captureNativeHistoryPaths(() =>
        rereadBoundedNativeHistory(fd, file, Number(before.size), decision.cwd),
      );
      if (!observed) throw unavailable();
      const header = JSON.parse(
        observed.header.subarray(0, observed.header.indexOf(10)).toString(),
      ) as {
        type?: unknown;
        payload?: { id?: unknown; cwd?: unknown };
      };
      if (
        header?.type !== "session_meta" ||
        typeof header.payload?.id !== "string" ||
        header.payload.id.toLowerCase() !== decision.nativeId ||
        typeof header.payload.cwd !== "string" ||
        !path.isAbsolute(header.payload.cwd) ||
        pathIdentity(header.payload.cwd) !== decision.cwd ||
        JSON.stringify(observed.nativePolicy ?? null) !== JSON.stringify(decision.policy)
      )
        throw unavailable();
    }
    const current = lstatSync(file, { bigint: true });
    if (entity(current) !== proof.entity || version(current) !== version(before) || !pointsToFile())
      throw unavailable();
  } finally {
    closeSync(fd);
  }
}

export function assertReadDeliveryHistory(proof: ReadDeliveryHistory): void {
  try {
    if (!path.isAbsolute(proof.index.home)) throw unavailable();
    const index = observeReadDeliveryHistoryIndex(proof.index.home);
    if (JSON.stringify(index.files) !== JSON.stringify(proof.index.files)) throw unavailable();
    assertReadDeliveryExecutables(proof.alternateFiles);
    if (proof.directoryRelations) assertReadDeliveryDirectoryRelations(proof.directoryRelations);
    if (proof.rollout) verifyRollout(proof.rollout);
  } catch {
    throw unavailable();
  }
}
