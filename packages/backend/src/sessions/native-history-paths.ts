import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, statSync } from "node:fs";
import path from "node:path";
import { canonicalize } from "../paths";

type PathProof = readonly [path: string, stamp: string];
export type NativeHistoryPaths = readonly PathProof[];

type Collection = { paths: Map<string, string>; probes: number; exhausted: boolean };
const collecting = new AsyncLocalStorage<Collection>();
const maxPaths = 128;
const maxProbes = 512;

function stamp(entry: string): string {
  try {
    const link = lstatSync(entry, { bigint: true });
    const physical = canonicalize(entry);
    const info = statSync(physical, { bigint: true });
    if (canonicalize(entry) !== physical) throw new Error("native-policy-path-changed");
    return JSON.stringify([
      physical,
      link.dev.toString(),
      link.ino.toString(),
      link.birthtimeNs.toString(),
      info.dev.toString(),
      info.ino.toString(),
      info.birthtimeNs.toString(),
      info.mode.toString(),
    ]);
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return "absent";
      if (error.code === "EACCES" || error.code === "EPERM" || error.code === "ELOOP")
        return "unavailable";
    }
    throw error;
  }
}

export function observeNativeHistoryPath(entry: string): void {
  const collection = collecting.getStore();
  if (!collection || !path.isAbsolute(entry)) return;
  const { paths } = collection;
  if (++collection.probes > maxProbes || (paths.size >= maxPaths && !paths.has(entry))) {
    collection.exhausted = true;
    throw new Error("native-policy-path-budget");
  }
  const value = stamp(entry);
  const prior = paths.get(entry);
  if (prior !== undefined && prior !== value) throw new Error("native-policy-path-changed");
  paths.set(entry, value);
}

export function captureNativeHistoryPaths<T>(read: () => T): {
  value: T;
  paths: NativeHistoryPaths;
} {
  const collection: Collection = { paths: new Map(), probes: 0, exhausted: false };
  const value = collecting.run(collection, read);
  const evidence = [...collection.paths];
  if (collection.exhausted || !nativeHistoryPathsCurrent(evidence))
    throw new Error("native-policy-path-changed");
  return { value, paths: evidence };
}

export function nativeHistoryPathsCurrent(paths: NativeHistoryPaths): boolean {
  try {
    return (
      Array.isArray(paths) &&
      paths.length <= maxPaths &&
      paths.every(
        (entry) =>
          Array.isArray(entry) &&
          entry.length === 2 &&
          typeof entry[0] === "string" &&
          path.isAbsolute(entry[0]) &&
          stamp(entry[0]) === entry[1],
      )
    );
  } catch {
    return false;
  }
}
