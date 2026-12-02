import {
  sessionProviderDeclaration,
  type Access,
  type ConversationSessionSummary,
} from "@agentkib/web-client";
import { sessionCatalogReadOnly, type SessionListSession } from "./session-continuation";
import { sessionProviderControlsDisabled } from "./session-provider";

/** A recommendation uses catalog evidence. Opening a session still asks the host for live grants. */
export function homeSessionAction(
  session: Pick<SessionListSession, "agent" | "availability" | "continuation" | "remote"> &
    Pick<ConversationSessionSummary, "externalTurn">,
  options: {
    access?: Omit<Access, "bearerToken">;
    platform?: string;
    installed?: boolean;
  },
): "continue" | "open" | "read-only" {
  const { access, platform, installed } = options;
  const state = session.continuation;
  const provider = sessionProviderDeclaration(session.agent);
  const connection = provider?.connection?.kind;
  if (
    !provider ||
    sessionProviderControlsDisabled(access, session.agent, state?.reason) ||
    (platform === "windows" && connection === "terminal-bridge") ||
    (platform && platform !== "macos" && connection === "plugin-bridge") ||
    (access?.pairingMode === "confirmation" && connection !== "native-app") ||
    (access &&
      (access.status !== "approved" ||
        access.protocolVersion !== 2 ||
        !access.experimentalEnabled ||
        !access.device?.send)) ||
    sessionCatalogReadOnly(session) ||
    (installed === false && !state?.executionLocation)
  )
    return "read-only";
  if (
    !access ||
    state?.reason ||
    state?.ownershipReason ||
    state?.executionLocation === "external" ||
    session.externalTurn ||
    (state && state.status !== "idle" && state.status !== "released") ||
    // A paired browser has no host platform attribute. A connected plugin is positive evidence.
    (!platform && connection === "plugin-bridge" && state?.executionLocation !== "terminal")
  )
    return "open";
  return "continue";
}
