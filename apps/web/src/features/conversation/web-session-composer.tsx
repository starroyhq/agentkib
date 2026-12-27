import {
  SessionComposerControls,
  SessionComposer as SharedSessionComposer,
  SessionContextUsageGauge,
  type SessionComposerProps,
} from "@agentkib/session-ui";
import { ManagedTurnNotice } from "./web-session-display";
import { useSession } from "./web-session-context";
import { sessionDisplayState } from "./web-session-display";
import { useSessionPanels } from "@agentkib/session-ui";

export function SessionComposer({
  connectionStatusInBanner,
  connectionNoticeInToolbar,
  writeLockLabel,
  renderWriteLock,
  degradation,
  retryRef,
  unknownPreservation,
  onUnknownNewIntent,
  onUnknownRecheck,
}: Pick<
  SessionComposerProps,
  | "connectionStatusInBanner"
  | "connectionNoticeInToolbar"
  | "writeLockLabel"
  | "retryRef"
  | "renderWriteLock"
  | "degradation"
  | "unknownPreservation"
  | "onUnknownNewIntent"
  | "onUnknownRecheck"
>) {
  const session = useSession();
  const panels = useSessionPanels();
  return (
    <SharedSessionComposer
      session={session}
      panels={panels}
      display={sessionDisplayState(session, "web")}
      connectionStatusInBanner={connectionStatusInBanner}
      connectionNoticeInToolbar={connectionNoticeInToolbar}
      writeLockLabel={writeLockLabel}
      renderWriteLock={renderWriteLock}
      degradation={degradation}
      retryRef={retryRef}
      unknownPreservation={unknownPreservation}
      onUnknownNewIntent={onUnknownNewIntent}
      onUnknownRecheck={onUnknownRecheck}
      Controls={SessionComposerControls}
      ContextUsage={SessionContextUsageGauge}
      TurnNotice={ManagedTurnNotice}
    />
  );
}
