import type { ConversationEvent } from "../../session-events";

const clipboardImagePath =
  /^(?:[a-z]:)?\/(?:[^/]+\/)*devin-pasted-images\/[^/]+\.(?:png|jpe?g|webp|gif)$/i;

/** Display Devin's leading clipboard annotations without treating a text path as an attachment. */
export function projectDevinClipboardImages(event: ConversationEvent): ConversationEvent {
  const { content } = event;
  if (event.kind !== "user-message" || !content?.startsWith("[Image ")) return event;

  const marker = /\[Image ([1-9]\d*): ([^\]\r\n]+)\][ \t]*(?:\r?\n(?=\[Image ))?/y;
  const labels: string[] = [];
  let end = 0;
  for (let match = marker.exec(content); match; match = marker.exec(content)) {
    if (!clipboardImagePath.test(match[2]!.replaceAll("\\", "/"))) return event;
    labels.push(`[Image ${match[1]}]`);
    end = marker.lastIndex;
  }
  if (!labels.length) return event;

  const remaining = content.slice(end);
  const separator = /^\r?\n\r?\n/.exec(remaining);
  if (!separator && remaining.trim()) return event;

  const caption = separator ? remaining.slice(separator[0].length) : "";
  // The existing gallery and attachment count cover messages with native image records.
  const text =
    labels.length === event.attachment_count
      ? caption
      : [labels.join(" "), caption].filter(Boolean).join("\n\n");
  return { ...event, content: text || null };
}
