// @vitest-environment node

import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { peerPairingVerification } from "../../../packages/backend/src/remote-peer-pairing";

const seed = "agentkib-peer-pairing-statistics-v1";
const sampleSize = 50_000;

function verification(sample: number, transcript: "left" | "right"): string {
  const field = (role: string) =>
    createHash("sha256").update(`${seed}:${sample}:${transcript}:${role}`).digest("hex");
  return peerPairingVerification(
    field("client-id"),
    field("host-id"),
    field("client-nonce"),
    field("host-nonce"),
  );
}

it("measures coincident verification codes for independent modern pairing inputs", () => {
  // Each sample, transcript and field has a distinct input label. Compute the
  // entire set before comparison so earlier outcomes cannot affect later inputs.
  const pairs = Array.from({ length: sampleSize }, (_, sample) => ({
    left: verification(sample, "left"),
    right: verification(sample, "right"),
  }));
  const observedCollisions = pairs.filter(({ left, right }) => left === right).length;
  const expectedCollisions = sampleSize / 1_000_000;
  console.info("Peer pairing verification baseline", {
    seed,
    sampleSize,
    observedCollisions,
    expectedCollisions,
  });

  // A fixed, small sample can catch gross regressions. It is not evidence of
  // resistance to an active peer or a proof of uniformity.
  expect(observedCollisions).toBeLessThanOrEqual(2);
});
