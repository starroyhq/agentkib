import {
  type ConversationSubscription,
  type SessionStreamEvent,
} from "@agentkib/conversation-state";
import {
  ApiError,
  conversationReconnectDelay,
  decodeApiError,
  isHistoryReadPath,
  WebClient,
  type ConversationClientBridge,
  type Live,
  type UploadedAttachment,
} from "@agentkib/web-client";
import { REMOTE_CONVERSATION_CLAUDE_UPDATES } from "@agentkib/runtime-protocol";

export interface DesktopConversationResponse {
  status: number;
  body: unknown;
}

/** This bridge exposes the host's bounded conversation routes, never arbitrary RPC or paths. */
export interface DesktopConversationBridge {
  request(path: string, body?: unknown, requestId?: string): Promise<DesktopConversationResponse>;
  cancelRead?(requestId: string): Promise<void>;
  upload(input: {
    sessionId: string;
    name: string;
    mime: string;
    data: ArrayBuffer;
  }): Promise<DesktopConversationResponse>;
  subscribe(
    sessionId: string,
    afterCursor?: string,
    requestId?: string,
    claudeUpdates?: boolean,
  ): Promise<ConversationSubscription<Live>>;
  cancelSubscribe?(requestId: string): Promise<void>;
  acknowledge(subscriptionId: string, cursor: string): Promise<void>;
  unsubscribe(subscriptionId: string): Promise<void>;
  onEvent(listener: (event: SessionStreamEvent<Live>) => void): () => void;
  onUnavailable(listener: () => void): () => void;
  onSendWhileRunningChanged?(listener: () => void): () => void;
  onControlChanged(listener: (sessionId: string) => void): () => void;
}

export function hasDesktopConversation(): boolean {
  return Boolean(globalThis.window?.desktopConversation);
}

export function decodeConversationResponse<Result>(
  response: DesktopConversationResponse,
  path?: string,
): Result {
  if (response.status < 200 || response.status >= 300)
    throw decodeApiError(response.status, response.body, path);
  return response.body as Result;
}

function requireBridge(): DesktopConversationBridge {
  const bridge = globalThis.window?.desktopConversation;
  if (!bridge) throw new ApiError(503, "runtime_unavailable", "not-dispatched");
  return bridge;
}

