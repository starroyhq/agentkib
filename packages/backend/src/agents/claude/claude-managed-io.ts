import { isUtf8 } from "node:buffer";
import {
  parseClaudeSlashCommand,
  SESSION_MESSAGE_LIMITS,
  type ConversationBlockIdentity,
} from "@agentkib/runtime-protocol";
import { truncateUtf8 } from "../../session-event-values";
import { isAutoContinueText } from "../../usage-limit";

export type JsonObject = Record<string, any>;

export const MAX_TEXT = 4 * 1024 * 1024;
export const MAX_LINE = 6 * MAX_TEXT + 1024 * 1024;

export const object = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function* todoWriteSteps(todos: unknown[]) {
  for (const todo of todos) {
    const record = todo && typeof todo === "object" ? (todo as Record<string, unknown>) : undefined;
    yield { text: record?.content, status: record?.status };
  }
}

export type FinalizedClaudeTextBlock = {
  index: number;
  temporaryId: string;
  id: string;
  text: string;
};

export function claudeSubmittedUserItem(id: string, item?: Record<string, unknown>) {
  const content = item?.content;
  // CLI history supplies authoritative slash invocation IDs and system continuations.
  if (
    !item ||
    typeof content !== "string" ||
    parseClaudeSlashCommand(content) ||
    isAutoContinueText(content)
  )
    return;
  return {
    id,
    kind: "user-message" as const,
    turn_id: id,
    timestamp: null,
    tool_name: null,
    tool_status: null,
    duration_ms: null,
    attachment_count: Number(item.attachment_count),
    ...truncateUtf8(content),
  };
}

export function claudeAssistantSnapshot(
  blocks: readonly FinalizedClaudeTextBlock[],
  tools: readonly { index: number; item: Record<string, unknown> }[],
  turnId: string,
  cliOutput: { cli_output?: true },
  identityForText: (index: number) => ConversationBlockIdentity | undefined,
): Record<string, unknown> {
  const ordered = [
    ...blocks.map((block) => {
      const clipped = truncateUtf8(block.text);
      const identity = identityForText(block.index);
      return {
        index: block.index,
        previousId: block.temporaryId,
        item: {
          id: block.id,
          kind: "agent-message",
          turn_id: turnId,
          content: clipped.content,
          attachment_count: 0,
          truncated: clipped.truncated,
          ephemeral: false,
          ...(identity && { block_identity: identity }),
          ...cliOutput,
        } satisfies Record<string, unknown>,
      };
    }),
    ...tools.map(({ index, item }) => ({ index, previousId: "", item })),
  ].sort((left, right) => left.index - right.index);
  return {
    items: ordered.map(({ item }) => item),
    replaceItemIds: ordered.flatMap(({ previousId, item }) =>
      previousId ? [previousId, String(item.id)] : [String(item.id)],
    ),
    completeItems: false,
  };
}

export function finalizeClaudeTextBlocks(
  frame: JsonObject,
  nativeId: string,
  stream: {
    messageId: string | undefined;
    activeIndex: number;
    blocks: Map<number, { id: string; text: string }>;
  },
  verifiedIndex?: number,
): FinalizedClaudeTextBlock[] {
  const messageId: unknown = frame.message?.id;
  const blocks: readonly unknown[] = frame.message.content;
  const hasMessageIds = !!stream.messageId && typeof messageId === "string" && !!messageId;
  const sameMessage = hasMessageIds && stream.messageId === messageId;
  // Claude Code emits a singleton assistant frame before the streamed block's stop event.
  // Its local index is always zero, even when thinking or tools precede the text in the API.
  const singleton = sameMessage && blocks.length === 1;
  return blocks.flatMap((block, index) => {
    if (!object(block) || block.type !== "text") return [];
    if (typeof block.text !== "string") throw new Error("invalid Claude text");

    const previewIndex = verifiedIndex ?? (singleton ? stream.activeIndex : index);
    const preview = !hasMessageIds || sameMessage ? stream.blocks.get(previewIndex) : undefined;
    const matches =
      preview && (verifiedIndex !== undefined || !singleton || block.text.startsWith(preview.text));
    if (matches) stream.blocks.delete(previewIndex);
    return [
      {
        index,
        temporaryId: matches ? preview.id : "",
        id: index === 0 ? nativeId : `${nativeId}:text:${index}`,
        text: block.text,
      },
    ];
  });
}

export function parseClaudeFrame(line: string | Buffer): JsonObject {
  const bytes = Buffer.isBuffer(line) ? line : Buffer.from(line);
  if (bytes.length > MAX_LINE) throw new Error("Claude frame exceeds 25 MiB");
  if (!isUtf8(bytes)) throw new Error("malformed Claude stream JSON");
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  if (!object(value)) throw new Error("malformed Claude stream JSON");
  return value;
}

export function validateClaudeContent(content: unknown): void {
  if (typeof content === "string") {
    if (!content.trim() || Buffer.byteLength(content) > SESSION_MESSAGE_LIMITS.bytes)
      throw new Error("invalid Claude text");
    return;
  }
  if (!Array.isArray(content) || content.length === 0 || content.length > 32)
    throw new Error("invalid Claude input blocks");
  let textBytes = 0;
  let imageBytes = 0;
  for (const block of content) {
    if (!object(block)) throw new Error("unsupported Claude input block");
    if (block.type === "text") {
      if (Object.keys(block).length !== 2 || typeof block.text !== "string" || !block.text.trim())
        throw new Error("invalid Claude text block");
      textBytes += Buffer.byteLength(block.text);
      continue;
    }
    if (block.type !== "image" || Object.keys(block).length !== 2 || !object(block.source))
      throw new Error("unsupported Claude input block");
    const { type, media_type: mediaType, data } = block.source;
    if (Object.keys(block.source).length !== 3 || type !== "base64" || typeof data !== "string")
      throw new Error("invalid Claude image source");
    if (data.length > Math.ceil((4 * 1024 * 1024) / 3) * 4)
      throw new Error("Claude image exceeds 4 MiB");
    const bytes = Buffer.from(data, "base64");
    if (!bytes.length || bytes.length > 4 * 1024 * 1024)
      throw new Error("Claude image exceeds 4 MiB");
    if (bytes.toString("base64") !== data) throw new Error("invalid Claude image data");
    const valid =
      (mediaType === "image/png" &&
        bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
      (mediaType === "image/jpeg" && bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) ||
      (mediaType === "image/gif" &&
        ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString())) ||
      (mediaType === "image/webp" &&
        bytes.subarray(0, 4).toString() === "RIFF" &&
        bytes.subarray(8, 12).toString() === "WEBP");
    if (!valid) throw new Error("Claude image format mismatch");
    imageBytes += bytes.length;
  }
  if (textBytes > SESSION_MESSAGE_LIMITS.bytes) throw new Error("invalid Claude text");
  if (imageBytes > 12 * 1024 * 1024) throw new Error("Claude images exceed 12 MiB");
}
