import {
  REMOTE_CAPABILITIES,
  REMOTE_CONVERSATION_BLOCK_IDENTITY_CONTRACT,
  REMOTE_FEATURE_VERSIONS,
  REMOTE_SESSION_STATE_CONTRACT,
  parseSessionState,
  type SessionReconciliation,
  type SessionState,
} from "./generated/remote-contract";
import type { LiveSessionAgent } from "./session-providers";

export interface SessionStateAccessFields {
  sessionStateVersion?: typeof REMOTE_FEATURE_VERSIONS.sessionStateVersion;
  /** Providers that always project the advertised session state in this access scope. */
  sessionStateProviders?: readonly LiveSessionAgent[];
}

export interface SessionStateLiveFields {
  /** Whole state for a Provider covered by the current access negotiation. */
  state?: SessionState;
  /** Claude managed reconciliation on the legacy live snapshot and state patches. */
  reconciliation?: SessionReconciliation | null;
  /** Managed Claude renders individual proven blocks. Legacy aggregate text stays on the wire. */
  [REMOTE_CAPABILITIES.live
    .blockIdentityProjection]?: typeof REMOTE_CONVERSATION_BLOCK_IDENTITY_CONTRACT.projection.value;
}

type Coverage = Partial<Record<keyof SessionStateAccessFields, unknown>>;

export type SessionStateNegotiation =
  | { kind: "legacy" }
  | { kind: "unavailable" }
  | { kind: "v1"; state: SessionState };

/** Negotiate from the authorized access scope and the selected session's own Provider. */
export function negotiateSessionState(
  access: Coverage,
  provider: LiveSessionAgent,
  value: unknown,
): SessionStateNegotiation {
  const { capability, providerCoverage } = REMOTE_SESSION_STATE_CONTRACT;
  // Hosts outside the negotiated version still use the legacy session fields.
  if (access[capability] !== REMOTE_FEATURE_VERSIONS[capability]) return { kind: "legacy" };

  const covered = access[providerCoverage];
  if (
    !Array.isArray(covered) ||
    covered.some((key) => typeof key !== "string" || !key.length || key.trim() !== key) ||
    new Set(covered).size !== covered.length
  )
    return { kind: "unavailable" };
  if (!covered.includes(provider)) return { kind: "legacy" };

  const state = parseSessionState(value);
  return state ? { kind: "v1", state } : { kind: "unavailable" };
}
/** Host-to-runtime only. The final dispatch carries the grant observed before waiting. */
export type ClaudeSendPhase = "wait" | { grant: string };
