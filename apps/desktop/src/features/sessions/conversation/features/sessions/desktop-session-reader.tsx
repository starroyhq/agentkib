import { AgentMark, agentName } from "@agentkib/agent-identity";
import {
  SessionReader as SharedSessionReader,
  SessionTranscript,
  useSessionImageLoader,
  useBasicSendQueue,
  type ReaderContextUsageProps,
  type WorkerDisplaySession,
} from "@agentkib/session-ui";
import { sessionCopy, sessionReason } from "../../session-copy";
import { sessionBannerAtComposer, sessionConnectionBanner } from "@agentkib/session-ui";
import { DesktopSessionOperations } from "./desktop-session-operations";
import { desktopProjectAgentClient } from "./project-agent-adapter";
import { SessionComposer } from "../../desktop-session-composer";
import { useSessionPanels, type ContinueInNewSession } from "@agentkib/session-ui";
import { useSession } from "../../desktop-session-context";
import { ContextUsageGauge } from "../../context-usage";
import { desktopSessionImages } from "../../desktop-session-images";
import {
  desktopReadScope as currentDesktopReadScope,
  useDesktopReadScope,
} from "../../../read-state-scope";
import { useConversationDisplayLive } from "../../../DesktopConversationWindow";
import { applyDesktopReadState } from "../../../conversation-catalog";
import { useCallback } from "react";

function ReaderContextUsage({ source, capacity }: ReaderContextUsageProps) {
  return <ContextUsageGauge source={source} limit={capacity} />;
}

export function SessionReader({
  onOpenSession,
  onContinueInNewSession,
  displaySessions,
}: {
  onOpenSession?: (id: string) => void;
  onContinueInNewSession?: ContinueInNewSession;
  displaySessions?: readonly WorkerDisplaySession[];
} = {}) {
  const session = useSession();
  const panels = useSessionPanels();
  const queue = useBasicSendQueue(session);
  const { client, access, selected, locale, current, indexEnabled, imageRequestVersion } = session;
  const desktopRead = useDesktopReadScope();
  const displayLive = useConversationDisplayLive(selected);
  const imageLoader = useSessionImageLoader({
    images: desktopSessionImages,
    client,
    access,
    sessionId: selected,
    indexEnabled,
    requestVersion: imageRequestVersion,
    scopeKey: desktopRead.key,
    getScope: currentDesktopReadScope,
  });
  const mediaScope = imageLoader?.cacheScope;
  const mediaLoader = useCallback(
    async (mediaId: string, size: number, signal: AbortSignal) => {
      if (!mediaScope) throw new DOMException("Media read scope unavailable", "AbortError");
      return client.sessionMedia(selected, mediaId, size, signal);
    },
    [client, selected, mediaScope],
  );
  const banner = sessionConnectionBanner(session);
  return (
    <SharedSessionReader
      session={session}
      projectAgentClient={desktopProjectAgentClient}
      panels={panels}
      agent={agentName(current?.agent)}
      addContextLabel={sessionCopy[locale].addContext}
      explainReason={(reason) => sessionReason(locale, reason).text}
      banner={banner}
      composerBanner={sessionBannerAtComposer(banner)}
      connectionNoticeInToolbar={!!(banner?.connection && panels?.statusOutsideComposer)}
      displayLive={displayLive}
      localAuthority={{
        key: desktopRead.key,
        ready: desktopRead.ready,
        isCurrent: () => currentDesktopReadScope().key === desktopRead.key,
        onReadState: (sessionId, state, catalogVersionAtDispatch) =>
          applyDesktopReadState(desktopRead.key, sessionId, state, catalogVersionAtDispatch),
      }}
      imageLoader={imageLoader}
      mediaLoader={mediaScope ? mediaLoader : undefined}
      queue={queue}
      agentMark={(workerAgent) => <AgentMark agent={workerAgent} size={16} />}
      onOpenSession={onOpenSession}
      onContinueInNewSession={onContinueInNewSession}
      displaySessions={displaySessions}
      Transcript={SessionTranscript}
      Operations={DesktopSessionOperations}
      Composer={SessionComposer}
      ContextUsage={ReaderContextUsage}
    />
  );
}
