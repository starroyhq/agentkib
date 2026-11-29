// @vitest-environment node

import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  matchesPeerPairingCommitment,
  peerPairingCommitment,
  peerPairingVerification,
} from "../../../packages/backend/src/remote-peer-pairing";

const seed = "agentkib-peer-pairing-statistics-v1";
const sampleSize = 50_000;
const propertySeed = "agentkib-peer-pairing-properties-v1";

function fixtureHex(label: string): string {
  return createHash("sha256").update(`${propertySeed}:${label}`).digest("hex");
}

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

it("accepts an original reveal and rejects changed reveals across synthetic commitments", () => {
  const cases = 65_536;
  let acceptedOriginal = 0;
  let acceptedChanged = 0;
  for (let index = 0; index < cases; index++) {
    const nonce = fixtureHex(`opening:${index}`);
    const commitment = peerPairingCommitment(nonce);
    const changed = Buffer.from(nonce, "hex");
    const bit = index % (changed.length * 8);
    changed[bit >> 3] = changed[bit >> 3]! ^ (1 << (bit % 8));
    const unrelated = fixtureHex(`distinct-opening:${index}`);
    acceptedOriginal += Number(matchesPeerPairingCommitment(nonce, commitment));
    acceptedChanged += Number(matchesPeerPairingCommitment(changed.toString("hex"), commitment));
    acceptedChanged += Number(matchesPeerPairingCommitment(unrelated, commitment));
  }

  console.info("Peer pairing commitment property", {
    originals: cases,
    mismatches: 2 * cases,
    acceptedOriginal,
    acceptedChanged,
  });
  expect(acceptedOriginal).toBe(cases);
  expect(acceptedChanged).toBe(0);
});

it("samples verification frequencies with a fixed commitment", () => {
  const hostSamples = 1_000_000;
  const codeSpace = 1_000_000;
  const target = 733_205;
  const clientId = fixtureHex("client-id");
  const hostId = fixtureHex("host-id");
  const clientNonce = fixtureHex("client-opening");
  const commitment = peerPairingCommitment(clientNonce);
  const frequencies = new Uint32Array(codeSpace);

  // The fixture fixes both identities and the opening first. The sampling rule
  // uses the public commitment and an index, independent of the resulting code.
  for (let sample = 0; sample < hostSamples; sample++) {
    const hostNonce = fixtureHex(`host-sample:${commitment}:${sample}`);
    const digits = peerPairingVerification(clientId, hostId, clientNonce, hostNonce);
    const index = Number(digits.replace(" ", ""));
    frequencies[index] = frequencies[index]! + 1;
  }
  const targetHits = frequencies[target]!;
  const distinct = frequencies.reduce((count, frequency) => count + Number(frequency > 0), 0);
  const expectedHits = hostSamples / codeSpace;
  console.info("Peer pairing fixed-commitment sample", {
    seed: propertySeed,
    hostSamples,
    target,
    targetHits,
    expectedHits,
    distinct,
  });

  // The single-target upper tail and broad coverage flag obvious regressions
  // in these fixed draws. They do not establish a bound on other strategies.
  // The v1 fixture measured one target hit and 632,527 distinct codes.
  expect(frequencies.reduce((total, frequency) => total + frequency, 0)).toBe(hostSamples);
  expect(targetHits).toBeLessThanOrEqual(8);
  expect(distinct).toBeGreaterThan(600_000);
  expect(distinct).toBeLessThan(660_000);
}, 30_000);

it("uses the opening as well as the receiving peer's nonce", () => {
  const client = fixtureHex("client-id");
  const host = fixtureHex("host-id");
  const hostNonce = fixtureHex("fixed-host-nonce");
  const codes = new Set(
    Array.from({ length: 256 }, (_, index) =>
      peerPairingVerification(client, host, fixtureHex(`client-opening:${index}`), hostNonce),
    ),
  );
  expect(codes.size).toBeGreaterThan(250);
});
