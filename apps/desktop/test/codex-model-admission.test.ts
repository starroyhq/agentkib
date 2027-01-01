import { expect, it } from "vitest";
import {
  decideCodexModelAdmission,
  type CodexCatalogEvidence,
  type CodexModelAction,
  type CodexModelAdmission,
} from "../../../packages/backend/src/agents/codex/codex-model-admission";

// Bit n represents the nth S/N/X shape, with S=1, N=2 and X=4.
// Keep the allowed shapes independent of the production decision predicates.
const sourceMasks = {
  selection: [0xff, 0x00],
  "next-turn": [0xfe, 0xf0],
  "current-turn": [0xcc, 0xc0],
  reattach: [0xfe, 0xf0],
  "fixed-queue-item": [0xff, 0xf0],
  "correct-combination": [0xee, 0x00],
} satisfies Record<CodexModelAction, readonly [number, number]>;

it("checks every reduced model admission verdict against the architecture table", () => {
  const identities = ["invalid", "connected", "transferable"] as const;
  const catalogs: readonly CodexCatalogEvidence[] = [
    "unverified",
    "offered",
    "unsupported",
    "omitted",
    "conflict",
  ];
  const denials = ["none", "model", "combination"] as const;
  const verdicts = new Map<string, number>();
  for (const [action, [offeredMask, omittedMask]] of Object.entries(sourceMasks)) {
    for (const identity of identities) {
      for (const matchesDelivery of [false, true]) {
        for (const catalog of catalogs) {
          for (let sources = 0; sources < 8; sources++) {
            const offered = (offeredMask & (1 << sources)) !== 0;
            const continued = (omittedMask & (1 << sources)) !== 0;
            const table = {
              unverified: "unverified-catalog",
              offered: offered ? "offered" : "unverified-source",
              unsupported: "unsupported-combination",
              omitted: continued ? "verified-continuation" : "unoffered",
              conflict: "unverified-catalog",
            };
            const input = {
              action: action as CodexModelAction,
              identity,
              matchesDelivery,
              catalog,
              selection: (sources & 1) !== 0,
              binding: (sources & 2) !== 0,
              execution: (sources & 4) !== 0,
            };
            for (const denial of denials) {
              const args: CodexModelAdmission = { ...input, denial };
              const expected = !matchesDelivery
                ? "stale-delivery"
                : identity === "invalid"
                  ? "unverified-identity"
                  : denial !== "none"
                    ? "denied"
                    : offered
                      ? table[catalog]
                      : "unverified-source";
              const actual = decideCodexModelAdmission(Object.freeze(args));
              expect(actual, JSON.stringify(args)).toBe(expected);
              verdicts.set(actual, (verdicts.get(actual) ?? 0) + 1);
            }
          }
        }
      }
    }
  }
  expect(Object.fromEntries(verdicts)).toEqual({
    "stale-delivery": 2160,
    "unverified-identity": 720,
    denied: 960,
    "unverified-catalog": 160,
    "unverified-source": 80,
    "unsupported-combination": 80,
    unoffered: 52,
    offered: 80,
    "verified-continuation": 28,
  });
});
