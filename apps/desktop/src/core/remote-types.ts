import type {
  ConversationReadState,
  ConversationReadStateMark,
  REMOTE_ERROR_CODES,
  REMOTE_FEATURE_VERSIONS,
} from "@agentkib/runtime-protocol";
import type { ConversationEventPage, ConversationSessionSummary, WorkspaceSummary } from "./types";

export type RemoteRequest =
  | { operation: "status" | "discover" | "generate-code" }
  | { operation: "configure"; enabled: boolean; address: string; name: string }
  | { operation: "pair"; address: string; code: string }
  | { operation: "approve" | "reject" | "connect" | "disconnect" | "remove" | "revoke"; id: string }
  | { operation: "catalog"; id: string; ifCatalogVersion?: string | null }
  | { operation: "read-state"; id: string; sessionId: string }
  | {
      operation: "read-state-update";
      id: string;
      sessionId: string;
      expectedVersion: string;
      seenResultId: string | null;
      mark?: ConversationReadStateMark;
    }
  | { operation: "events"; id: string; sessionId: string; cursor?: string | null; limit?: number };

export interface RemoteConnection {
  id: string;
  name: string;
  address: string;
  status:
    | "pending"
    | "online"
    | "offline"
    | "disconnected"
    | "revoked"
    | "sharing-disabled"
    | "index-disabled"
    | "identity-changed"
    | "expired"
    | "rejected";
  last_seen: number | null;
  error: string | null;
}

export interface RemoteStatus {
  local: {
    id: string;
    name: string;
    enabled: boolean;
    address: string | null;
    /** Whether sharing currently accepts connections. Older runtimes omit this field. */
    listening?: boolean;
  };
  interfaces: Array<{ address: string; name: string }>;
  discovered: Array<{ id: string; name: string; address: string }>;
  pending: Array<{
    id: string;
    device_id: string;
    name: string;
    verification: string;
    expires_at: number;
    phase?: "compare-digits";
  }>;
  authorized: Array<{ id: string; name: string; approved_at: number; last_seen: number | null }>;
  connections: RemoteConnection[];
  pairing_code: string | null;
  pairing_expires_at: number | null;
  outgoing_pairing?: { address: string; phase: "waiting-for-peer" }[];
  pairing_reason?:
    | typeof REMOTE_ERROR_CODES.peerPairingAttemptsExhausted
    | typeof REMOTE_ERROR_CODES.peerPairingTimedOut;
}

export interface RemotePairingResult {
  id: string;
  name?: string;
  phase?: "compare-digits";
  verification: string;
  status: "pending";
  expires_at: number;
}

export interface RemoteCatalog {
  workspaces: WorkspaceSummary[];
  sessions: ConversationSessionSummary[];
  catalogVersion?: string;
  readStateMarkVersion?: typeof REMOTE_FEATURE_VERSIONS.readStateMarkVersion;
}

export type RemoteCatalogResponse = RemoteCatalog | { notModified: true; catalogVersion: string };

export type RemoteResponse<T extends RemoteRequest> = T extends { operation: "pair" }
  ? RemotePairingResult
  : T extends { operation: "catalog" }
    ? RemoteCatalogResponse
    : T extends { operation: "read-state" | "read-state-update" }
      ? { readState: ConversationReadState }
      : T extends { operation: "events" }
        ? ConversationEventPage
        : RemoteStatus;
