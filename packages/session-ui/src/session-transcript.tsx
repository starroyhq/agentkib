import type {
  ConversationEvent,
  ConversationSentAttachment,
  UserQuestionRequest,
} from "@agentkib/web-client";
import { groupConversationEvents, turnFileActivity } from "@agentkib/conversation-state";
import { ChevronRight, CircleAlert } from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import { Button } from "@base-ui/react/button";
import { SafeMarkdown } from "./safe-markdown";
import {
  ReferenceCurrentEventProvider,
  ReferenceJumpHighlightProvider,
  ReferencePreviewProvider,
  useReferenceJumpHighlighted,
  type ReferencePreviewContextValue,
} from "./reference-preview-card";
import { referencePreviewCopy } from "./reference-preview-copy";
import {
  REFERENCE_JUMP_HIGHLIGHT_MS,
  buildQuoteSourceCandidates,
  buildQuoteSourceEventOrder,
} from "./reference-preview-model";
import { MessageActions, messageActionGroups, type MessageReceiptPhase } from "./message-actions";
import { MessageRenderBoundary, PlainTextMessage } from "./message-render-boundary";
import type { PendingSend, PendingSendPreview } from "./session-control";
import { correlateSendPreviews, type SendPreviewCorrelation } from "./send-preview-correlation";
import {
  ConversationImages,
  conversationImageCopy,
  type MessageImageLoader,
} from "./conversation-images";
import { displayUserMessageText } from "./message-image-text";
import { TranscriptQuoteToolbar } from "./transcript-quote-toolbar";
import { quoteContentVersion, type QuoteLayout } from "./transcript-quote";
import {
  ToolDetailRow,
  TurnFileChanges,
  isHiddenWrapperTool,
  turnDurationOf,
} from "./tool-details";
import {
  processToolSummary,
  transcriptProcessCopy,
  transcriptProcessLabel,
} from "./transcript-process-copy";
import { CompactionBoundaryRow } from "./compaction-boundary";
import { projectTranscriptCompaction, type CompactionBoundaryMeta } from "./compaction-visibility";
import { compactionVisibilityText } from "./compaction-visibility-copy";
import "./compaction-visibility.css";
import { FoldRegion } from "./fold-region";
import { toolStatusLabel } from "./tool-status";
import { projectWorkerDispatchTool } from "./agents/worker-dispatch-presentation";
import { SessionImagePreview } from "./session-image-preview";
import { SentAttachmentStrip, type MessageMediaLoader } from "./sent-attachments";
import { HistoryQuestionCard } from "./interaction-card";
import { observedQuestionRequest } from "./interaction-model";
import {
  canonicalWorkerSessionId,
  useWorkerDisplayNames,
  type WorkerDisplayCandidate,
} from "./worker-display-name";
import { WorkerReportGroup, workerReportEntriesOf } from "./worker-report-card";
import { isKnownWorkerReportKind } from "./worker-report-copy";
import {
  projectSessionIndex,
  sessionIndexAnchor,
  type SessionIndexEntry,
} from "./session-index-source";

interface ReaderLabels {
  process: string;
  tools: string;
  failed: string;
  attachments: string;
  truncated: string;
  unknownTool: string;
  partialTurn?: string;
  timestamp?: string;
}

type TranscriptGroup = ReturnType<typeof groupConversationEvents<ConversationEvent>>[number];
type TranscriptSegment = TranscriptGroup["segments"][number];

type TranscriptMessage = {
  id: string;
  role: "assistant" | "user" | "report" | "boundary";
  turnId?: string;
  terminalMarkerId?: string;
  events: ConversationEvent[];
  segments: TranscriptSegment[];
  partial?: boolean;
  outcome?: TranscriptGroup["outcome"];
  durationMs?: number;
  fileActivity?: ReturnType<typeof turnFileActivity<ConversationEvent>>;
};

function isWorkerReportEvent(event: ConversationEvent): boolean {
  const parts = event.worker_reports?.parts;
  return (
    event.kind === "user-message" &&
    !!parts?.length &&
    parts.every((part) => isKnownWorkerReportKind(part.kind))
  );
}

function isClaudeUpdateSummary(event: ConversationEvent | undefined): boolean {
  return (
    event?.kind === "agent-message" &&
    event.message_phase === "commentary" &&
    event.claude_update_summary === true
  );
}

function messageRoleOf(event: ConversationEvent): TranscriptMessage["role"] {
  if (event.kind === "compaction-boundary") return "boundary";
  if (isWorkerReportEvent(event)) return "report";
  return event.kind === "user-message" ? "user" : "assistant";
}

function splitSegments(
  segments: TranscriptSegment[],
  predicate: (event: ConversationEvent) => boolean,
) {
  return segments
    .map((segment) => ({ ...segment, events: segment.events.filter(predicate) }))
    .filter((segment) => segment.events.length > 0);
}

