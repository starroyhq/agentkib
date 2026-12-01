import {
  SessionComposerControls,
  SessionComposer as SharedSessionComposer,
  SessionContextUsageGauge,
  type SessionComposerProps,
} from "@agentkib/session-ui";
import { ManagedTurnNotice } from "./desktop-session-display";
import { useSession } from "./desktop-session-context";
import { sessionDisplayState } from "./desktop-session-display";
import { useSessionPanels } from "@agentkib/session-ui";

export function SessionComposer({
  connectionStatusInBanner,
  connectionNoticeInToolbar,
  writeLockLabel,
  retryRef,
}: Pick<
  SessionComposerProps,
  "connectionStatusInBanner" | "connectionNoticeInToolbar" | "writeLockLabel" | "retryRef"
>) {
  const session = useSession();
  const panels = useSessionPanels();
  return (
    <SharedSessionComposer
      session={session}
      panels={panels}
      display={sessionDisplayState(session, "desktop")}
      connectionStatusInBanner={connectionStatusInBanner}
      connectionNoticeInToolbar={connectionNoticeInToolbar}
      writeLockLabel={writeLockLabel}
      retryRef={retryRef}
      Controls={SessionComposerControls}
      ContextUsage={SessionContextUsageGauge}
      TurnNotice={ManagedTurnNotice}
    />
  );
}
