import { lstatSync, statSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { canonicalize } from "../paths";

const maxEntries = 512;
type ExecutableEntry = readonly [path: string, stamp: string];
export type ReadDeliveryExecutables = readonly ExecutableEntry[];

function fileIdentity(info: BigIntStats) {
  return [
    info.dev,
    info.ino,
    info.mode,
    info.size,
    info.birthtimeNs,
    info.ctimeNs,
    info.mtimeNs,
  ].map(String);
}

function fileStamp(entry: string): string {
  try {
    const link = lstatSync(entry, { bigint: true });
    const physical = canonicalize(entry);
    const target = statSync(physical, { bigint: true });
    if (canonicalize(entry) !== physical) throw executableEvidenceUnavailable();
    return JSON.stringify([physical, fileIdentity(link), fileIdentity(target)]);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return "absent";
    if (code === "EACCES" || code === "EPERM" || code === "ELOOP") return "unusable";
    throw error;
  }
}

export function executableEvidenceUnavailable() {
  return new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
}

/** Internal evidence for files that affected the version decision, including empty lookup entries. */
export function observeReadDeliveryExecutables(paths: readonly string[]): ReadDeliveryExecutables {
  const entries = [...new Set(paths.map((entry) => path.resolve(entry)))];
  if (entries.length > maxEntries) throw executableEvidenceUnavailable();
  return Object.freeze(entries.map((entry) => Object.freeze([entry, fileStamp(entry)] as const)));
}

/** No process starts under the final delivery lock. Compare the same physical inputs. */
export function assertReadDeliveryExecutables(proof: ReadDeliveryExecutables): void {
  if (!Array.isArray(proof) || proof.length > maxEntries) throw executableEvidenceUnavailable();
  for (const entry of proof) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      !path.isAbsolute(entry[0]) ||
      typeof entry[1] !== "string"
    )
      throw executableEvidenceUnavailable();
    try {
      if (fileStamp(entry[0]) === entry[1]) continue;
    } catch {
      // The verifier must not put filesystem errors or local paths on a public response.
    }
    throw executableEvidenceUnavailable();
  }
}
