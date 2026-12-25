import {
  ApiError,
  type ConversationSessionSummary,
  type Live,
  type WebClient,
} from "@agentkib/web-client";
import { useEffect, type FormEvent, type MutableRefObject, type SetStateAction } from "react";
import type { ControlNotice, SessionMutation } from "../../session-control";
import type { LastControlReceipt } from "./session-controller-types";

/** Account-level session requests (`post` and `pair`) bound to the controller lifecycle refs. */
export function createAccountSessionActions({
  client,
  generation,
  mutating,
  hasHistoryRecoveryFailed,
  invalidateSessionImages,
  codeValue,
  nameValue,
  setBusy,
  setError,
  setPairingError,
  setCode,
  refresh,
  fail,
}: {
  client: WebClient;
  generation: MutableRefObject<number>;
  mutating: MutableRefObject<SessionMutation>;
  hasHistoryRecoveryFailed(): boolean;
  invalidateSessionImages(): void;
  codeValue: string;
  nameValue: string;
  setBusy(value: SessionMutation): void;
  setError(value: boolean): void;
  setPairingError(value: string | undefined): void;
  setCode(value: string): void;
  refresh(): Promise<unknown>;
  fail(error: unknown, generation: number): void;
}) {
  async function post(path: string, body: unknown) {
    if (mutating.current) return;
    if (path.replace(/^\//, "") === "logout") invalidateSessionImages();
    mutating.current = true;
    setBusy(true);
    setError(hasHistoryRecoveryFailed());
    const g = generation.current;
    try {
      await client.request(path, body);
      if (g !== generation.current) return;
      await refresh();
    } catch (e) {
      fail(e, g);
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  }

  async function pair(e: FormEvent) {
    e.preventDefault();
    if (mutating.current) return;
    mutating.current = true;
    setBusy(true);
    setError(hasHistoryRecoveryFailed());
    setPairingError(undefined);
    const g = generation.current;
    try {
      await client.request("pair", { code: codeValue, name: nameValue.trim() || "Web" });
      if (g !== generation.current) return;
      // The host consumed the code. A later status-refresh failure must not
      // invite resubmitting that one-time code as though pairing was rejected.
      setCode("");
      await refresh();
    } catch (e) {
      if (g !== generation.current) return;
      if (
        e instanceof ApiError &&
        (e.code === "access_ended" || e.code === "incompatible_protocol")
      )
        fail(e, g);
      else if (!(e instanceof DOMException && e.name === "AbortError"))
        setPairingError(e instanceof ApiError ? e.code : "request_failed");
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  }

  return { post, pair };
}

export function dropDeletedSessionFromCatalog(
  id: string,
  state: {
    catalogReadOrder: MutableRefObject<number>;
    catalogReadUpdates: MutableRefObject<unknown>;
    forgetSessionImages: (sessionId: string) => void;
    excludedIds: MutableRefObject<ReadonlySet<string>>;
    catalogSessions: MutableRefObject<ConversationSessionSummary[]>;
    catalogRecords: MutableRefObject<ConversationSessionSummary[] | undefined>;
    setExcludedSessionIds: (ids: ReadonlySet<string>) => void;
    setSessions: (sessions: ConversationSessionSummary[]) => void;
  },
) {
  state.catalogReadOrder.current++;
  state.catalogReadUpdates.current = undefined;
  state.forgetSessionImages(id);
  state.excludedIds.current = new Set([...state.excludedIds.current, id]);
  state.catalogSessions.current = state.catalogSessions.current.filter(
    (session) => session.id !== id,
  );
  state.catalogRecords.current = state.catalogRecords.current?.filter(
    (session) => session.id !== id,
  );
  state.setExcludedSessionIds(state.excludedIds.current);
  state.setSessions(state.catalogSessions.current);
}

export function useLiveReceiptObserver({
  live,
  selected,
  notice,
  readableSessionIds,
  receipt,
  setPendingSessions,
  setNotice,
}: {
  live: Live | undefined;
  selected: string;
  notice: ControlNotice | undefined;
  readableSessionIds: MutableRefObject<Set<string>>;
  receipt: MutableRefObject<LastControlReceipt | undefined>;
  setPendingSessions: (value: SetStateAction<Record<string, boolean>>) => void;
  setNotice: (next: ControlNotice | undefined) => void;
}) {
  useEffect(() => {
    if (!live || live.sessionId !== selected) return;
    if (readableSessionIds.current.has(selected))
      setPendingSessions((previous) => ({
        ...previous,
        [selected]: live.approvals.length > 0 || !!live.questions?.length,
      }));
    const pendingReceipt = receipt.current;
    if (notice !== "accepted" || !pendingReceipt || pendingReceipt.sessionId !== selected) return;
    if (
      [
        "running",
        "awaiting-approval",
        "waiting-approval",
        "awaiting-input",
        "waiting-input",
      ].includes(live.status) &&
      live.turnId
    ) {
      if (!pendingReceipt.turnId || pendingReceipt.turnId === live.turnId) {
        pendingReceipt.turnId = live.turnId;
        pendingReceipt.observedActive = true;
      }
    } else if (
      live.status === "idle" &&
      pendingReceipt.observedActive &&
      (!live.turnId || live.turnId === pendingReceipt.turnId)
    ) {
      receipt.current = undefined;
      setNotice(undefined);
    }
  }, [live, selected, notice, readableSessionIds, receipt, setPendingSessions, setNotice]);
}
