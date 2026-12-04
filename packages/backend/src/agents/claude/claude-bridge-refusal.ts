import { z } from "zod";
import {
  CLAUDE_BRIDGE_LEASE_REFUSALS,
  CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE,
  CLAUDE_BRIDGE_REQUIRED_CAPABILITIES,
  claudeBridgeCompatibility,
  claudeBridgePluginCompatibility,
  missingClaudeBridgeCapabilities,
  type ClaudeBridgeIdentity,
} from "@agentkib/runtime-protocol";
import type { ClaudeBridgeTarget } from "./claude-bridge";
import type { VerifyClaudeTerminalLead } from "./claude-terminal-lead";

export function compatibilityStatus(cliVersion?: string) {
  if (cliVersion === undefined) return;
  const status = claudeBridgeCompatibility(cliVersion);
  return status === "verified" || status === "unverified" ? { cliVersion, status } : undefined;
}

export type ClaudeTerminalResumeClaim = {
  source: "pair" | "auto-pair" | "reconnect";
  instanceId: string;
  bindingId?: string;
  assertAuthorized(): void;
  allowLeadOnly?(): boolean;
};

export type AcquireClaudeTerminal = (
  target: ClaudeBridgeTarget,
  claimant: ClaudeTerminalResumeClaim,
  accept: (returned?: boolean, leadOnly?: VerifyClaudeTerminalLead) => void,
) => Promise<void>;

export async function acceptClaudeTerminal<T>(
  acquire: AcquireClaudeTerminal | undefined,
  target: ClaudeBridgeTarget,
  claimant: ClaudeTerminalResumeClaim,
  install: (returned?: boolean, leadOnly?: VerifyClaudeTerminalLead) => T,
  disconnected: () => boolean,
): Promise<T> {
  let accepted: { value: T } | undefined;
  const accept = (returned?: boolean, leadOnly?: VerifyClaudeTerminalLead) => {
    claimant.assertAuthorized();
    if (accepted) throw new Error("stale-bridge-lease");
    // The native foreground may already own the session even if this request cannot take a lease.
    if (disconnected()) throw new Error("bridge-claim-disconnected");
    accepted = { value: install(returned, leadOnly) };
  };
  if (acquire) await acquire(target, claimant, accept);
  else accept();
  if (!accepted) throw new Error("bridge-request-rejected");
  return accepted.value;
}

const requestReasons = new Set([
  "invalid-bridge-challenge",
  "expired-bridge-challenge",
  "bridge-version-mismatch",
  "bridge-cli-too-old",
  "bridge-cli-unsupported",
  "bridge-capabilities-missing",
  "bridge-plugin-update-required",
  "unsupported-native-identity",
  "native-identity-changed",
  "bridge-identity-mismatch",
  "control-outcome-unconfirmed",
  "claude-bridge-binding-limit",
  "bridge-auto-unavailable",
  "bridge-auto-disabled",
  "bridge-auto-declined",
]);

export function publicClaudeBridgeRequestError(error: unknown) {
  return error instanceof Error && requestReasons.has(error.message)
    ? error.message
    : "bridge-request-rejected";
}

const detailedLeaseRefusals: ReadonlySet<string> = new Set(CLAUDE_BRIDGE_LEASE_REFUSALS);

export function supportsTerminalLeaseRefusals(identity: ClaudeBridgeIdentity): boolean {
  return identity.clientFeatures?.includes(CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE) === true;
}

export function claudeBridgeManagedRefusal(error: unknown, detail = false) {
  if (!(error instanceof Error)) return;
  const reason = error.message;
  if (reason === "bridge-claim-disconnected") return reason;
  if (
    !detailedLeaseRefusals.has(reason) &&
    reason !== "session-already-managed" &&
    reason !== "claude-owner-busy"
  )
    return;
  // Legacy managed refusal keeps the optional reason understood by 0.5.16.
  return detail ? reason : "session-already-managed";
}

export class BridgeHandshakeError extends Error {
  constructor(
    reason: string,
    readonly cliVersion?: string,
    readonly missingCapabilities?: string[],
    readonly managedReason?: string,
  ) {
    super(reason);
  }

  get details() {
    return {
      cliVersion: this.cliVersion,
      missingCapabilities: this.missingCapabilities,
      reason: this.managedReason,
    };
  }
}

export function bridgePairRefusal(reason?: string) {
  return new BridgeHandshakeError("bridge-identity-mismatch", undefined, undefined, reason);
}

export function requireBridgeSupport(value: unknown): void {
  const row = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const state = claudeBridgeCompatibility(row.cliVersion);
  const version = state === "invalid" ? undefined : (row.cliVersion as string);
  // A plugin of another release connects too, a newer one included.
  if (row.protocol !== 1 || claudeBridgePluginCompatibility(row.pluginVersion) !== "supported")
    throw new BridgeHandshakeError("bridge-plugin-update-required", version);
  if (state === "too-old") throw new BridgeHandshakeError("bridge-cli-too-old", version);
  if (state === "invalid") throw new BridgeHandshakeError("bridge-cli-unsupported");
  const missing = missingClaudeBridgeCapabilities(row.nativeCapabilities);
  if (missing.length)
    throw new BridgeHandshakeError("bridge-capabilities-missing", version, missing);
}

export const reportedCliVersion = z
  .string()
  .max(64)
  .refine((version) => claudeBridgeCompatibility(version) !== "invalid")
  .optional();
export const reportedMissingCapabilities = z
  .array(z.enum(CLAUDE_BRIDGE_REQUIRED_CAPABILITIES as [string, ...string[]]))
  .max(CLAUDE_BRIDGE_REQUIRED_CAPABILITIES.length)
  .optional();

// Plugins of other releases report here too, an old one included, so the dialog can say why.
export const reconnectFailureSchema = z
  .object({
    protocol: z.literal(1),
    pluginVersion: z
      .string()
      .max(64)
      .refine((version) => claudeBridgePluginCompatibility(version) !== "invalid"),
    bindingId: z.string().uuid(),
    nativeId: z.string().uuid(),
    cwd: z.string().min(1).max(4096),
    instanceId: z.string().uuid(),
    connectionError: z.enum([
      "bridge-cli-too-old",
      "bridge-cli-unsupported",
      "bridge-capabilities-missing",
      "bridge-plugin-update-required",
    ]),
    cliVersion: reportedCliVersion,
    missingCapabilities: reportedMissingCapabilities,
  })
  .strip();
