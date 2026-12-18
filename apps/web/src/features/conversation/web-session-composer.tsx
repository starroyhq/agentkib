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
}: Pick<
  SessionComposerProps,
  | "connectionStatusInBanner"
  | "connectionNoticeInToolbar"
  | "writeLockLabel"
  | "retryRef"
  | "renderWriteLock"
  | "degradation"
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
      Controls={SessionComposerControls}
      ContextUsage={SessionContextUsageGauge}
      TurnNotice={ManagedTurnNotice}
    />
  );
}
