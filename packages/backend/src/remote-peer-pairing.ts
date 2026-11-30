import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export function newPeerPairingNonce(): string {
  return randomBytes(32).toString("hex");
}

export function isPeerPairingNonce(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function hashNonce(nonce: string) {
  return createHash("sha256").update(Buffer.from(nonce, "hex")).digest();
}

export function peerPairingCommitment(nonce: string): string {
  return hashNonce(nonce).toString("hex");
}

export function matchesPeerPairingCommitment(nonce: string, commitment: string): boolean {
  return timingSafeEqual(hashNonce(nonce), Buffer.from(commitment, "hex"));
}

/** Both identities and both nonces are ordered by the original pairing roles. */
export function peerPairingVerification(
  clientId: string,
  hostId: string,
  clientNonce: string,
  hostNonce: string,
): string {
  const digest = createHash("sha256")
    .update("agentkib-peer-pairing-v2\0")
    .update(Buffer.from(clientId + hostId + clientNonce + hostNonce, "hex"))
    .digest();
  const digits = (digest.readBigUInt64BE() % 1_000_000n).toString().padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}
