import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { canonicalize } from "../paths";
import { consumeReadDelivery, type ReadDeliveryTicket } from "./read-delivery-coordination";

export const READ_DELIVERY_READ = "localRuntime.readDelivery.read";
export const READ_DELIVERY_PREPARE = "localRuntime.readDelivery.prepare";
export const READ_DELIVERY_CANCEL = "localRuntime.readDelivery.cancel";

export type ReadDeliverySource = { homeEntry: string; homeIdentity: string };
export type ReadDeliveryCandidate = {
  id: string;
  instance: string;
  source?: ReadDeliverySource;
};

export type ReadDeliveryReply<T> = { result: T; candidate?: ReadDeliveryCandidate };

export function directoryDeliveryIdentity(directory: string, reason: string): string {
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
  throw new Error(reason);
}

export function assertReadDeliverySource(source: ReadDeliverySource | undefined): void {
  if (
    source &&
    directoryDeliveryIdentity(source.homeEntry, REMOTE_ERROR_CODES.codexHomeUnavailable) !==
      source.homeIdentity
  )
    throw new Error(REMOTE_ERROR_CODES.codexHomeChanged);
}

/** Bind the trusted original connection and request to the exact prepared outbox bytes. */
export function readDeliveryBinding(scope: readonly string[], body: Uint8Array): string {
  return createHash("sha256")
    .update(JSON.stringify(scope))
    .update("\0")
    .update(body)
    .digest("base64url");
}

export function handoffReadDelivery<T>(
  dataDir: string,
  candidate: ReadDeliveryCandidate,
  ticket: ReadDeliveryTicket,
  binding: string,
  authorize: () => void,
  handoff: () => T,
): T {
  authorize();
  return consumeReadDelivery(dataDir, candidate.instance, ticket, binding, () => {
    authorize();
    assertReadDeliverySource(candidate.source);
    return handoff();
  });
}
