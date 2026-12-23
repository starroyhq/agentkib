import { statSync } from "node:fs";
import path from "node:path";
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { withinIdentity } from "../files";
import { canonicalize, lexicalPathIdentity } from "../paths";

export type ReadDeliveryDirectoryState =
  | { readonly state: "directory"; readonly canonical: string; readonly identity: string }
  | { readonly state: "absent" | "not-directory" | "unverifiable" | "probe-failed" };

export function sampleReadDeliveryDirectory(entry: string): ReadDeliveryDirectoryState {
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

const predicates = {
  "indexed-history-in-workspace": "contains",
  "native-creation-in-index": "contains",
  "native-confirmation-in-workspace": "contains",
  "follower-cwd-is-managed-cwd": "equals",
  "native-alias-cwd-agreement": "equals",
  "alias-workspace-registration": "equals",
  "alias-home-agreement": "equals",
  "alias-cwd-in-workspace": "contains",
  "alias-managed-cwd-agreement": "equals",
  "execution-directory-not-user-home": "different",
} as const;
type Relation = keyof typeof predicates;
type Operand = ReadDeliveryDirectoryState & { readonly entry: string };
export type ReadDeliveryDirectoryRelation = Readonly<{
  relation: Relation;
  left: Operand;
  right: Operand;
  matches: boolean;
}>;

function unavailable() {
  return new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
}

function observe(entry: string): Operand {
  // A relative or empty field in a source row can authorize nothing. Its owner
  // must already make changes to that field invalidate the read.
  if (!path.isAbsolute(entry)) return Object.freeze({ entry, state: "unverifiable" });
  try {
    return Object.freeze({ entry, ...sampleReadDeliveryDirectory(entry) });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return Object.freeze({
      entry,
      state: code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unverifiable",
    });
  }
}

function matches(relation: Relation, left: Operand, right: Operand): boolean {
  return (
    left.state === "directory" &&
    right.state === "directory" &&
    (predicates[relation] === "equals"
      ? lexicalPathIdentity(left.canonical) === lexicalPathIdentity(right.canonical)
      : predicates[relation] === "different"
        ? lexicalPathIdentity(left.canonical) !== lexicalPathIdentity(right.canonical)
        : withinIdentity(lexicalPathIdentity(right.canonical), lexicalPathIdentity(left.canonical)))
  );
}

const maxOperands = 128;

/** Collect the exact source paths used by the comparison, including rejected candidates. */
export function beginReadDeliveryDirectoryRelations() {
  const operands = new Map<string, Operand>();
  const comparisons = new Map<string, ReadDeliveryDirectoryRelation>();
  let invalid = false;
  return {
    compare(relation: Relation, leftEntry: string, rightEntry: string) {
      const sample = (entry: string) => {
        const existing = operands.get(entry);
        if (existing) return existing;
        if (operands.size >= maxOperands) {
          invalid = true;
          throw unavailable();
        }
        const operand = observe(entry);
        operands.set(entry, operand);
        return operand;
      };
      const key = JSON.stringify([relation, leftEntry, rightEntry]);
      const existing = comparisons.get(key);
      if (existing) return existing;
      if (comparisons.size >= maxOperands) {
        invalid = true;
        throw unavailable();
      }
      const left = sample(leftEntry);
      const right = sample(rightEntry);
      const value = Object.freeze({
        relation,
        left,
        right,
        matches: matches(relation, left, right),
      });
      comparisons.set(key, value);
      return value;
    },
    proof(): readonly ReadDeliveryDirectoryRelation[] {
      if (invalid) throw unavailable();
      return Object.freeze([...comparisons.values()]);
    },
  };
}

export function assertReadDeliveryDirectoryRelations(
  proof: readonly ReadDeliveryDirectoryRelation[],
): void {
  if (!Array.isArray(proof) || proof.length > maxOperands) throw unavailable();
  const current = new Map<string, Operand>();
  const confirm = (original: Operand) => {
    if (!original || typeof original.entry !== "string") throw unavailable();
    const { entry } = original;
    let sample = current.get(entry);
    if (!sample) {
      if (current.size >= maxOperands) throw unavailable();
      sample = observe(entry);
      current.set(entry, sample);
    }
    if (
      original.state !== sample.state ||
      (original.state === "directory" &&
        (sample.state !== "directory" ||
          sample.identity !== original.identity ||
          sample.canonical !== original.canonical))
    )
      throw unavailable();
    return sample;
  };
  for (const claim of proof) {
    if (!claim || !Object.hasOwn(predicates, claim.relation)) throw unavailable();
    if (matches(claim.relation, confirm(claim.left), confirm(claim.right)) !== claim.matches)
      throw unavailable();
  }
}
