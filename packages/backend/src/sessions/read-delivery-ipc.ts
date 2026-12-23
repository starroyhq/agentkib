import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { HostReadRefusal, type ReadRefusalCategory } from "@agentkib/runtime-protocol";
import { canonicalize } from "../paths";
export { managedLedgerPath, observeReadDeliveryDatabase } from "./read-delivery-database";
import { assertReadDeliverySource, type ReadDeliverySource } from "./read-delivery-source";
export {
  assertReadDeliverySource,
  requireReadDeliveryDirectory,
  type ReadDeliverySource,
} from "./read-delivery-source";
import {
  consumeReadDeliveries,
  ReadDeliveryError,
  type BoundReadDeliveryTicket,
  type ReadDeliveryTicket,
} from "./read-delivery-coordination";

export const READ_DELIVERY_READ = "localRuntime.readDelivery.read";
export const READ_DELIVERY_PREPARE = "localRuntime.readDelivery.prepare";
export const READ_DELIVERY_CANCEL = "localRuntime.readDelivery.cancel";

export type ReadDeliveryRole = "queue" | "owner-wait" | "capabilities";
export type DeleteProtectionMode = "same-ticket-v1" | "not-required-v1";
export type DeleteProtectionDecision = "independent" | "protected" | "unverified";
export type ReadDeliveryDeleteProof = Readonly<{
  candidateId: string;
  decision: DeleteProtectionDecision;
}>;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

export function readDeliveryDeleteAvailable(value: unknown): boolean {
  return record(record(record(value)?.features)?.delete)?.available === true;
}

export function readDeliveryDeleteProof(
  value: unknown,
  candidateId: string,
): ReadDeliveryDeleteProof | undefined {
  const proof = record(value);
  if (
    proof?.candidateId === candidateId &&
    (proof.decision === "independent" ||
      proof.decision === "protected" ||
      proof.decision === "unverified")
  )
    return { candidateId, decision: proof.decision };
}

export function sameReadDeliveryDeleteProof(
  value: unknown,
  expected: ReadDeliveryDeleteProof | undefined,
): boolean {
  return expected
    ? readDeliveryDeleteProof(value, expected.candidateId)?.decision === expected.decision
    : value === undefined;
}
export type ReadDeliveryTarget = {
  requestId: string;
  sessionId: string;
  operation: "queue-list" | "capabilities";
  role: ReadDeliveryRole;
  deleteProtection?: DeleteProtectionMode;
};

type ReadDeliveryEvidence = {
  id: string;
  instance: string;
  source?: ReadDeliverySource;
};

export type ReadDeliveryCandidate = ReadDeliveryEvidence & {
  target: ReadDeliveryTarget;
  deleteProof?: ReadDeliveryDeleteProof;
};

export type ReadDeliveryReply<T> = {
  result: T;
  target: ReadDeliveryTarget;
  candidate?: ReadDeliveryCandidate;
};

/** The private read carries a unique ID alongside the original host request. */
export function readDeliveryTarget(value: unknown): ReadDeliveryTarget | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("deliveryRequestId" in value) ||
    typeof value.deliveryRequestId !== "string" ||
    !("host" in value)
  )
    return;
  const { host } = value;
  if (!host || typeof host !== "object" || !("request" in host)) return;
  const { request } = host;
  if (
    !request ||
    typeof request !== "object" ||
    !("sessionId" in request) ||
    typeof request.sessionId !== "string" ||
    !("operation" in request) ||
    (request.operation !== "queue-list" && request.operation !== "capabilities")
  )
    return;
  const deleteProtection = record(value)?.deleteProtection;
  if (
    deleteProtection !== undefined &&
    (request.operation !== "capabilities" ||
      (deleteProtection !== "same-ticket-v1" && deleteProtection !== "not-required-v1"))
  )
    return;
  return {
    requestId: value.deliveryRequestId,
    ...(deleteProtection !== undefined && { deleteProtection }),
    sessionId: request.sessionId,
    operation: request.operation,
    role:
      request.operation === "capabilities"
        ? "capabilities"
        : "ownerWaitOnly" in request && request.ownerWaitOnly === true
          ? "owner-wait"
          : "queue",
  };
}

export function matchesReadDeliveryTarget(value: unknown, expected: ReadDeliveryTarget): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    "requestId" in value &&
    value.requestId === expected.requestId &&
    "sessionId" in value &&
    value.sessionId === expected.sessionId &&
    "operation" in value &&
    value.operation === expected.operation &&
    "role" in value &&
    value.role === expected.role &&
    record(value)?.deleteProtection === expected.deleteProtection
  );
}

export function readDeliveryResultMatchesSession(
  result: unknown,
  sessionId: string,
  scoped: boolean,
): boolean {
  const matches = (value: unknown) =>
    !value || typeof value !== "object" || !("sessionId" in value) || value.sessionId === sessionId;
  return (
    matches(result) &&
    (!scoped ||
      !result ||
      typeof result !== "object" ||
      !("result" in result) ||
      matches(result.result))
  );
}

export function directoryDeliveryIdentity(
  directory: string,
  reason: string,
  category: ReadRefusalCategory,
): string {
  try {
    const physical = canonicalize(directory);
    const info = statSync(physical, { bigint: true });
    if (info.isDirectory() && canonicalize(directory) === physical)
      return JSON.stringify([
        physical,
        String(info.dev),
        String(info.ino),
        String(info.birthtimeNs),
      ]);
  } catch {
    // The caller supplies a public reason. Filesystem exceptions can contain paths.
  }
  throw new HostReadRefusal(reason, category);
}

/** Bind the trusted original connection and request to the exact prepared outbox bytes. */
export function readDeliveryBinding(scope: readonly string[], body: Uint8Array): string {
  return createHash("sha256")
    .update(JSON.stringify(scope))
    .update("\0")
    .update(body)
    .digest("base64url");
}

export type PreparedReadDelivery = BoundReadDeliveryTicket & { candidate: ReadDeliveryEvidence };

export function handoffReadDeliveries<T>(
  dataDir: string,
  reads: readonly PreparedReadDelivery[],
  authorize: () => void,
  handoff: () => T,
): T {
  authorize();
  const instance = reads[0]?.candidate.instance;
  if (!instance || reads.some(({ candidate }) => candidate.instance !== instance))
    throw new ReadDeliveryError("stale");
  return consumeReadDeliveries(dataDir, instance, reads, () => {
    authorize();
    for (const { candidate } of reads) assertReadDeliverySource(candidate.source);
    return handoff();
  });
}

export function handoffReadDelivery<T>(
  dataDir: string,
  candidate: ReadDeliveryEvidence,
  ticket: ReadDeliveryTicket,
  binding: string,
  authorize: () => void,
  handoff: () => T,
): T {
  return handoffReadDeliveries(dataDir, [{ candidate, ticket, binding }], authorize, handoff);
}
