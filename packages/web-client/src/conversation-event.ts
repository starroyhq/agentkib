import type {
  ConversationBlockIdentity,
  ConversationCompactionTrigger,
  ConversationEventKind,
  ConversationQuestionnaire,
  ConversationSentAttachment,
  ConversationToolDetail,
  ConversationTurnMeta,
  WorkerDispatchView,
  WorkerReportView,
} from "@agentkib/runtime-protocol";

export interface ConversationImage {
  id: string;
  mimeType?: string;
  name?: string;
}
export interface ConversationImageData {
  mimeType: string;
  base64: string;
}
export interface ConversationMediaData {
  mimeType: string;
  base64: string;
  start: number;
  end: number;
  total: number;
}
export interface ConversationEvent {
  id: string;
  /** Verified request UUID when a native user message has a different row ID.
   * Compatibility: Older hosts omit input correlation.
   */
  clientUserMessageId?: string;
  block_identity?: ConversationBlockIdentity | null;
  /** Native protocols without item identity may expose a temporary live overlay. */
  ephemeral?: boolean;
  kind: ConversationEventKind;
  turn_id?: string | null;
  message_phase?: "commentary" | "final_answer" | null;
  /** Completed Claude update that its native UI displays as a mid-turn summary. */
  claude_update_summary?: true;
  timestamp?: string;
  /** Present on compaction boundaries. Unknown means the native record did not report a trigger. */
  compaction_trigger?: ConversationCompactionTrigger;
  content?: string;
  tool_name?: string;
  tool_status?: string;
  duration_ms?: number | null;
  attachment_count: number;
  /** Original message images are read separately, never embedded in event pages. */
  images?: ConversationImage[];
  /** Sent attachments accompanying this user message. */
  attachments?: ConversationSentAttachment[];
  truncated: boolean;
  /** Absent on older hosts; clients then show the tool name and status. */
  tool?: ConversationToolDetail;
  /** Read-only history, independent of any live answer controls. */
  questionnaire?: ConversationQuestionnaire;
  /** Structured display fields for a recorded Worker report delivery. */
  worker_reports?: WorkerReportView;
  /** Compatibility: Older hosts omit the Worker dispatch projection. */
  worker_dispatch?: WorkerDispatchView;
  turn_meta?: ConversationTurnMeta;
  /**
   * Text the CLI wrote itself (a Claude Code local command's output, an API or failed-turn error
   * from Claude Code or Codex), shown with its line breaks and `<name>` placeholders as written.
   * Absent on older hosts.
   */
  cli_output?: boolean;
}
export interface ConversationEventPage {
  events: ConversationEvent[];
  next_cursor?: string;
  warnings: string[];
  /** Verified transcript generation, independent of the page's per-event identities. */
  block_source_scope?: string;
}
