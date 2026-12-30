import { useCallback, useRef, type SetStateAction } from "react";
import type { Live, WebClient } from "@agentkib/web-client";
import type { createSessionImageScope } from "./session-image-scope";
import type { watchForPendingApproval } from "../../session-read-retry";
import type { LiveAdmissionObservation } from "./session-send-admission";

export function useSessionLiveProjection(
  observeLive: (
    live: Live,
    started: LiveAdmissionObservation["started"],
    publish: boolean,
    source: NonNullable<LiveAdmissionObservation["source"]>,
    completeSnapshot: boolean,
    stopVerified: boolean,
    replayed: boolean,
  ) => boolean,
  invalidateStopEvidence: () => void,
  client: WebClient,
  sessionImages: ReturnType<typeof createSessionImageScope>,
  publishLive: (live?: Live) => void,
  canRetainPage: () => boolean,
  retention?: { publishLive(live: Live | undefined): void },
) {
  const entryNotice = useRef<{ sessionId: string; ignoredId?: string } | undefined>(undefined);
  const liveValue = useRef<Live | undefined>(undefined);
  const approvalRetry = useRef<ReturnType<typeof watchForPendingApproval>>(undefined);
  const controlProjection = useRef<Live | undefined>(undefined);
  const setLive = useCallback(
    (
      value: SetStateAction<Live | undefined>,
      display?: Live,
      observationOnly = false,
      {
        started,
        publish = true,
        source = "stream",
        completeSnapshot = false,
        stopVerified = false,
        replayed = false,
      }: LiveAdmissionObservation = {},
    ) => {
      let next = typeof value === "function" ? value(liveValue.current) : value;
      if (
        !observationOnly &&
        next &&
        (!observeLive(next, started, publish, source, completeSnapshot, stopVerified, replayed) ||
          !publish)
      )
        return false;
      sessionImages.noteSessionImageBoot(client, next?.runtimeBootId, "session");
      if (!next) entryNotice.current = undefined;
      else {
        if (entryNotice.current?.sessionId !== next.sessionId)
          entryNotice.current = {
            sessionId: next.sessionId,
            ...(next.continuationNotice === "background-ended"
              ? { ignoredId: next.continuationNoticeId ?? "legacy" }
              : {}),
          };
        // Another client’s earlier retirement is not an event in this visit; a later identity is.
        if (
          next.continuationNotice === "background-ended" &&
          entryNotice.current.ignoredId === (next.continuationNoticeId ?? "legacy")
        )
          next = { ...next, continuationNotice: null };
      }
      if (!observationOnly) {
        controlProjection.current = next;
        if (!next) invalidateStopEvidence();
      }
      liveValue.current = next;
      publishLive(next);
      if (!next) approvalRetry.current = undefined;
      else if (!observationOnly) approvalRetry.current?.(next);
      retention?.publishLive(canRetainPage() ? (display ?? next) : undefined);
      return true;
    },
    [
      canRetainPage,
      observeLive,
      invalidateStopEvidence,
      client,
      sessionImages,
      publishLive,
      retention,
    ],
  );
  return { setLive, liveValue, controlProjection, approvalRetry };
}
