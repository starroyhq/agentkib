import { createNewSessionDraftStore } from "@agentkib/session-ui";

export const desktopNewSessionDraft = createNewSessionDraftStore(
  typeof BroadcastChannel === "undefined"
    ? undefined
    : new BroadcastChannel("agentkib.desktop:new-session-draft"),
  { releaseTargetOnSuccess: true },
);
