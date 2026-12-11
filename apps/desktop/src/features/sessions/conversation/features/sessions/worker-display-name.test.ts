import { describe, expect, it } from "vitest";
import {
  createWorkerDisplayNameResolver,
  normalizeWorkerIdentityKey,
  resolveWorkerDisplayName,
} from "@agentkib/session-ui";
import fixture from "../../../../../../../../packages/session-ui/test/fixtures/worker-identity-unicode.json";

function withRuntimeCaseAndTrimBlocked<T>(run: () => T): T {
  const originalToLowerCase = String.prototype.toLowerCase;
  const originalToLocaleLowerCase = String.prototype.toLocaleLowerCase;
  const originalTrim = String.prototype.trim;
  String.prototype.toLowerCase = () => {
    throw new Error("String.prototype.toLowerCase must not be called for worker identity keys");
  };
  String.prototype.toLocaleLowerCase = () => {
    throw new Error(
      "String.prototype.toLocaleLowerCase must not be called for worker identity keys",
    );
  };
  String.prototype.trim = () => {
    throw new Error("String.prototype.trim must not be called for worker identity keys");
  };
  try {
    return run();
  } finally {
    String.prototype.toLowerCase = originalToLowerCase;
    String.prototype.toLocaleLowerCase = originalToLocaleLowerCase;
    String.prototype.trim = originalTrim;
  }
}

function withRuntimeCaseBlocked<T>(run: () => T): T {
  const originalToLowerCase = String.prototype.toLowerCase;
  const originalToLocaleLowerCase = String.prototype.toLocaleLowerCase;
  String.prototype.toLowerCase = () => {
    throw new Error("String.prototype.toLowerCase must not be called for worker identity keys");
  };
  String.prototype.toLocaleLowerCase = () => {
    throw new Error(
      "String.prototype.toLocaleLowerCase must not be called for worker identity keys",
    );
  };
  try {
    return run();
  } finally {
    String.prototype.toLowerCase = originalToLowerCase;
    String.prototype.toLocaleLowerCase = originalToLocaleLowerCase;
  }
}

describe("worker display name pinned Unicode 18.0 normalization (desktop)", () => {
  it("normalizes every shared Unicode 18.0 boundary fixture case without runtime ICU", () => {
    withRuntimeCaseAndTrimBlocked(() => {
      for (const entry of fixture.normalizationCases) {
        expect(normalizeWorkerIdentityKey(entry.input), entry.id).toBe(entry.expectedKey);
      }
    });
  });

  it("maps empty and ECMAScript-whitespace-only titles to untitled while preserving NEL and ZWSP", () => {
    withRuntimeCaseBlocked(() => {
      for (const entry of fixture.untitledTitleCases) {
        const resolver = createWorkerDisplayNameResolver({
          sessions: [{ id: `s-${entry.id}`, title: entry.title }],
          untitled: entry.untitled,
        });
        const resolved = resolveWorkerDisplayName(resolver, {
          sessionId: `s-${entry.id}`,
          recordedName: "worker-1",
        });
        expect(resolved.displayName, entry.id).toBe(entry.expectedTitle);
      }
    });
  });

  it("deduplicates roles and computes short ID collisions identically across Unicode 18.0 boundary cases", () => {
    withRuntimeCaseBlocked(() => {
      for (const group of fixture.identityCollisionCases) {
        const sessions = group.peers.map((peer) => ({
          id: peer.sessionId,
          title: peer.title,
        }));
        const resolver = createWorkerDisplayNameResolver({
          sessions,
          untitled: group.untitled,
        });
        const candidates = group.peers.map((peer, index) => ({
          sessionId: peer.sessionId,
          recordedName: `worker-${index + 1}`,
          roleLabel: peer.roleLabel,
        }));

        for (let i = 0; i < group.peers.length; i += 1) {
          const peer = group.peers[i];
          const resolved = resolveWorkerDisplayName(resolver, candidates[i], candidates, {
            scope: "batch",
          });
          expect(resolved.displayName, `${group.id}[${i}].displayName`).toBe(
            peer.expectedDisplayName,
          );
          expect(resolved.roleLabel ?? null, `${group.id}[${i}].roleLabel`).toBe(
            peer.expectedRoleLabel,
          );
          expect(resolved.disambiguator ?? null, `${group.id}[${i}].disambiguator`).toBe(
            peer.expectedDisambiguator,
          );
        }
      }
    });
  });
});