function projectMessages(events: ConversationEvent[], incomplete: boolean): TranscriptMessage[] {
  const groups = groupConversationEvents(events, {
    incomplete,
    isStandalone: (event) =>
      !!event.questionnaire ||
      event.kind === "compaction-boundary" ||
      isWorkerReportEvent(event) ||
      isClaudeUpdateSummary(event),
    isHidden: (event) =>
      isHiddenWrapperTool(event) ||
      (event.kind === "user-message" &&
        !isWorkerReportEvent(event) &&
        !displayUserMessageText(event.content ?? "", event.images ?? []).trim() &&
        !event.attachment_count &&
        !event.images?.length &&
        !event.attachments?.length &&
        !event.truncated) ||
      (event.kind === "agent-message" &&
        !event.questionnaire &&
        !event.content?.trim() &&
        !event.attachment_count &&
        !event.images?.length &&
        !event.attachments?.length &&
        !event.truncated),
  });
  const messages: TranscriptMessage[] = [];
  for (const group of groups) {
    let lastAssistant: TranscriptMessage | undefined;
    let start = 0;
    while (start < group.events.length) {
      const role = messageRoleOf(group.events[start]);
      let end = start + 1;
      while (end < group.events.length && messageRoleOf(group.events[end]) === role) {
        end += 1;
      }
      const runEvents = group.events.slice(start, end);
      const runEventIds = new Set(runEvents.map((event) => event.id));
      const message: TranscriptMessage = {
        id: `${group.key}:${role}:${start}`,
        role,
        turnId: group.turnId,
        events: runEvents,
        segments: splitSegments(group.segments, (event) => runEventIds.has(event.id)),
        terminalMarkerId:
          role === "assistant" && end === group.events.length ? group.terminalMarkerId : undefined,
        durationMs: group.durationMs,
        partial: start === 0 && !!group.turnId && !group.complete && !group.outcome,
        outcome: role === "assistant" && end === group.events.length ? group.outcome : undefined,
      };
      messages.push(message);
      if (role === "assistant") lastAssistant = message;
      start = end;
    }
    if (lastAssistant) lastAssistant.fileActivity = turnFileActivity(group);
    const status = group.segments.find((segment) => segment.outcome && !segment.events.length);
    if (status)
      messages.push({
        id: `${group.key}:status`,
        role: "assistant",
        turnId: group.turnId,
        events: [],
        segments: [status],
        terminalMarkerId: group.terminalMarkerId,
        outcome: group.outcome,
        durationMs: group.durationMs,
      });
  }
  const merged: TranscriptMessage[] = [];
  for (const message of messages) {
    const previous = merged.at(-1);
    if (message.role === "report" && previous?.role === "report") {
      previous.events = [...previous.events, ...message.events];
      previous.segments = [...previous.segments, ...message.segments];
      continue;
    }
    merged.push(message);
  }
  return merged;
}

interface TranscriptProjection {
  events: ConversationEvent[];
  incomplete: boolean;
  messages: TranscriptMessage[];
  nextKey: number;
}

function projectTranscript(
  events: ConversationEvent[],
  incomplete: boolean,
  previous?: TranscriptProjection,
  openProcesses: Readonly<Record<string, boolean>> = {},
  requestIds?: ReadonlyMap<string, string>,
): TranscriptProjection {
  const messages = projectMessages(events, incomplete);
  const previousByItem = new Map<string, TranscriptMessage>();
  const previousStatusByMarker = new Map<string, TranscriptMessage>();
  for (const message of previous?.messages ?? []) {
    for (const event of message.events) previousByItem.set(event.id, message);
    if (!message.events.length && message.terminalMarkerId)
      previousStatusByMarker.set(message.terminalMarkerId, message);
  }
  const usedMessages = new Set<string>();
  let nextKey = previous?.nextKey ?? 0;
  for (const message of messages) {
    // A page can prepend tools or the missing user message to an existing turn.
    // Keep role runs and process bodies mounted using their shared event IDs,
    // without joining distinct runs that happen to carry the same turn ID.
    const status = message.terminalMarkerId
      ? previousStatusByMarker.get(message.terminalMarkerId)
      : undefined;
    const prior =
      message.events
        .map(({ id }) => previousByItem.get(id) ?? previousByItem.get(requestIds?.get(id) ?? ""))
        .find(
          (candidate) =>
            candidate &&
            !usedMessages.has(candidate.id) &&
            candidate.role === message.role &&
            (candidate.turnId === message.turnId ||
              (candidate.role === "user" &&
                candidate.events.some(
                  (event) =>
                    event.ephemeral &&
                    message.events.some(
                      (next) => next.id === event.id || requestIds?.get(next.id) === event.id,
                    ),
                ))),
        ) ?? (status && !usedMessages.has(status.id) ? status : undefined);
    if (prior) usedMessages.add(prior.id);
    message.id = prior?.id ?? `message:${nextKey++}`;
    const previousProcesses = new Map<string, TranscriptSegment>();
    for (const segment of prior?.segments ?? [])
      if (segment.kind === "process")
        for (const event of segment.events) previousProcesses.set(event.id, segment);
    const usedProcesses = new Set<string>();
    for (const segment of message.segments) {
      if (segment.kind !== "process") continue;
      const candidates = segment.events
        .map((event) => previousProcesses.get(event.id))
        .filter((candidate) => candidate && !usedProcesses.has(candidate.key));
      // A completed turn can combine several live disclosures. Keep one the
      // reader explicitly opened, even if earlier closed tools are merged in.
      const priorProcess =
        candidates.find((candidate) => candidate && openProcesses[candidate.key] === true) ??
        candidates.find((candidate) => candidate && openProcesses[candidate.key] === false) ??
        candidates[0] ??
        (status && prior === status && segment.outcome && !usedProcesses.has(status.segments[0].key)
          ? status.segments[0]
          : undefined);
      if (priorProcess) usedProcesses.add(priorProcess.key);
      segment.key = priorProcess?.key ?? `process:${nextKey++}`;
    }
  }
  return { events, incomplete, messages, nextKey };
}

function messageBody(event: ConversationEvent): string {
  if (event.questionnaire) return "";
  return event.kind === "user-message"
    ? displayUserMessageText(event.content ?? "", event.images ?? [])
    : (event.content ?? "");
}

