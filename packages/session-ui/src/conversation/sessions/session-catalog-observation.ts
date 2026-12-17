import { followUpPreferenceObservation } from "../preferences/send-while-running-observation";
import { publishUserTodoUpdate } from "../../user-todo/user-todo-observation";
import { createConversationStore, type SessionStreamEvent } from "@agentkib/conversation-state";
import {
  applyConversationCatalogPatch,
  conversationCatalogPatch,
  SEND_WHILE_RUNNING_CHANGED,
  type ConversationCatalogPatch,
  type ConversationSessionSummary,
  type Live,
  type WebClient,
} from "@agentkib/web-client";

export const CATALOG_BACKGROUND_READ_MS = 3_000;

type CatalogReader = {
  read(): Promise<void>;
  waiting(): boolean;
  needsImmediateReload(): boolean;
};
type Observation = {
  client: WebClient;
  taskSummary?: boolean;
  current(): boolean;
  createReader(active: () => boolean): CatalogReader;
  bindRefresh(read?: () => void): void;
  applyPatch(patch: ConversationCatalogPatch): boolean;
  onOpen(): void;
  onError(error: unknown): boolean;
  checkAccessWhenStopped(active: () => boolean): void;
  onAccessEnded(): void;
  onAccessChanged(): void;
  onControlChanged(sessionId: string | undefined): void;
  onAdvanced(runtimeBootId?: string): void;
  onInvalidated(domains: string[]): void;
  setFailed(failed: boolean): void;
};

export type ForkNavigation = {
  sourceId: string;
  generation: number;
  accessBinding: string;
  runtimeBootId?: string;
  requestId?: string;
  childId?: string;
  resolve: (id: string | undefined) => void;
  completion?: Promise<string | undefined>;
};

export function applyScopedCatalogPatch(
  records: ConversationSessionSummary[],
  patch: ConversationCatalogPatch,
  workspaceIds: ReadonlySet<string>,
) {
  return applyConversationCatalogPatch(records, patch, (row, previous) =>
    workspaceIds.has(row.workspace_id) ? { ...row, readState: previous?.readState } : undefined,
  );
}

export function applyCatalogReadState(
  recordsRef: { current: ConversationSessionSummary[] | undefined },
  sessionsRef: { current: ConversationSessionSummary[] },
  setSessions: (value: ConversationSessionSummary[]) => void,
  sessionId: string,
  readState: ConversationSessionSummary["readState"],
) {
  const replace = (list: ConversationSessionSummary[]) =>
    list.map((item) => (item.id === sessionId ? { ...item, readState } : item));
  if (recordsRef.current) recordsRef.current = replace(recordsRef.current);
  sessionsRef.current = replace(sessionsRef.current);
  setSessions(sessionsRef.current);
}

export function catalogVisibility(
  records: ConversationSessionSummary[],
  isSessionListed: (
    record: ConversationSessionSummary,
    visibility: { execution: boolean },
  ) => boolean,
  {
    execution,
    selectedId,
    previous,
  }: {
    execution: boolean;
    selectedId: string;
    previous: readonly ConversationSessionSummary[] | undefined;
  },
) {
  // Turning off the list filter keeps a known execution open. An authoritative
  // change of origin is a different event and can exclude the record.
  const keepSelected = previous?.some(
    (record) => record.id === selectedId && record.origin === "execution",
  );
  const listed = (record: ConversationSessionSummary) =>
    isSessionListed(record, { execution }) ||
    (keepSelected && record.origin === "execution" && record.id === selectedId);
  return {
    excluded: new Set(records.filter((record) => !listed(record)).map(({ id }) => id)),
    visible: records.filter(listed),
  };
}

export function isHiddenSelection(
  record: ConversationSessionSummary | undefined,
  showExecution: boolean,
  excluded: boolean,
) {
  return excluded || (record?.origin === "execution" && !showExecution);
}

export function changesCatalogMembership(patch: ConversationCatalogPatch) {
  return patch.updates.some(
    ({ row, removed, archived }) => row || removed || archived !== undefined,
  );
}

export function readableCatalogEvidence(
  records: ConversationSessionSummary[],
  snapshot: boolean,
  patch?: ConversationCatalogPatch,
) {
  if (!snapshot && !patch) return [];
  const upserts = new Set(patch?.updates.flatMap(({ row }) => (row ? [row.id] : [])));
  return records.filter(
    ({ id, availability }) => availability === "readable" && (snapshot || upserts.has(id)),
  );
}

