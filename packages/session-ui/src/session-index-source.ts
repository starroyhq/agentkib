import type { ConversationEvent } from "@agentkib/web-client";
import { displayUserMessageText } from "./message-image-text";
import { sortWorkerReportEntries, workerReportEntriesOf } from "./worker-report-card";
import { workerReportBadgeAndTone, workerReportCopy } from "./worker-report-copy";

export type SessionIndexEntry = {
  id: string;
  anchorId: string;
  kind: "user" | "report";
  title: string;
  reply?: string;
};

type IndexMessage = {
  id: string;
  role: "assistant" | "user" | "report" | "boundary";
  events: readonly ConversationEvent[];
};

const previewLimit = 600;

function previewText(text: string) {
  // This is a bounded text excerpt. Parsing full Markdown here would repeat
  // the work of the transcript and run on every live update.
  return text
    .slice(0, 3 * previewLimit)
    .replace(/!?\[([^\]\n]{0,600})\]\([^\s)]+(?:\s+"[^"\n]*")?\)/g, "$1")
    .replace(/^\s*(?:`{3,}|~{3,})[^\n]*$/gm, "")
    .replace(/^\s*(?:(?:#{1,6}|>|[-*+] |\d+\. )\s*)+/gm, "")
    .replace(/(`+)([^`\n]+)\1/g, "$2")
    .replace(/(\*{1,3}|~~)(?=\S)([^\n]+?)\1/g, "$2")
    .replace(/(?<![\p{L}\p{N}_])(_{1,3})(?=\S)([^_\n]+?)\1(?![\p{L}\p{N}_])/gu, "$2")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, previewLimit);
}

function userHeading(events: IndexMessage["events"]) {
  for (const event of events) {
    if (event.kind !== "user-message") continue;
    const text = previewText(displayUserMessageText(event.content ?? "", event.images ?? []));
    if (text) return text;
  }
  return (
    events.find((event) => event.attachments?.[0]?.name)?.attachments?.[0]?.name ??
    events.find((event) => event.images?.[0]?.name)?.images?.[0]?.name ??
    ""
  );
}

function reportHeading(events: IndexMessage["events"], locale: string) {
  const { entries } = workerReportEntriesOf(events);
  const first = sortWorkerReportEntries(entries)[0]?.part;
  if (!first) return "";
  const label =
    entries.length === 1
      ? workerReportBadgeAndTone(first, locale).badge
      : workerReportCopy(locale).groupTitle(entries.length);
  return first.workerName + " · " + label;
}

export function sessionIndexAnchor(message: IndexMessage) {
  return message.role === "user" || message.role === "report" ? message.events[0]?.id : undefined;
}

export function projectSessionIndex(messages: readonly IndexMessage[], locale: string) {
  const entries: SessionIndexEntry[] = [];
  let current: SessionIndexEntry | undefined;
  for (const message of messages) {
    const anchorId = sessionIndexAnchor(message);
    if (anchorId) {
      const kind = message.role === "report" ? "report" : "user";
      current = {
        id: message.id,
        anchorId,
        kind,
        title:
          kind === "report" ? reportHeading(message.events, locale) : userHeading(message.events),
      };
      entries.push(current);
    } else if (current && message.role === "assistant") {
      for (const event of message.events) {
        if (current.reply && current.reply.length >= previewLimit) break;
        if (
          event.kind !== "agent-message" ||
          event.questionnaire ||
          event.cli_output ||
          event.claude_update_summary ||
          event.message_phase === "commentary"
        )
          continue;
        const excerpt = previewText(event.content ?? "");
        if (excerpt)
          current.reply = [current.reply, excerpt].filter(Boolean).join(" ").slice(0, previewLimit);
      }
    }
  }
  return entries;
}