async function bridgeRequest<Result>(
  bridge: DesktopConversationBridge,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Result> {
  signal?.throwIfAborted();
  const historyRead =
    isHistoryReadPath(path) || path.replace(/^\//, "").split("?")[0] === "history/status";
  const read = body === undefined || historyRead;
  const requestId = historyRead && bridge.cancelRead ? crypto.randomUUID() : undefined;
  const cancel = () => {
    if (requestId) void bridge.cancelRead!(requestId).catch(() => {});
  };
  if (requestId) signal?.addEventListener("abort", cancel, { once: true });
  try {
    const result = requestId
      ? await bridge.request(path, body, requestId)
      : await bridge.request(path, body);
    // Dispatched controls retain their receipt even when the view navigates away.
    if (read) signal?.throwIfAborted();
    return decodeConversationResponse<Result>(result, path);
  } catch (error) {
    if (read) signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

export async function desktopConversationRequest<Result>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Result> {
  return bridgeRequest<Result>(requireBridge(), path, body, signal);
}

export function createDesktopConversationAdapter(
  getBridge: () => DesktopConversationBridge = requireBridge,
  claudeUpdates = false,
): ConversationClientBridge {
  return {
    async request<Result>(path: string, body?: unknown, signal?: AbortSignal) {
      return bridgeRequest<Result>(getBridge(), path, body, signal);
    },
    stream(sessionId, handlers) {
      const bridge = getBridge();
      const browserDocument = globalThis.document;
      const desktopEvents = globalThis.window?.agentkibDesktop?.events;
      let closed = false;
      let observing =
        !!desktopEvents?.onWindowActivity || browserDocument?.visibilityState !== "hidden";
      let pendingSubscribe: string | undefined;
      let subscriptionId: string | undefined;
      let cursor: string | undefined;
      let generation = 0;
      let reconnect: ReturnType<typeof setTimeout> | undefined;
      let failures = 0;
      let connectedAt: number | undefined;
      let runtimeReady = true;
      let buffered: SessionStreamEvent<Live>[] = [];
      let bufferedBytes = 0;
      let connecting = false;
      type Acknowledgement = {
        subscriptionId: string;
        generation: number;
        pending?: string;
        inFlight: boolean;
        scheduled: boolean;
      };
      let acknowledgement: Acknowledgement | undefined;
      const disposeSubscription = () => {
        const id = subscriptionId;
        subscriptionId = undefined;
        acknowledgement = undefined;
        if (id) void bridge.unsubscribe(id).catch(() => {});
      };
      const scheduleReconnect = () => {
        if (
          closed ||
          !observing ||
          !runtimeReady ||
          reconnect !== undefined ||
          connecting ||
          subscriptionId
        )
          return;
        // A subscription that immediately fails again must keep its backoff.
        const delay = conversationReconnectDelay(failures++, 500, 10_000);
        reconnect = setTimeout(() => {
          reconnect = undefined;
          void connect();
        }, delay);
      };
      const retireConnection = () => {
        if (connectedAt !== undefined && Date.now() - connectedAt >= 10_000) failures = 0;
        connectedAt = undefined;
        generation++;
        connecting = false;
        if (pendingSubscribe) void bridge.cancelSubscribe?.(pendingSubscribe).catch(() => {});
        pendingSubscribe = undefined;
        disposeSubscription();
        buffered = [];
        bufferedBytes = 0;
      };
      const disconnect = (error: unknown) => {
        retireConnection();
        handlers.error(error);
        // Only observation reconnects. Commands are never replayed here.
        scheduleReconnect();
      };
      const isCurrentAcknowledgement = (state: Acknowledgement) =>
        !closed && acknowledgement === state && generation === state.generation;
      const scheduleAcknowledgement = (state: Acknowledgement) => {
        if (
          !isCurrentAcknowledgement(state) ||
          state.inFlight ||
          state.scheduled ||
          state.pending === undefined
        )
          return;
        state.scheduled = true;
        // Bootstrap and synchronous event batches share one cumulative ACK. Each
        // connection owns its in-flight state so an old IPC promise cannot stall it.
        queueMicrotask(() => {
          state.scheduled = false;
          if (!isCurrentAcknowledgement(state) || state.pending === undefined) return;
          const applied = state.pending;
          state.pending = undefined;
          state.inFlight = true;
          void (async () => {
            try {
              await bridge.acknowledge(state.subscriptionId, applied);
            } catch (error) {
              if (!isCurrentAcknowledgement(state)) return;
              disconnect(error);
            } finally {
              state.inFlight = false;
              scheduleAcknowledgement(state);
            }
          })();
        });
      };
      const deliver = (event: SessionStreamEvent<Live>) => {
        if (closed || event.subscriptionId !== subscriptionId || event.sessionId !== sessionId)
          return;
        const attempt = generation;
        const applied = handlers.event("session-event", JSON.stringify(event), event.cursor);
        // Only the consuming reducer can acknowledge the last applied event.
        // A parsed envelope or a received-but-rejected gap is not an acknowledgement.
        if (closed || generation !== attempt || event.subscriptionId !== subscriptionId) return;
        if (typeof applied === "string") {
          cursor = applied;
          if (acknowledgement) {
            acknowledgement.pending = applied;
            scheduleAcknowledgement(acknowledgement);
          }
        }
        return typeof applied === "string" ? applied : event.cursor;
      };
      const connect = async () => {
        if (closed || !observing || !runtimeReady || connecting || subscriptionId) return;
        connecting = true;
        const attempt = ++generation;
        buffered = [];
        bufferedBytes = 0;
        const requestId = bridge.cancelSubscribe ? crypto.randomUUID() : undefined;
        pendingSubscribe = requestId;
        try {
          const result = claudeUpdates
            ? await bridge.subscribe(
                sessionId,
                cursor,
                requestId,
                REMOTE_CONVERSATION_CLAUDE_UPDATES.desktopSubscriptionArgument,
              )
            : requestId
              ? await bridge.subscribe(sessionId, cursor, requestId)
              : await bridge.subscribe(sessionId, cursor);
          if (closed || generation !== attempt) {
            void bridge.unsubscribe(result.subscriptionId).catch(() => {});
            return;
          }
          pendingSubscribe = undefined;
          subscriptionId = result.subscriptionId;
          acknowledgement = {
            subscriptionId,
            generation: attempt,
            inFlight: false,
            scheduled: false,
          };
          let readyCursor = result.cursor;
          for (const event of result.events) readyCursor = deliver(event) ?? readyCursor;
          for (const event of buffered) readyCursor = deliver(event) ?? readyCursor;
          buffered = [];
          if (closed || generation !== attempt) return;
          connectedAt = Date.now();
          handlers.event("session-ready", JSON.stringify({ cursor: readyCursor }));
          handlers.open();
        } catch (error) {
          if (closed || generation !== attempt) return;
          pendingSubscribe = undefined;
          // Electron serializes IPC rejections as Error messages.
          disconnect(
            error instanceof Error && /(?:^|: )stream_limit$/.test(error.message)
              ? new ApiError(429, "stream_limit")
              : error,
          );
        } finally {
          if (generation === attempt) connecting = false;
        }
      };
      const removeEvents = bridge.onEvent((event) => {
        if (closed || event.sessionId !== sessionId) return;
        if (!subscriptionId && connecting) {
          bufferedBytes += JSON.stringify(event).length * 2;
          if (buffered.length >= 256 || bufferedBytes > 4 * 1024 * 1024) {
            cursor = undefined;
            disconnect(new ApiError(409, "resync_required"));
            return;
          }
          buffered.push(event);
          return;
        }
        deliver(event);
      });
      // A native resume is not a transport failure. Back off only if the attempt fails.
      const resumeObservation = desktopEvents?.onWindowActivity ? connect : scheduleReconnect;
      const syncActivity = (active: boolean) => {
        if (closed || observing === active) return;
        observing = active;
        if (active) {
          // A native activity event wakes every mounted stream. Let the selected
          // session ask for its control snapshot before the directory resumes.
          if (!sessionId && desktopEvents?.onWindowActivity)
            queueMicrotask(() => void resumeObservation());
          else void resumeObservation();
        } else {
          clearTimeout(reconnect);
          reconnect = undefined;
          retireConnection();
          // Closing to the tray keeps the renderer mounted. Invalidate observation
          // without treating a deliberate pause as a failed catalog read.
          handlers.event("unavailable", "{}");
        }
      };
      // macOS can report a covered, active window as hidden. The main process
      // reports intentional pauses such as minimizing, hiding, and locking.
      const syncVisibility = () => syncActivity(browserDocument?.visibilityState !== "hidden");
      if (!desktopEvents?.onWindowActivity)
        browserDocument?.addEventListener("visibilitychange", syncVisibility);
      const removeActivity = desktopEvents?.onWindowActivity?.(syncActivity);
      const removeStatus = desktopEvents?.onRuntimeStatus((status) => {
        const ready = status.state === "ready";
        if (closed || runtimeReady === ready) return;
        runtimeReady = ready;
        if (ready) scheduleReconnect();
        else if (observing) disconnect(new ApiError(503, "runtime_unavailable"));
      });
      const removeUnavailable = bridge.onUnavailable(() => {
        if (
          closed ||
          !observing ||
          !runtimeReady ||
          (!connecting && !subscriptionId && reconnect !== undefined)
        )
          return;
        disconnect(new ApiError(503, "runtime_unavailable"));
      });
      const removeControls = bridge.onControlChanged((id) => {
        if (!closed && observing && (!sessionId || !id || id === sessionId))
          handlers.event("control-changed", JSON.stringify({ sessionId: id || sessionId }));
      });
      void connect();
      return () => {
        closed = true;
        clearTimeout(reconnect);
        browserDocument?.removeEventListener("visibilitychange", syncVisibility);
        removeActivity?.();
        removeEvents();
        removeStatus?.();
        removeUnavailable();
        removeControls();
        retireConnection();
      };
    },
    async uploadAttachment(sessionId, file, progress, signal) {
      signal?.throwIfAborted();
      // Reject before materializing bytes; the main process validates the transferred size again.
      if (file.size > 25 * 1024 * 1024) throw new ApiError(413, "attachment_too_large");
      progress(0);
      const data = await file.arrayBuffer();
      signal?.throwIfAborted();
      const bridge = getBridge();
      const attachment = decodeConversationResponse<UploadedAttachment>(
        await bridge.upload({
          sessionId,
          name: file.name,
          mime: file.type || "application/octet-stream",
          data,
        }),
      );
      if (signal?.aborted) {
        // IPC transfer cannot be cancelled halfway; remove the now-unused staged upload.
        await bridge
          .request("attachments/delete", {
            sessionId,
            attachmentId: attachment.id,
            version: attachment.version,
          })
          .catch(() => {});
        signal.throwIfAborted();
      }
      progress(100);
      return attachment;
    },
  };
}

export function createDesktopConversationClient(): WebClient {
  return new WebClient(
    undefined,
    { type: "same-origin" },
    createDesktopConversationAdapter(requireBridge, true),
    { claudeUpdates: true },
  );
}
