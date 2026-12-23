import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { Access, ResolvedHistoryReference, WebClient } from "@agentkib/web-client";
import { pendingScope, readPending, type PendingControl } from "./pending-controls";
import type { createSessionImageScope } from "./session-image-scope";
import {
  sameAccessScope,
  type PreloadedProbeAccess,
  type SessionAccessCoordination,
} from "./session-online-degradation";
import { acceptSessionDegradationScope } from "./session-control-notice";

export interface SessionAccessSyncOptions {
  client: WebClient;
  origin: string;
  isLan: boolean;
  generation: MutableRefObject<number>;
  accessRef: MutableRefObject<Access | undefined>;
  durableScopeRef: MutableRefObject<string | undefined>;
  durablePendingRef: MutableRefObject<PendingControl[]>;
  verifiedWindowRevisionRef: MutableRefObject<number | undefined>;
  retention: { readonly revision: number; acceptAccess: (access: Access) => void } | undefined;
  sessionImages: ReturnType<typeof createSessionImageScope>;
  coordination: SessionAccessCoordination;
  noteAuthorityChanged: () => void;
  clear: () => void;
  setAccess: Dispatch<SetStateAction<Access | undefined>>;
  setPendingOutcomes: Dispatch<SetStateAction<PendingControl[]>>;
  setHistoryReferences: (references: ResolvedHistoryReference[]) => void;
  setHistorySearchOpen: Dispatch<SetStateAction<boolean>>;
  observeForkNavigation: () => void;
}

export function useSessionAccessSync({
  client,
  origin,
  isLan,
  generation,
  accessRef,
  durableScopeRef,
  durablePendingRef,
  verifiedWindowRevisionRef,
  retention,
  sessionImages,
  coordination,
  noteAuthorityChanged,
  clear,
  setAccess,
  setPendingOutcomes,
  setHistoryReferences,
  setHistorySearchOpen,
  observeForkNavigation,
}: SessionAccessSyncOptions) {
  return useCallback(
    (stillCurrent?: () => boolean, preloaded?: PreloadedProbeAccess) => {
      const start = coordination.beginAccessSync(preloaded);
      if (start.superseded) return start.flight;
      const g = generation.current;
      let { imageRevision } = start;
      const { epoch, preloadedAccess } = start;
      const flight = (async () => {
        for (let imageAttempt = 0; ; imageAttempt++) {
          const revision = retention?.revision;
          let next: Access;
          try {
            if (preloadedAccess && !imageAttempt) next = preloadedAccess;
            else next = await sessionImages.readSessionImageAccess(client);
          } catch (error) {
            if (g !== generation.current) return;
            if (!coordination.isCurrentAccessEpoch(epoch))
              return coordination.currentAccessFlight();
            if (stillCurrent && !stillCurrent()) return;
            throw error;
          }
          if (g !== generation.current) return;
          // A notification may require a newer access read while a full refresh is
          // pending. Its callers must finish using that accepted read, not abandon
          // the refresh and leave its control fence set indefinitely.
          if (!coordination.isCurrentAccessEpoch(epoch)) return coordination.currentAccessFlight();
          if (stillCurrent && !stillCurrent()) return;
          const imageScopeChanged = imageRevision !== sessionImages.sessionImageRevision(client);
          if (imageScopeChanged || revision !== retention?.revision) {
            if (imageAttempt >= 2) throw new DOMException("Access scope changed", "AbortError");
            imageRevision = sessionImages.sessionImageRevision(client);
            continue;
          }
          const old = accessRef.current;
          if (old?.status === "approved" && !sameAccessScope(old, next)) noteAuthorityChanged();
          if (
            old &&
            (old.historySearchScope !== next.historySearchScope ||
              !next.device?.send ||
              !next.historySearch)
          ) {
            setHistoryReferences([]);
            setHistorySearchOpen(false);
          }
          if (
            old?.status === "approved" &&
            (next.status !== "approved" ||
              old.bootId !== next.bootId ||
              old.device?.id !== next.device?.id)
          )
            clear();
          if (next.status === "approved" && next.device?.id) {
            const scope = pendingScope(origin, next.device.id);
            if (durableScopeRef.current !== scope) {
              const pending = readPending(scope);
              durableScopeRef.current = scope;
              durablePendingRef.current = pending;
              setPendingOutcomes(pending.filter((entry) => entry.kind !== "create"));
            }
          }
          retention?.acceptAccess(next);
          verifiedWindowRevisionRef.current =
            next.status === "approved" ? retention?.revision : undefined;
          sessionImages.acceptSessionImageAccess(client, next);
          accessRef.current = next;
          if (next.status === "approved") acceptSessionDegradationScope(client, next);
          coordination.noteAccessCommit();
          observeForkNavigation();
          if (isLan && next.status === "ended") client.reset();
          setAccess(next);
          return next;
        }
      })();
      coordination.setAccessFlight(flight);
      return flight;
    },
    [
      accessRef,
      clear,
      client,
      coordination,
      durablePendingRef,
      durableScopeRef,
      generation,
      isLan,
      observeForkNavigation,
      origin,
      retention,
      sessionImages,
      setAccess,
      setHistoryReferences,
      setHistorySearchOpen,
      setPendingOutcomes,
      verifiedWindowRevisionRef,
    ],
  );
}
