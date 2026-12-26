import {
  antigravityClearsRefusal,
  antigravityDegradation,
  antigravityHeldRefusal,
  antigravityDegradationBadge,
  antigravityDegradationCopy,
  antigravitySendOutcome,
  antigravitySettingsRefusal,
  antigravityWriteRefusal,
  antigravityWritePresentation,
  writeEvidenceIsCurrent,
} from "./antigravity/session-degradation";

export type {
  SessionDegradationDraft,
  SessionDegradationState,
  SessionDegradationCopy,
  DegradedWriteRefusal,
  SessionWritePresentation,
} from "./antigravity/session-degradation";

export { writeEvidenceIsCurrent };

const entries = {
  antigravity: {
    agent: "antigravity",
    resolve: antigravityDegradation,
    badge: antigravityDegradationBadge,
    copy: antigravityDegradationCopy,
    refusal: antigravityWriteRefusal,
    holdRefusal: antigravityHeldRefusal,
    clearsRefusal: antigravityClearsRefusal,
    writePresentation: antigravityWritePresentation,
    sendOutcome: antigravitySendOutcome,
    settingsRefusal: antigravitySettingsRefusal,
  },
} as const;

/** Provider evidence and copy for clients with a read-only or fenced session. */
export function sessionDegradationEntry(agent: string | undefined) {
  return agent && Object.hasOwn(entries, agent)
    ? entries[agent as keyof typeof entries]
    : undefined;
}

export function hasMetadataOnlySessionHistory(session?: {
  agent: string;
  availability?: string;
}): boolean {
  return session?.availability === "metadata-only" && !!sessionDegradationEntry(session.agent);
}

export {
  sessionDegradationAuthority,
  sessionDegradationScope,
} from "./session-degradation-authority";
