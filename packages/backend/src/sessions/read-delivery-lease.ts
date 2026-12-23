import { lstatSync } from "node:fs";
import path from "node:path";
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { existingFileLeaseBusy } from "../managed-session-lock";

export type ReadDeliveryLease = { readonly entry: string } & (
  | { readonly state: "free" | "unverifiable" }
  | { readonly state: "held"; readonly identity: string }
);

function unavailable() {
  return new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
}

function physicalFile(entry: string): string | undefined {
  const file = lstatSync(entry, { bigint: true, throwIfNoEntry: false });
  if (!file) return;
  if (!file.isFile()) throw unavailable();
  return [file.dev, file.ino, file.birthtimeNs].join(":");
}

/** Inspect the same existing advisory lock used by the writer path, without creating a file. */
export function observeReadDeliveryLease(entry: string): ReadDeliveryLease {
  if (!path.isAbsolute(entry)) throw unavailable();
  try {
    const before = physicalFile(entry);
    const held = existingFileLeaseBusy(entry);
    if (before !== physicalFile(entry)) return { entry, state: "unverifiable" };
    if (!held) return { entry, state: "free" };
    return before ? { entry, state: "held", identity: before } : { entry, state: "unverifiable" };
  } catch {
    return { entry, state: "unverifiable" };
  }
}

/** The handoff cut performs a bounded, nonblocking proof of the original lease predicate. */
export function assertReadDeliveryLease(proof: ReadDeliveryLease): void {
  if (!proof || typeof proof.entry !== "string") throw unavailable();
  const latest = observeReadDeliveryLease(proof.entry);
  if (
    latest.state !== proof.state ||
    (latest.state === "held" && (proof.state !== "held" || latest.identity !== proof.identity))
  )
    throw unavailable();
}
