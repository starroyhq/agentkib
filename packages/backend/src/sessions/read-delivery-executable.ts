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

function readFileEvidence(entry: string): {
  stamp: string;
  stat?: BigIntStats;
  absent?: true;
  physical?: string;
  targetStamp?: string;
} {
  try {
    const link = lstatSync(entry, { bigint: true });
    const physical = canonicalize(entry);
    const target = statSync(physical, { bigint: true });
    if (canonicalize(entry) !== physical) throw executableEvidenceUnavailable();
    const targetIdentity = fileIdentity(target);
    return {
      stamp: JSON.stringify([physical, fileIdentity(link), targetIdentity]),
      stat: target,
      physical,
      targetStamp: JSON.stringify(targetIdentity),
    };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT") return { stamp: "absent", absent: true };
    if (code === "ENOTDIR") return { stamp: "absent" };
    if (code === "EACCES" || code === "EPERM" || code === "ELOOP") return { stamp: "unusable" };
    throw error;
  }
}

/** Return the version input and the handoff proof from the same physical sample. */
export function observeReadDeliveryFile(file: string) {
  const entry = path.resolve(file);
  const { stamp, stat, absent, physical, targetStamp } = readFileEvidence(entry);
  const proof: ReadDeliveryExecutables = Object.freeze([Object.freeze([entry, stamp] as const)]);
  return { proof, stat, absent: absent === true, physical, targetStamp };
}

export function executableEvidenceUnavailable() {
  return new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
}

/** Internal evidence for files that affected the version decision, including empty lookup entries. */
export function observeReadDeliveryExecutables(paths: readonly string[]): ReadDeliveryExecutables {
  const entries = [...new Set(paths.map((entry) => path.resolve(entry)))];
  if (entries.length > maxEntries) throw executableEvidenceUnavailable();
  return Object.freeze(
    entries.map((entry) => Object.freeze([entry, readFileEvidence(entry).stamp] as const)),
  );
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
      if (readFileEvidence(entry[0]).stamp === entry[1]) continue;
    } catch {
      // The verifier must not put filesystem errors or local paths on a public response.
    }
    throw executableEvidenceUnavailable();
  }
}