export function observeSessionCatalog(options: Observation) {
  const store = createConversationStore<Live>("");
  const followUp = followUpPreferenceObservation(options.client);
  let closed = false;
  let resetPending = false;
  let exhausted = false;
  let resets = 0;
  let connectionEpoch = 0;
  let close: (() => void) | undefined;
  const current = () => !closed && options.current();
  const exhaust = () => {
    const connection = connectionEpoch;
    exhausted = true;
    close?.();
    close = undefined;
    options.setFailed(true);
    // This last access read outlives the stopped reader, but never the observation's scope.
    options.checkAccessWhenStopped(() => current() && connection === connectionEpoch);
  };
  const resync = () => {
    if (!current() || resetPending || exhausted) return;
    resetPending = true;
    // Discard callbacks from a rejected stream even before it closes.
    connectionEpoch++;
    followUp.setReady(false);
    queueMicrotask(() => {
      if (!current()) return;
      close?.();
      close = undefined;
      if (++resets > 3) {
        exhaust();
        return;
      }
      store.reset();
      resetPending = false;
      connect();
    });
  };
  function connect() {
    const connection = ++connectionEpoch;
    followUp.setReady(false);
    const active = () => current() && connection === connectionEpoch && !resetPending && !exhausted;
    const reader = options.createReader(active);
    let ready = false;
    let lastRead = -Infinity;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reloadNow = () => {
      clearTimeout(timer);
      timer = undefined;
      lastRead = -Infinity;
      void reader.read();
    };
    const scheduleReload = () => {
      if (!active()) return;
      if (reader.needsImmediateReload()) {
        reloadNow();
        return;
      }
      if (timer !== undefined) return;
      const read = () => {
        timer = undefined;
        if (!active()) return;
        lastRead = Date.now();
        void reader.read();
      };
      const delay = lastRead + CATALOG_BACKGROUND_READ_MS - Date.now();
      if (delay > 0) timer = setTimeout(read, delay);
      else read();
    };
    const invalidate = (payload?: unknown) => {
      const patch = conversationCatalogPatch(payload);
      if (!patch || !options.applyPatch(patch)) scheduleReload();
    };
    options.bindRefresh(() => {
      // A ready directory stream owns refreshes. Detail events still cover a
      // directory connection that has not caught up or has lost its transport.
      if (!ready) scheduleReload();
    });
    const stop = options.client.stream(
      "",
      {
        open: () => {
          if (!active()) return;
          ready = false;
          followUp.setReady(false);
          options.onOpen();
          reloadNow();
        },
        error: (error, recovery) => {
          if (!active()) return;
          ready = false;
          followUp.setReady(false);
          const reload = options.onError(error);
          if (recovery === "stopped") exhaust();
          else if (reload) scheduleReload();
        },
        event: (type, data) => {
          if (!active()) return false;
          if (type === "unavailable" || type === "access-ended" || type === "access-changed")
            followUp.setReady(false);
          if (type === SEND_WHILE_RUNNING_CHANGED) {
            followUp.changed();
            return false;
          }
          if (type === "access-ended") {
            if (options.taskSummary) publishUserTodoUpdate(options.client, "reset");
            options.onAccessEnded();
            return false;
          }
          if (type === "access-changed") {
            ready = false;
            if (options.taskSummary) publishUserTodoUpdate(options.client, "reset");
            options.onAccessChanged();
            reloadNow();
            return false;
          }
          if (type === "control-changed") {
            try {
              const changed = JSON.parse(data) as { sessionId?: string };
              options.onControlChanged(changed.sessionId);
              // Settlement can precede the rejected read.
              if (reader.waiting()) {
                reader.needsImmediateReload();
                reloadNow();
              }
            } catch {
              options.onError(new Error("invalid-control-change"));
            }
            return false;
          }
          if (type === "session-ready") {
            try {
              const marker = JSON.parse(
                data,
              ) as import("@agentkib/web-client").ConversationTaskStreamFields & {
                cursor?: string;
              };
              const state = store.getSnapshot();
              if (
                typeof marker?.cursor === "string" &&
                marker.cursor.length > 0 &&
                !state.resyncRequired &&
                (!state.cursor || state.cursor === marker.cursor)
              ) {
                // Web directory streams have a ready marker but no session-event baseline.
                resets = 0;
                ready = true;
                followUp.setReady(true);
                if (options.taskSummary) publishUserTodoUpdate(options.client, marker);
                options.setFailed(false);
              }
            } catch {
              // Malformed readiness never proves observation has recovered.
            }
            return false;
          }
          if (type === "catalog-invalidated") {
            options.onOpen();
            try {
              const payload = JSON.parse(data);
              if (options.taskSummary) publishUserTodoUpdate(options.client, payload);
              invalidate(payload);
            } catch {
              scheduleReload();
            }
            return false;
          }
          if (type !== "session-event") return false;
          try {
            const event = JSON.parse(data) as SessionStreamEvent<Live>;
            if (event.sessionId !== "") return false;
            const previous = store.getSnapshot();
            const state = store.dispatch(event);
            if (state.resyncRequired) {
              resync();
              return false;
            }
            const advanced =
              state.cursor !== previous.cursor ||
              state.seq !== previous.seq ||
              state.epoch !== previous.epoch ||
              state.runtimeBootId !== previous.runtimeBootId;
            if (advanced) {
              options.onAdvanced(state.runtimeBootId);
              if (event.type === "snapshot") void reader.read();
              if (event.type === "invalidate") {
                if (event.payload.domains.includes("catalog")) invalidate(event.payload);
                options.onInvalidated(event.payload.domains);
              }
            }
            return state.cursor ?? false;
          } catch {
            resync();
            return false;
          }
        },
      },
      { catalogPatch: 2, taskSummary: options.taskSummary },
    );
    close = () => {
      clearTimeout(timer);
      stop();
    };
  }
  connect();
  return {
    retry() {
      if (!current() || !exhausted) return;
      exhausted = false;
      resetPending = false;
      resets = 0;
      store.reset();
      connect();
    },
    stop() {
      closed = true;
      followUp.setReady(false);
      options.bindRefresh();
      close?.();
    },
  };
}
