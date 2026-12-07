import {
  REMOTE_ERROR_CODES,
  REMOTE_PROJECT_AGENT_OVERVIEW_CONTRACT,
  type ProjectAgentNotice,
} from "@agentkib/runtime-protocol";
import type { EndpointResult, EndpointTool } from "../orchestration-endpoint";
import type { Lead, LeadRegistry } from "../orchestration-registry";

export type WorkerNotice = ProjectAgentNotice;

const MAX_NOTICE_LENGTH = REMOTE_PROJECT_AGENT_OVERVIEW_CONTRACT.notice.properties.text.maxLength;
const MAX_NOTICE_DURATION_MS = 24 * 60 * 60_000;
const NOTICE_HEADER = "Project Agent notice:\n";
const NOTICE_END = "\n\n";

export const MAX_WORKER_NOTICE_PREFIX =
  NOTICE_HEADER.length + MAX_NOTICE_LENGTH + NOTICE_END.length;

export const workerNoticeTool: EndpointTool = {
  name: "worker_notice",
  readOnly: false,
  description:
    "Set or replace this project's notice. Pass text and expiresAt (Unix epoch milliseconds, up to 24 hours from now), or pass text: null to clear it. The notice appears on the next task or follow-up sent to a Worker. It does not start a turn or take replies. Read the current notice in worker_list.",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: ["string", "null"], minLength: 1, maxLength: MAX_NOTICE_LENGTH },
      expiresAt: { type: "integer", minimum: 0 },
    },
    required: ["text"],
    additionalProperties: false,
  },
};

function readNoticeInput(input: Record<string, unknown>, now: number): WorkerNotice | null {
  const { text, expiresAt } = input;
  if (text === null && Object.keys(input).length === 1 && Object.hasOwn(input, "text")) return null;
  if (
    Object.keys(input).some((key) => key !== "text" && key !== "expiresAt") ||
    typeof text !== "string" ||
    !text.trim() ||
    text.length > MAX_NOTICE_LENGTH ||
    text.includes("\0") ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now ||
    expiresAt - now > MAX_NOTICE_DURATION_MS
  )
    throw new Error(REMOTE_ERROR_CODES.invalidInput);
  return { text: text.trim(), expiresAt };
}

export function applyWorkerNotice(
  host: { registry: LeadRegistry; delegationChanged: () => void },
  lead: Lead,
  input: Record<string, unknown>,
): EndpointResult {
  const notice = host.registry.update(lead.sessionId, (current) => {
    if (current.createdAt !== lead.createdAt) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
    if (current.paused || current.deviceId !== lead.deviceId)
      throw new Error(REMOTE_ERROR_CODES.delegationPaused);
    const next = readNoticeInput(input, Date.now());
    if (next) current.notice = next;
    else delete current.notice;
    return next;
  });
  host.delegationChanged();
  return { text: JSON.stringify({ accepted: true, notice }) };
}

export function workerNoticeView(notice: WorkerNotice | undefined): { notice?: WorkerNotice } {
  return notice && notice.expiresAt > Date.now()
    ? { notice: { text: notice.text, expiresAt: notice.expiresAt } }
    : {};
}

export function workerNoticePrefix(notice: WorkerNotice | undefined): string {
  const active = workerNoticeView(notice).notice;
  return active ? NOTICE_HEADER + active.text + NOTICE_END : "";
}
