import { describe, expect, it } from "vitest";
import {
  classifyProtectedDelivery,
  type ProtectedDeliveryAdmission,
  type ProtectedDeliveryKind,
} from "./protected-delivery-admission";

type Operation = ProtectedDeliveryAdmission["operation"];

const operations = ["queue-list", "capabilities"] as const;
const allEvidence = 0b111_1111;
const accepted: readonly { operation: Operation; claims: number; kind: ProtectedDeliveryKind }[] = [
  { operation: "queue-list", claims: 0b1000, kind: "list" },
  { operation: "queue-list", claims: 0b0100, kind: "partial-list" },
  { operation: "capabilities", claims: 0b0010, kind: "capabilities" },
  { operation: "capabilities", claims: 0b0001, kind: "limited-capabilities" },
];

function input(
  operation: Operation,
  evidence: number,
  wholeReadRefused: boolean,
  claims: number,
): ProtectedDeliveryAdmission {
  return {
    operation,
    evidence: {
      authorized: Boolean(evidence & 0b100_0000),
      requestMatches: Boolean(evidence & 0b010_0000),
      generationCurrent: Boolean(evidence & 0b001_0000),
      sourcesVerified: Boolean(evidence & 0b000_1000),
      projectionConsistent: Boolean(evidence & 0b000_0100),
      disclosureSafe: Boolean(evidence & 0b000_0010),
      deliveryBound: Boolean(evidence & 0b000_0001),
    },
    wholeReadRefused,
    claims: {
      list: Boolean(claims & 0b1000),
      partialList: Boolean(claims & 0b0100),
      capabilities: Boolean(claims & 0b0010),
      limitedCapabilities: Boolean(claims & 0b0001),
    },
  };
}

describe("protected delivery admission", () => {
  it("matches the four allowed rows of the specification across all 8,192 inputs", () => {
    let visited = 0;
    let admitted = 0;
    for (const operation of operations) {
      for (let evidence = 0; evidence <= allEvidence; evidence += 1) {
        for (const refused of [true, false]) {
          for (let claims = 0; claims < 16; claims += 1) {
            const expected =
              evidence === allEvidence && !refused
                ? accepted.find((row) => row.operation === operation && row.claims === claims)?.kind
                : undefined;
            const actual = classifyProtectedDelivery(input(operation, evidence, refused, claims));
            expect(actual, [operation, evidence, refused, claims].join("/")).toBe(expected);
            visited += 1;
            if (actual !== undefined) admitted += 1;
          }
        }
      }
    }
    expect(visited).toBe(8_192);
    expect(admitted).toBe(4);
  });

  it.each(accepted)("admits $kind and rejects its 13 neighboring inputs", (row) => {
    const { operation, claims, kind } = row;
    expect(classifyProtectedDelivery(input(operation, allEvidence, false, claims))).toBe(kind);

    for (let bit = 1; bit <= allEvidence; bit <<= 1) {
      expect(classifyProtectedDelivery(input(operation, allEvidence ^ bit, false, claims))).toBe(
        undefined,
      );
    }
    expect(classifyProtectedDelivery(input(operation, allEvidence, true, claims))).toBe(undefined);
    for (let bit = 1; bit < 16; bit <<= 1) {
      expect(classifyProtectedDelivery(input(operation, allEvidence, false, claims ^ bit))).toBe(
        undefined,
      );
    }

    const otherOperation = operation === "queue-list" ? "capabilities" : "queue-list";
    expect(classifyProtectedDelivery(input(otherOperation, allEvidence, false, claims))).toBe(
      undefined,
    );
  });
});