function EventRow({
  event,
  labels,
  locale,
  imageLoader,
  mediaLoader,
  groupTimestamp,
}: {
  event: ConversationEvent;
  labels: ReaderLabels;
  locale: string;
  imageLoader?: MessageImageLoader;
  mediaLoader?: MessageMediaLoader;
  groupTimestamp?: string | null;
}) {
  const isTool = event.kind === "tool-summary";
  const isUser = event.kind === "user-message";
  const isJumpHighlighted = useReferenceJumpHighlighted(event.id);
  const sentAttachments = !isTool || event.questionnaire ? (event.attachments ?? []) : [];
  const sentImageIds = new Set(
    sentAttachments.flatMap((item) => (item.imageId ? [item.imageId] : [])),
  );
  const nativeImages = event.images ?? [];
  const nativeImageIds = new Set(nativeImages.map((image) => image.id));
  const images =
    (!isTool || event.questionnaire) && imageLoader
      ? nativeImages.filter((image) => !sentImageIds.has(image.id))
      : [];
  const content = messageBody(event);
  const hasText = !!content.trim();
  const totalAttachments = Math.max(
    0,
    event.attachment_count,
    nativeImages.length +
      sentAttachments.filter((item) => !item.imageId || !nativeImageIds.has(item.imageId)).length,
  );
  const attachmentCount = Math.max(0, totalAttachments - images.length - sentAttachments.length);
  const renderPreview = ({
    src,
    name,
    onClose,
  }: {
    src: string;
    name: string;
    onClose: () => void;
  }) => (
    <SessionImagePreview
      src={src}
      name={name}
      closeLabel={conversationImageCopy(locale).close}
      onClose={onClose}
    />
  );
  const gallery = images.length > 0 && imageLoader && (
    <ConversationImages
      images={images}
      load={imageLoader}
      locale={locale}
      align={isUser ? "end" : "start"}
      renderPreview={renderPreview}
    />
  );
  const sentAttachmentStrip = sentAttachments.length > 0 && (
    <SentAttachmentStrip
      attachments={sentAttachments}
      load={imageLoader}
      mediaLoader={mediaLoader}
      locale={locale}
      align={isUser ? "end" : "start"}
      renderPreview={renderPreview}
    />
  );
  if (event.questionnaire)
    return (
      <div data-event-id={event.id}>
        <HistoryQuestionCard
          questionnaire={event.questionnaire}
          locale={locale}
          attachments={
            <>
              {gallery}
              {sentAttachmentStrip}
              {attachmentCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  {labels.attachments}: {attachmentCount}
                </p>
              )}
            </>
          }
        />
      </div>
    );
  const hasBubble = hasText || attachmentCount > 0 || event.truncated;
  if (isTool)
    return (
      <>
        <ToolDetailRow
          event={event}
          locale={locale}
          statusLabel={toolStatusLabel(event.tool_status, locale)}
          unknownTool={labels.unknownTool}
        />
        {!event.tool && attachmentCount > 0 && (
          <p className="px-2 text-xs text-muted-foreground">
            {labels.attachments}: {attachmentCount}
          </p>
        )}
      </>
    );
  return (
    <div
      data-event-id={event.id}
      data-reference-jump-highlight={isJumpHighlighted ? "true" : undefined}
      className={
        isUser ? "flex min-w-0 max-w-full flex-col items-end" : "aui-markdown min-w-0 break-words"
      }
    >
      {gallery}
      {sentAttachmentStrip}
      {(!isUser || hasBubble) && (
        <div
          data-user-message-bubble={isUser ? "true" : undefined}
          className={
            isUser
              ? "aui-markdown w-fit min-w-0 max-w-full rounded-2xl border border-border/75 bg-[color-mix(in_srgb,var(--muted)_88%,var(--foreground)_3.5%)] px-4 py-2.5 text-sm leading-7 break-words text-foreground dark:border-border/80 dark:bg-[color-mix(in_srgb,var(--muted)_92%,var(--foreground)_4%)] dark:text-foreground"
              : "contents"
          }
        >
          {hasText && (
            <div
              data-message-body
              data-quote-event-id={event.id}
              data-quote-content-version={quoteContentVersion(content)}
              data-quote-role={isUser ? "user" : "assistant"}
              data-quote-timestamp={event.timestamp ?? groupTimestamp ?? undefined}
              className="select-text"
            >
              <ReferenceCurrentEventProvider eventId={event.id}>
                <SafeMarkdown text={content} literal={event.cli_output === true} locale={locale} />
              </ReferenceCurrentEventProvider>
            </div>
          )}
          {(attachmentCount > 0 || event.truncated) && (
            <div className="mt-2 flex flex-wrap gap-2 text-[11px] text-muted-foreground">
              {attachmentCount > 0 && (
                <span
                  className={`rounded-md px-2 py-1 ${isUser ? "bg-background/75 dark:bg-white/10" : "bg-muted"}`}
                >
                  {labels.attachments}: {attachmentCount}
                </span>
              )}
              {event.truncated && (
                <span className="inline-flex items-center gap-1 rounded-md bg-amber-500/10 px-2 py-1 text-amber-700 dark:text-amber-300">
                  <CircleAlert aria-hidden="true" className="size-3" />
                  {labels.truncated}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const optimisticRasterTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function pendingFileMetadata(preview: PendingSend): ConversationSentAttachment[] | undefined {
  return preview.attachmentFiles?.map((file, index) => {
    const raster = optimisticRasterTypes.has(file.type) && file.size <= 8 * 1024 * 1024;
    return {
      name: file.name,
      size: file.size,
      mimeType: file.type,
      kind: raster ? "image" : "file",
      available: true,
      ...(raster && { imageId: String(index) }),
    };
  });
}

function pendingImageLoader(preview: PendingSend): MessageImageLoader | undefined {
  if (!preview.attachmentFiles?.length) return;
  return Object.assign(
    (id: string, signal: AbortSignal) => {
      const file = preview.attachmentFiles?.[Number(id)];
      if (!file || signal.aborted) return Promise.reject(new Error("pending image unavailable"));
      return new Promise<{ mimeType: string; base64: string }>((resolve, reject) => {
        const reader = new FileReader();
        const abort = () => reader.abort();
        reader.addEventListener("loadend", () => signal.removeEventListener("abort", abort), {
          once: true,
        });
        reader.onerror = reader.onabort = () => reject(new Error("pending image unavailable"));
        reader.onload = () =>
          resolve({ mimeType: file.type, base64: String(reader.result).split(",")[1] });
        signal.addEventListener("abort", abort, { once: true });
        reader.readAsDataURL(file);
      });
    },
    { cacheScope: `outgoing:${preview.presentationId ?? preview.requestId}` },
  );
}

type MessageRowsProps = Omit<ComponentProps<typeof EventRow>, "event"> & {
  events: ConversationEvent[];
  beforeActions?: ReactNode;
  receiptPhase?: MessageReceiptPhase;
  pending?: PendingSend;
};

function PlainTextMessageRows({ events, locale }: Pick<MessageRowsProps, "events" | "locale">) {
  const text = events
    .filter(
      (event) =>
        (event.kind === "user-message" || event.kind === "agent-message") &&
        typeof event.content === "string" &&
        !event.questionnaire &&
        !event.worker_reports &&
        !event.worker_dispatch,
    )
    .map(messageBody)
    .filter((body) => body.trim())
    .join("\n\n");
  return <PlainTextMessage text={text} locale={locale} eventId={events[0]?.id} />;
}

function MessageRows(props: MessageRowsProps) {
  return (
    <MessageRenderBoundary
      errorContent={<PlainTextMessageRows events={props.events} locale={props.locale} />}
    >
      <MessageRowsContent {...props} />
    </MessageRenderBoundary>
  );
}

function MessageRowsContent({
  events,
  beforeActions,
  receiptPhase,
  pending,
  ...rowProps
}: MessageRowsProps) {
  const isUser = events[0]?.kind === "user-message";
  const timestamp = [...events].reverse().find((event) => event.timestamp)?.timestamp;
  const text = events
    .map(messageBody)
    .filter((body) => body.trim())
    .join("\n\n");
  const localImages = useMemo(() => pending && pendingImageLoader(pending), [pending]);
  return (
    <div
      className={`group/message relative flex min-w-0 max-w-full flex-col ${isUser ? "items-end" : "gap-1"}`}
    >
      {events.map((event) => (
        <EventRow
          event={event}
          {...rowProps}
          groupTimestamp={timestamp}
          imageLoader={
            event.ephemeral ? (localImages ?? rowProps.imageLoader) : rowProps.imageLoader
          }
          key={event.id}
        />
      ))}
      {beforeActions}
      <MessageActions
        locale={rowProps.locale}
        timestamp={timestamp}
        timestampLabel={rowProps.labels.timestamp}
        text={text}
        role={isUser ? "user" : "assistant"}
        align={isUser ? "end" : "start"}
        receiptPhase={isUser ? receiptPhase : undefined}
        recover={isUser ? pending?.recover : undefined}
      />
    </div>
  );
}

function MessageBlock({
  message,
  messageReceiptPhases,
  recoverPending,
  labels,
  locale,
  imageLoader,
  mediaLoader,
  openProcesses,
  onToggleProcess,
  earlierProcessKey,
  loadEarlierDetails,
  loadingEarlier,
  agentMark,
  onOpenSession,
  reportPeers,
  boundaryMeta,
  compactionPosition,
}: {
  message: TranscriptMessage;
  messageReceiptPhases?: SessionTranscriptProps["messageReceiptPhases"];
  recoverPending?: readonly PendingSend[];
  labels: ReaderLabels;
  locale: string;
  imageLoader?: MessageImageLoader;
  mediaLoader?: MessageMediaLoader;
  openProcesses: Record<string, boolean>;
  onToggleProcess: (key: string, open: boolean) => void;
  earlierProcessKey?: string;
  loadEarlierDetails?: () => void | Promise<void>;
  loadingEarlier: boolean;
  agentMark?: (agent: string) => ReactNode;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  reportPeers?: readonly WorkerDisplayCandidate[];
  boundaryMeta?: ReadonlyMap<string, CompactionBoundaryMeta>;
  compactionPosition?: "before-latest" | "after-latest";
}) {
  const processId = useId();
  if (message.role === "boundary") {
    return (
      <div className="flex w-full flex-col items-center gap-3">
        {message.events.map((event) => (
          <CompactionBoundaryRow
            key={event.id}
            event={event}
            locale={locale}
            meta={boundaryMeta?.get(event.id)}
          />
        ))}
      </div>
    );
  }
  if (message.role === "report") {
    const { entries, omittedDetails } = workerReportEntriesOf(message.events);
    if (entries.length > 0) {
      return (
        <article
          data-message-role="report"
          data-turn-anchor={sessionIndexAnchor(message)}
          data-transcript-turn-id={message.turnId}
          data-compaction-position={compactionPosition}
          className="flex w-full justify-start"
        >
          <div className="flex min-w-0 w-full max-w-3xl flex-col">
            <MessageRenderBoundary
              errorContent={
                <PlainTextMessage text="" locale={locale} eventId={message.events[0]?.id} />
              }
            >
              <WorkerReportGroup
                entries={entries}
                omittedDetails={omittedDetails}
                locale={locale}
                agentMark={agentMark}
                onOpenSession={onOpenSession}
                teamPeers={reportPeers}
              />
            </MessageRenderBoundary>
          </div>
        </article>
      );
    }
  }
  const isUser = message.role === "user";
  const turnDuration = isUser ? undefined : (message.durationMs ?? turnDurationOf(message.events));
  const firstProcess = message.segments.find((segment) => segment.kind === "process")?.key;
  const copy = transcriptProcessCopy(locale);
  const hasVisibleReply = message.segments.some(
    (segment) =>
      segment.kind === "event" &&
      segment.events.some((event) => !event.questionnaire && !isClaudeUpdateSummary(event)),
  );
  const blocks = messageActionGroups(message.segments);
  const fileActivity = message.fileActivity && (
    <TurnFileChanges
      events={message.fileActivity.events}
      locale={locale}
      partial={message.fileActivity.partial}
    />
  );
  const fileActivityReply =
    fileActivity &&
    [...blocks]
      .reverse()
      .find((block) => block.kind === "message" && !isClaudeUpdateSummary(block.events[0]));
  const showFailure =
    message.outcome === "failed" &&
    !message.segments.some((segment) => segment.kind === "process" && segment.outcome === "failed");
  return (
    <article
      data-turn-anchor={sessionIndexAnchor(message)}
      data-transcript-turn-id={message.turnId}
      data-message-role={message.role}
      data-compaction-position={compactionPosition}
      className={`flex w-full ${isUser ? "justify-end" : "justify-start"}`}
    >
      <div
        className={`flex min-w-0 flex-col ${isUser ? "max-w-[min(82%,42rem)] items-end" : "w-full max-w-3xl"}`}
      >
        {message.partial && labels.partialTurn && (
          <p className="w-full px-1 text-right text-[11px] text-muted-foreground">
            {labels.partialTurn}
          </p>
        )}
        <div
          className={
            isUser
              ? "min-w-0 max-w-full text-sm leading-7"
              : "w-full text-sm leading-7 text-foreground"
          }
        >
          <div
            className={isUser ? "flex min-w-0 max-w-full flex-col items-end gap-3" : "space-y-3"}
          >
            {showFailure && (
              <p
                data-terminal-turn-id={message.turnId}
                data-terminal-outcome="failed"
                className="text-xs font-medium text-destructive-text"
              >
                {copy.failed}
              </p>
            )}
            {blocks.map((group) => {
              if (group.kind === "message") {
                const eventId = group.events[0].id;
                const pending = recoverPending?.find(
                  (preview) => (preview.presentationId ?? preview.requestId) === eventId,
                );
                return (
                  <MessageRows
                    events={group.events}
                    key={eventId}
                    beforeActions={group === fileActivityReply ? fileActivity : undefined}
                    receiptPhase={messageReceiptPhases?.get(pending?.requestId ?? eventId)}
                    pending={pending}
                    labels={labels}
                    locale={locale}
                    imageLoader={imageLoader}
                    mediaLoader={mediaLoader}
                  />
                );
              }
              const { segment } = group;
              const label = transcriptProcessLabel(
                locale,
                labels.process,
                segment.outcome,
                segment.key === firstProcess ? turnDuration : undefined,
                hasVisibleReply,
              );
              // Completion is recorded in the transcript model, but its generic label is not a
              // user-facing session status. Keep it available to assistive technology without
              // competing with the single active status shown below the transcript.
              const hideCompletedLabel = segment.outcome === "completed";
              if (!segment.events.length && segment.key !== earlierProcessKey)
                return (
                  <p
                    key={segment.key}
                    data-history-anchor={segment.key}
                    data-terminal-turn-id={message.turnId}
                    data-terminal-outcome={segment.outcome}
                    className={hideCompletedLabel ? "sr-only" : "text-xs text-muted-foreground"}
                  >
                    {label}
                  </p>
                );
              const open = openProcesses[segment.key] ?? segment.defaultOpen;
              const bodyId = `process-${processId}-${segment.key}`;
              const toolNames = processToolSummary(segment.events, locale);
              const toolSummary = [
                !segment.outcome && segment.toolCount > 0
                  ? `${segment.toolCount} ${labels.tools}`
                  : "",
                segment.failedToolCount > 0 && (!segment.outcome || segment.outcome === "failed")
                  ? `${segment.failedToolCount} ${labels.failed}`
                  : "",
              ].filter(Boolean);
              return (
                <div key={segment.key}>
                  <div className={segment.outcome ? "border-b border-border/70 pb-1" : undefined}>
                    <Button
                      type="button"
                      aria-expanded={open}
                      aria-controls={bodyId}
                      aria-label={[label, ...toolSummary].join(" · ")}
                      title={toolNames?.full}
                      data-history-anchor={segment.key}
                      data-terminal-turn-id={segment.outcome && message.turnId}
                      data-terminal-outcome={segment.outcome}
                      className="flex h-auto min-h-8 w-fit max-w-full items-center justify-start gap-2 rounded-md px-1.5 py-1 text-left text-sm font-normal text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => onToggleProcess(segment.key, open)}
                    >
                      <span className={hideCompletedLabel ? "sr-only" : "shrink-0"}>{label}</span>
                      {!segment.outcome && segment.toolCount > 0 && (
                        <span className="shrink-0">
                          {segment.toolCount} {labels.tools}
                        </span>
                      )}
                      {toolNames && (
                        <span
                          aria-hidden="true"
                          data-process-tools={toolNames.full}
                          className="min-w-0 truncate text-xs text-muted-foreground/75"
                        >
                          {toolNames.summary}
                        </span>
                      )}
                      {segment.failedToolCount > 0 &&
                        (!segment.outcome || segment.outcome === "failed") && (
                          <span className="shrink-0 text-destructive-text">
                            · {segment.failedToolCount} {labels.failed}
                          </span>
                        )}
                      <ChevronRight
                        aria-hidden="true"
                        className={`session-fold-chevron size-3.5 shrink-0 ${open ? "rotate-90" : ""}`}
                      />
                    </Button>
                  </div>
                  <FoldRegion open={open} id={bodyId}>
                    <div className="my-2 space-y-2">
                      {segment.key === earlierProcessKey && loadEarlierDetails && (
                        <Button
                          type="button"
                          className="h-auto min-h-8 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                          disabled={loadingEarlier}
                          onClick={() => void loadEarlierDetails()}
                        >
                          {copy.earlierDetails}
                        </Button>
                      )}
                      {segment.events.map((event) =>
                        event.kind === "tool-summary" ? (
                          <EventRow
                            event={event}
                            key={event.id}
                            labels={labels}
                            locale={locale}
                            imageLoader={imageLoader}
                            mediaLoader={mediaLoader}
                          />
                        ) : (
                          <MessageRows
                            events={[event]}
                            key={event.id}
                            labels={labels}
                            locale={locale}
                            imageLoader={imageLoader}
                            mediaLoader={mediaLoader}
                          />
                        ),
                      )}
                    </div>
                  </FoldRegion>
                </div>
              );
            })}
            {!fileActivityReply && fileActivity}
          </div>
        </div>
      </div>
    </article>
  );
}

export interface SessionTranscriptProps {
  sessionId?: string;
  events: ConversationEvent[];
  pendingMessage?: PendingSend;
  pendingMessagePreviews?: readonly PendingSendPreview[];
  sendPreviewCorrelation?: SendPreviewCorrelation;
  messageReceiptPhases?: ReadonlyMap<string, MessageReceiptPhase>;
  streamText?: string;
  streamTextTruncated?: boolean;
  liveTurnId?: string;
  liveQuestions?: readonly UserQuestionRequest[];
  observesTerminalQuestions?: boolean;
  activeTurnId?: string | null;
  resultMarker?: {
    id: string;
    eventId: string;
    turnId?: string | null;
    label: string;
    hideLabel?: boolean;
  };
  incomplete?: boolean;
  labels: ReaderLabels;
  locale: string;
  imageLoader?: MessageImageLoader;
  mediaLoader?: MessageMediaLoader;
  hasEarlier?: boolean;
  canLoadEarlier?: boolean;
  loadingEarlier?: boolean;
  earlierLabel: string;
  onLoadEarlier?: (turnId?: string) => void | Promise<void>;
  agentMark?: (agent: string) => ReactNode;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  historyDetailTurnId?: string;
  onIndexEntries?: (entries: readonly SessionIndexEntry[]) => void;
  viewportRef?: RefObject<HTMLElement | null>;
  onBeforeJump?: () => void;
  quote?: {
    layout: QuoteLayout;
    agentLabel?: string;
    viewportRef?: RefObject<HTMLElement | null>;
    canQuote?: () => boolean;
    onQuote: (markdown: string) => void;
  };
}

export function SessionTranscript({
  sessionId,
  events,
  pendingMessage,
  pendingMessagePreviews,
  sendPreviewCorrelation,
  messageReceiptPhases,
  streamText,
  streamTextTruncated = false,
  liveTurnId,
  liveQuestions,
  observesTerminalQuestions,
  activeTurnId,
  resultMarker,
  incomplete = false,
  labels,
  locale,
  imageLoader,
  mediaLoader,
  hasEarlier = false,
  canLoadEarlier,
  loadingEarlier = false,
  earlierLabel,
  onLoadEarlier,
  agentMark,
  onOpenSession,
  historyDetailTurnId,
  onIndexEntries,
  viewportRef,
  onBeforeJump,
  quote,
}: SessionTranscriptProps) {
  const transcriptRef = useRef<HTMLDivElement>(null);
  const [highlightedEventId, setHighlightedEventId] = useState<string | null>(null);
  const [jumpAnnouncement, setJumpAnnouncement] = useState("");
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onBeforeJumpRef = useRef(onBeforeJump);
  useLayoutEffect(() => {
    onBeforeJumpRef.current = onBeforeJump;
  }, [onBeforeJump]);

  useEffect(() => () => clearTimeout(highlightTimerRef.current), []);
  const correlation = useMemo(
    () =>
      sendPreviewCorrelation ??
      correlateSendPreviews(
        [
          ...(pendingMessagePreviews ?? []),
          ...(pendingMessage?.requestId
            ? [{ ...pendingMessage, requestId: pendingMessage.requestId }]
            : []),
        ],
        events,
      ),
    [events, pendingMessage, pendingMessagePreviews, sendPreviewCorrelation],
  );
  const projectedEvents = useMemo(() => {
    // The live dock owns pending prompts. Terminal observations include the exact native tool
    // ID. Managed requests may use a different identity, so match only their latest prompt.
    const docked = new Set<string>();
    for (const request of liveQuestions ?? []) {
      if (
        !Array.isArray(request.questions) ||
        (!request.supported && !(observesTerminalQuestions && observedQuestionRequest(request)))
      )
        continue;
      const exact = events.find(
        (event) =>
          event.id === request.requestId &&
          (!event.turn_id || event.turn_id === request.turnId) &&
          event.questionnaire,
      );
      if (exact) {
        if (exact.questionnaire?.status === "pending") docked.add(exact.id);
        continue;
      }
      if (!request.supported) continue;
      for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index];
        const questionnaire = event.questionnaire;
        if (
          questionnaire?.status === "pending" &&
          (!event.turn_id || event.turn_id === request.turnId) &&
          request.questions.length === questionnaire.questions.length &&
          request.questions.every(
            (question, index) => question?.question === questionnaire.questions[index].question,
          )
        ) {
          docked.add(event.id);
          break;
        }
      }
    }
    const projected: ConversationEvent[] = [];
    for (const event of events) {
      if (
        docked.has(event.id) ||
        (event.ephemeral && correlation.supersededTransientIds.has(event.id))
      )
        continue;
      if (
        !activeTurnId ||
        event.turn_id !== activeTurnId ||
        event.turn_meta?.outcome !== "aborted"
      ) {
        projected.push(projectWorkerDispatchTool(event, locale));
        continue;
      }
      // Persisted history can lag a verified active turn. Keep its content and wait for an
      // authoritative end before displaying a cancellation for that same turn.
      if (
        !event.content &&
        !event.attachment_count &&
        !event.images?.length &&
        !event.attachments?.length &&
        (event.id === `turn-end:${activeTurnId}` || event.id === `codex-turn-end:${activeTurnId}`)
      )
        continue;
      projected.push(projectWorkerDispatchTool({ ...event, turn_meta: undefined }, locale));
    }
    const previews: PendingSend[] = [...(pendingMessagePreviews ?? [])];
    if (
      pendingMessage &&
      !previews.some((preview) => preview.requestId === pendingMessage.requestId)
    )
      previews.push(pendingMessage);
    const anchors = new Set(projected.map((event) => event.id));
    const insertedAfter = new Map<string | undefined, string>();
    for (const preview of previews) {
      const boundary =
        preview.afterEventId && anchors.has(preview.afterEventId)
          ? preview.afterEventId
          : undefined;
      const previous = insertedAfter.get(boundary) ?? boundary;
      // A settled preview exits the pending list, but its exact native row remains an anchor.
      const verified = preview.precedingRequestIds
        ?.map((id) => correlation.nativeIds.get(id))
        .find((id) => id !== undefined);
      const index =
        Math.max(
          previous ? projected.findIndex((item) => item.id === previous) : -1,
          verified ? projected.findIndex((item) => item.id === verified) : -1,
        ) + 1;
      const nativeId = preview.requestId && correlation.nativeIds.get(preview.requestId);
      if (nativeId) {
        insertedAfter.set(boundary, nativeId);
        continue;
      }
      // Only the old, single transient preview uses this visual deduplication.
      // A receipt-bound preview remains until that exact native ID arrives.
      if (
        !preview.requestId &&
        projected
          .slice(index)
          .some(
            (item) =>
              item.kind === "user-message" &&
              !item.ephemeral &&
              item.content?.trim() === preview.text.trim(),
          )
      )
        continue;
      const id = preview.presentationId ?? preview.requestId ?? "session-pending:user";
      const attachments = pendingFileMetadata(preview);
      projected.splice(index, 0, {
        id,
        kind: "user-message",
        content: [preview.text, ...(!attachments?.length ? (preview.attachmentNames ?? []) : [])]
          .filter(Boolean)
          .join("\n"),
        attachment_count: attachments?.length ?? 0,
        attachments,
        truncated: false,
        ephemeral: true,
      });
      insertedAfter.set(boundary, id);
    }
    if (streamText) {
      projected.push({
        id: `session-live:${liveTurnId ?? "current"}`,
        kind: "agent-message",
        turn_id: liveTurnId,
        message_phase: "final_answer",
        content: streamText,
        attachment_count: 0,
        truncated: streamTextTruncated,
        ephemeral: true,
      });
    }
    return projected;
  }, [
    activeTurnId,
    events,
    liveQuestions,
    liveTurnId,
    locale,
    observesTerminalQuestions,
    pendingMessage,
    pendingMessagePreviews,
    correlation,
    streamText,
    streamTextTruncated,
  ]);
  const [projection, setProjection] = useState(() =>
    projectTranscript(projectedEvents, incomplete),
  );
  const [openProcesses, setOpenProcesses] = useState<Record<string, boolean>>({});
  const current =
    projection.events === projectedEvents && projection.incomplete === incomplete
      ? projection
      : projectTranscript(
          projectedEvents,
          incomplete,
          projection,
          openProcesses,
          correlation.requestIds,
        );
  // Reconcile before committing children; an effect would already have replaced
  // their DOM nodes and discarded keyboard focus and process expansion.
  if (current !== projection) setProjection(current);
  const workerDisplayNames = useWorkerDisplayNames();
  const teamReportPeers = useMemo<WorkerDisplayCandidate[]>(() => {
    const latestByMember = new Map<string, WorkerDisplayCandidate>();
    for (const message of current.messages) {
      if (message.role !== "report") continue;
      for (const { part } of workerReportEntriesOf(message.events).entries) {
        const canonicalId = canonicalWorkerSessionId(workerDisplayNames, part.workerSessionId);
        if (!canonicalId || !workerDisplayNames.teamMemberIds.has(canonicalId)) continue;
        latestByMember.set(canonicalId, {
          sessionId: canonicalId,
          recordedName: part.workerName,
          roleLabel: part.workerRoleLabel,
        });
      }
    }
    return [...latestByMember.values()];
  }, [current.messages, workerDisplayNames]);
  const showIndex = !!onIndexEntries;
  const indexEntries = useMemo(
    () =>
      showIndex
        ? projectSessionIndex(current.messages, locale, workerDisplayNames, teamReportPeers)
        : [],
    [current.messages, locale, teamReportPeers, showIndex, workerDisplayNames],
  );
  useLayoutEffect(() => {
    onIndexEntries?.(indexEntries);
  }, [onIndexEntries, indexEntries]);
  const quoteSourceEventOrder = useMemo(
    () => buildQuoteSourceEventOrder(projectedEvents),
    [projectedEvents],
  );
  const quoteSourceCandidates = useMemo(
    () => buildQuoteSourceCandidates(projectedEvents, locale),
    [projectedEvents, locale],
  );
  const processSegmentByEventId = useMemo(() => {
    const map = new Map<string, { key: string; defaultOpen: boolean }>();
    for (const message of current.messages) {
      for (const segment of message.segments) {
        if (segment.kind !== "process") continue;
        for (const event of segment.events) {
          map.set(event.id, { key: segment.key, defaultOpen: segment.defaultOpen });
        }
      }
    }
    return map;
  }, [current.messages]);
  const openProcessesRef = useRef(openProcesses);
  const processSegmentByEventIdRef = useRef(processSegmentByEventId);
  useLayoutEffect(() => {
    openProcessesRef.current = openProcesses;
    processSegmentByEventIdRef.current = processSegmentByEventId;
  }, [openProcesses, processSegmentByEventId]);

  const [pendingJump, setPendingJump] = useState<{ eventId: string; nonce: number } | null>(null);
  const jumpNonceRef = useRef(0);

  const executeJumpToMountedTarget = useCallback(
    (targetEventId: string): boolean => {
      const root = transcriptRef.current;
      if (!root) return false;
      const target = Array.from(root.querySelectorAll<HTMLElement>("[data-event-id]")).find(
        (element) =>
          element.dataset.eventId === targetEventId &&
          !element.closest('[data-fold-state="exiting"]'),
      );
      if (!target) return false;
      onBeforeJumpRef.current?.();
      const reducedMotion =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
      const behavior: ScrollBehavior = reducedMotion ? "auto" : "smooth";
      const scroller = viewportRef?.current ?? quote?.viewportRef?.current ?? null;
      if (scroller && scroller.contains(target)) {
        const targetRect = target.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        const offset = Math.round(scroller.clientHeight * 0.24);
        const top = Math.max(0, scroller.scrollTop + targetRect.top - scrollerRect.top - offset);
        if (typeof scroller.scrollTo === "function") {
          scroller.scrollTo({ top, behavior });
        } else {
          scroller.scrollTop = top;
        }
      } else if (typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ block: "center", behavior });
      }
      clearTimeout(highlightTimerRef.current);
      setHighlightedEventId(targetEventId);
      setJumpAnnouncement(referencePreviewCopy(locale).jumpedAnnouncement);
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = undefined;
        setHighlightedEventId((currentId) => (currentId === targetEventId ? null : currentId));
        setJumpAnnouncement("");
      }, REFERENCE_JUMP_HIGHLIGHT_MS);
      return true;
    },
    [locale, quote?.viewportRef, viewportRef],
  );

  const jumpToEvent = useCallback(
    (targetEventId: string) => {
      const processSegment = processSegmentByEventIdRef.current.get(targetEventId);
      if (processSegment) {
        const isOpen = openProcessesRef.current[processSegment.key] ?? processSegment.defaultOpen;
        if (!isOpen) {
          setOpenProcesses((prev) =>
            prev[processSegment.key] === true ? prev : { ...prev, [processSegment.key]: true },
          );
          setPendingJump({ eventId: targetEventId, nonce: ++jumpNonceRef.current });
          return;
        }
      }
      setPendingJump(null);
      executeJumpToMountedTarget(targetEventId);
    },
    [executeJumpToMountedTarget],
  );

  useEffect(() => {
    if (!pendingJump) return;
    executeJumpToMountedTarget(pendingJump.eventId);
    setPendingJump(null);
  }, [executeJumpToMountedTarget, pendingJump]);

  const referenceContext = useMemo<ReferencePreviewContextValue>(
    () => ({
      enabled: true,
      locale,
      currentSessionId: sessionId,
      candidates: quoteSourceCandidates,
      eventOrder: quoteSourceEventOrder,
      onJumpToEvent: jumpToEvent,
      onOpenSession,
      agentMark,
    }),
    [
      agentMark,
      jumpToEvent,
      locale,
      onOpenSession,
      quoteSourceCandidates,
      quoteSourceEventOrder,
      sessionId,
    ],
  );

  const firstMessage = current.messages[0];
  const lastMessages = resultMarker ? [...current.messages].reverse() : [];
  const resultMessage = resultMarker
    ? (lastMessages.find((message) =>
        message.events.some((event) => event.id === resultMarker.eventId),
      ) ??
      (resultMarker.turnId
        ? lastMessages.find((message) => message.turnId === resultMarker.turnId)
        : undefined))
    : undefined;
  const canFetchEarlier = hasEarlier && (canLoadEarlier ?? Boolean(onLoadEarlier));
  const compaction = useMemo(
    () =>
      projectTranscriptCompaction(current.messages, {
        hasEarlierPage: hasEarlier,
        canLoadEarlier: canFetchEarlier,
      }),
    [canFetchEarlier, current.messages, hasEarlier],
  );
  const firstBeforeLatestIndex =
    compaction.beforeLatestBoundaryMessageCount > 0
      ? current.messages.findIndex(
          (item, index) =>
            index < compaction.latestBoundaryMessageIndex && item.role !== "boundary",
        )
      : -1;
  const compactionWords = compaction.boundaryCount > 0 ? compactionVisibilityText(locale) : null;
  const earlierProcessKey =
    canFetchEarlier &&
    historyDetailTurnId &&
    firstMessage?.role === "assistant" &&
    firstMessage.turnId === historyDetailTurnId
      ? firstMessage.segments.find((segment) => segment.kind === "process" && segment.outcome)?.key
      : undefined;
  return (
    <ReferencePreviewProvider value={referenceContext}>
      <ReferenceJumpHighlightProvider highlightedEventId={highlightedEventId}>
        <div ref={transcriptRef} className="relative mx-auto flex w-full max-w-3xl flex-col gap-6">
          {jumpAnnouncement && (
            <span
              role="status"
              aria-live="polite"
              data-reference-jump-status="true"
              className="sr-only"
              data-quote-ignore="true"
            >
              {jumpAnnouncement}
            </span>
          )}
          {quote && (
            <TranscriptQuoteToolbar
              transcriptRef={transcriptRef}
              viewportRef={quote.viewportRef}
              layout={quote.layout}
              locale={locale}
              agentLabel={quote.agentLabel}
              canQuote={quote.canQuote}
              onQuote={quote.onQuote}
            />
          )}
          {canFetchEarlier && loadingEarlier && (
            <div
              role="status"
              aria-label={earlierLabel}
              className="pointer-events-none absolute inset-x-0 top-0 z-10"
            >
              <DelayedSpinner active className="mx-auto size-3.5 text-muted-foreground" />
            </div>
          )}
          {current.messages.map((message, index) => {
            const compactionPosition =
              compaction.latestBoundaryMessageIndex === -1 || message.role === "boundary"
                ? undefined
                : index < compaction.latestBoundaryMessageIndex
                  ? "before-latest"
                  : "after-latest";
            return (
              <Fragment key={message.id}>
                {index === firstBeforeLatestIndex && compactionWords && (
                  <p
                    data-compaction-before-latest-banner="true"
                    className="flex items-center gap-2 border-l-2 border-dashed border-amber-500/45 pl-3 text-[11.5px] font-medium dark:border-amber-400/40"
                  >
                    {compactionWords.beforeLatestBanner}
                  </p>
                )}
                <MessageBlock
                  message={message}
                  messageReceiptPhases={messageReceiptPhases}
                  recoverPending={[
                    ...(pendingMessagePreviews ?? []),
                    ...(pendingMessage ? [pendingMessage] : []),
                  ]}
                  labels={labels}
                  locale={locale}
                  imageLoader={imageLoader}
                  mediaLoader={mediaLoader}
                  openProcesses={openProcesses}
                  onToggleProcess={(key, open) =>
                    setOpenProcesses((value) => ({ ...value, [key]: !open }))
                  }
                  earlierProcessKey={earlierProcessKey}
                  loadEarlierDetails={onLoadEarlier && (() => onLoadEarlier(historyDetailTurnId))}
                  loadingEarlier={loadingEarlier}
                  agentMark={agentMark}
                  onOpenSession={onOpenSession}
                  reportPeers={teamReportPeers}
                  boundaryMeta={compaction.boundaryMeta}
                  compactionPosition={compactionPosition}
                />
                {resultMarker && resultMessage === message && (
                  <p
                    data-read-result={resultMarker.id}
                    className={resultMarker.hideLabel ? "sr-only" : "text-xs text-muted-foreground"}
                  >
                    {resultMarker.label}
                  </p>
                )}
              </Fragment>
            );
          })}
        </div>
      </ReferenceJumpHighlightProvider>
    </ReferencePreviewProvider>
  );
}
import { DelayedSpinner } from "./loading-feedback";
