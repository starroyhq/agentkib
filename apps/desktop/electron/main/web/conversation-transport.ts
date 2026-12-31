import { REMOTE_USER_TODO_CONTRACT } from "@agentkib/runtime-protocol";
import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_LEGACY_CODEX,
  REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT,
  REMOTE_RECEIPT_ROUTE,
  REMOTE_ROUTE,
  REMOTE_ROUTE_BASE,
  REMOTE_ROUTE_PREFIXES,
  REMOTE_ROUTE_SPECS,
  SESSION_MESSAGE_LIMITS,
  sessionMessageLimit,
  sessionRouteMessageLimit,
  type SessionStreamEvent,
} from "@agentkib/runtime-protocol";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { IncomingMessage, ServerResponse, type IncomingHttpHeaders } from "node:http";
import { gzipSync } from "node:zlib";
import { RuntimeRequestError } from "../runtime-host";
import { snapshotField } from "./catalog-stream";
import type { ConversationDispatchControl } from "./managed-websocket";
import { HttpError } from "./http-error";

const DEFAULT_JSON_BODY_BYTES = 64 * 1024;
const COMPRESSED_REPLY_MIN_BYTES = 16 * 1024;

/** Read only message-bearing routes above the ordinary HTTP JSON budget. */
export function conversationMessagePermission(
  path: string,
  legacyOperation: string | undefined,
  lan: boolean,
) {
  if (path === REMOTE_ROUTE.send) return "send";
  if (!lan && path === REMOTE_ROUTE.managedCreate) return "manage";
  if (
    !lan &&
    path === REMOTE_ROUTE.managedAction &&
    (legacyOperation === undefined ||
      ["steer", "queue-add", "queue-update"].includes(legacyOperation))
  )
    return "advancedControl";
}

export async function readConversationJson(
  req: ConversationRequest,
  res: ConversationResponse,
  options?: {
    path: string;
    legacyOperation?: string;
    authorize(): unknown;
  },
): Promise<Record<string, unknown>> {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json")
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.jsonRequired);
  const rejectSize = (): never => {
    if (req instanceof IncomingMessage) res.setHeader("Connection", "close");
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.bodyTooLarge);
  };
  const maximum = options ? SESSION_MESSAGE_LIMITS.requestBodyBytes : DEFAULT_JSON_BODY_BYTES;
  const declared = Number(req.headers["content-length"]);
  if (declared > maximum) rejectSize();
  if (declared > DEFAULT_JSON_BODY_BYTES) options?.authorize();
  const chunks: Buffer[] = [];
  let size = 0;
  // Returning early from the default Node iterator destroys the socket before a
  // structured 413 can be written.
  const stream = req instanceof IncomingMessage ? req.iterator({ destroyOnReturn: false }) : req;
  for await (const chunk of stream) {
    const previousSize = size;
    size += chunk.length;
    if (size > maximum) rejectSize();
    if (previousSize <= DEFAULT_JSON_BODY_BYTES && size > DEFAULT_JSON_BODY_BYTES)
      options?.authorize();
    chunks.push(Buffer.from(chunk));
  }
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || Array.isArray(value) || typeof value !== "object") throw 0;
  } catch {
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidJson);
  }
  if (size > DEFAULT_JSON_BODY_BYTES && options) {
    const { path, legacyOperation } = options;
    const operation = legacyOperation ?? value.operation;
    const text = path === REMOTE_ROUTE.managedCreate ? value.prompt : value.text;
    const carriesText =
      path !== REMOTE_ROUTE.managedAction ||
      operation === "steer" ||
      operation === "queue-add" ||
      operation === "queue-update";
    if (!carriesText || typeof text !== "string") rejectSize();
  }
  return value;
}

/** A provider may advertise a narrower budget for a native connection. */
export function liveMessageLimitBytes(live?: unknown): number {
  const limit = snapshotField(live, "messageTextLimitBytes");
  return sessionMessageLimit(
    SESSION_MESSAGE_LIMITS.bytes,
    typeof limit === "number"
      ? limit
      : sessionRouteMessageLimit(snapshotField(live, "executionMode")),
  );
}

/** State deltas can change execution mode without supplying the optional limit. */
export function projectMessageTextLimit(snapshot: Record<string, unknown>, reset = false) {
  if (snapshot.messageTextLimitBytes !== undefined) return snapshot;
  const limit = sessionRouteMessageLimit(snapshot.executionMode);
  if (limit === undefined && (!reset || typeof snapshot.executionMode !== "string"))
    return snapshot;
  return { ...snapshot, messageTextLimitBytes: limit ?? SESSION_MESSAGE_LIMITS.bytes };
}

export function projectConversationControlEvent(
  event: SessionStreamEvent,
  guard: { sendEnabled?: boolean; stopEnabled?: boolean },
): SessionStreamEvent {
  const guarded = Object.keys(guard).length > 0;
  if (event.type === "state") {
    const payload = projectMessageTextLimit(event.payload, true);
    return guarded || payload !== event.payload
      ? { ...event, payload: { ...payload, ...guard } }
      : event;
  }
  if (event.type !== "snapshot") return event;
  const live = event.payload.live;
  const snapshot = live && typeof live === "object" ? (live as Record<string, unknown>) : undefined;
  const projected = snapshot ? projectMessageTextLimit(snapshot) : undefined;
  return guarded || projected !== snapshot
    ? { ...event, payload: { ...event.payload, live: { ...projected, ...guard } } }
    : event;
}

export function unavailableLive(sessionId: string) {
  // A compatibility projection, with no values from the inaccessible session.
  return {
    sessionId,
    status: "unavailable",
    revision: 0,
    sendEnabled: false,
    stopEnabled: false,
    approvals: [],
    questions: [],
    reason: REMOTE_ERROR_CODES.workspaceNotAuthorized,
  };
}

export interface ConversationRequest extends AsyncIterable<Uint8Array> {
  headers: IncomingHttpHeaders;
  method?: string;
  url?: string;
}

/** Minimal response contract shared by HTTP and trusted desktop IPC. */
export interface ConversationResponse extends EventEmitter {
  statusCode: number;
  headersSent: boolean;
  writableEnded: boolean;
  destroyed: boolean;
  setHeader(name: string, value: string): unknown;
  writeHead(status: number, headers?: Record<string, string>): unknown;
  write(data: string): boolean;
  end(data?: string | Buffer): unknown;
  destroy(): unknown;
}

/**
 * `compress` 只由确认回复里没有凭据的调用方传入（目录）：同一回复里混有秘密和
 * 可控内容时，压缩后的长度会泄露秘密（BREACH），所以不对所有回复开压缩。
 * 只压缩真正的 HTTP 回复；桌面桥和 WebSocket 授权用的内存回复按 JSON 文本读取。
 */
export type PreparedConversationJson = {
  readonly json: string;
  readonly headers: Record<string, string>;
  readonly bytes: Buffer;
};

export function prepareConversationJson(
  res: ConversationResponse,
  data: unknown,
  compress: boolean,
  maxBytes = 4 * 1024 * 1024,
): PreparedConversationJson {
  const body = JSON.stringify(data);
  const bytes = Buffer.from(body);
  if (bytes.length > maxBytes) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.responseTooLarge);
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (compress && res instanceof ServerResponse && body.length >= COMPRESSED_REPLY_MIN_BYTES)
    return {
      json: body,
      headers: { ...headers, "Content-Encoding": "gzip", Vary: "Accept-Encoding" },
      bytes: gzipSync(bytes),
    };
  return { json: body, headers, bytes };
}

export function writeConversationJson(
  res: ConversationResponse,
  status: number,
  data: unknown,
  compress: boolean,
  maxBytes?: number,
) {
  const reply = prepareConversationJson(res, data, compress, maxBytes);
  res.writeHead(status, reply.headers);
  res.end(reply.bytes);
}

export function isReadDeliveryPath(path: string): boolean {
  if (path.includes("\\")) return false;
  // Match the same URL interpretation as the conversation router.
  const url = URL.parse(path.startsWith("/") ? path : `/${path}`, "http://local");
  if (!url || url.origin !== "http://local") return false;
  const name = relativeConversationPath(url.pathname);
  return (
    name === REMOTE_ROUTE.managedCapabilities ||
    name === REMOTE_ROUTE.codexCapabilities ||
    name === REMOTE_ROUTE.sessionMedia ||
    name === REMOTE_ROUTE.managedQueue ||
    name === REMOTE_ROUTE.codexQueue
  );
}

/** Freeze browser-visible inputs so durable replay never needs to reopen resources. */
export function managedActionInputHash(operation: string, body: Record<string, unknown>): string {
  const fields = [
    "sessionId",
    "expectedRevision",
    ...(operation === "queue-add" ? ["expectedQueueAppendScope"] : []),
    ...(operation === "send" || operation === "queue-add" ? ["expectedSendScope"] : []),
    ...(operation === "send" && body.expectedSendScope !== undefined ? ["allowQueue"] : []),
    "text",
    "attachmentIds",
    "resourceIds",
    "historyReferences",
    "turnId",
    "queuedSubmissionId",
    "queuedSubmissionIds",
    "name",
    "model",
    "effort",
    "permissionMode",
    "agentPreset",
    "mode",
    "serviceTierId",
    "policyId",
    "restoreDefaults",
    "objective",
    "intent",
    "tokenBudget",
    "handoffConfirmed",
  ];
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, item]) => [key, canonical(item)]),
          )
        : value;
  return createHash("sha256")
    .update(
      JSON.stringify(
        canonical({
          operation,
          ...Object.fromEntries(
            fields.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]),
          ),
        }),
      ),
    )
    .digest("hex");
}

export async function dispatchProjectAgentControl(
  dispatch: (params: Record<string, unknown>) => Promise<unknown>,
  params: Record<string, unknown>,
  control: ConversationDispatchControl,
): Promise<unknown> {
  if (params.operation !== REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT.assignOperation)
    return dispatch(params);
  control.dispatched = true;
  try {
    return await dispatch(params);
  } catch (error) {
    if (
      error instanceof RuntimeRequestError &&
      snapshotField(error.data, "controlOutcome") === REMOTE_CONTROL_OUTCOMES.notDispatched
    )
      control.dispatched = false;
    throw error;
  }
}

export function responseControlOutcome(control: ConversationDispatchControl) {
  if (!control.request) return {};
  return {
    controlOutcome:
      control.dispatched || control.priorUncertain
        ? REMOTE_CONTROL_OUTCOMES.unknown
        : REMOTE_CONTROL_OUTCOMES.notDispatched,
  };
}

export class LocalConversationResponse extends EventEmitter implements ConversationResponse {
  statusCode = 200;
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  body: unknown;
  setHeader(_name: string, _value: string) {}
  writeHead(status: number) {
    this.statusCode = status;
    this.headersSent = true;
  }
  write(_data: string): boolean {
    throw new Error("stream_requires_subscription");
  }
  end(data?: string | Buffer) {
    this.body = data ? JSON.parse(data.toString()) : undefined;
    this.finish();
  }
  endMedia(status: number, mimeType: string, bytes: ArrayBuffer) {
    this.writeHead(status);
    this.body = { mimeType, bytes };
    this.finish();
  }
  private finish() {
    this.writableEnded = true;
    this.emit("finish");
  }
  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
}

export function confirmedReadResultId(result: unknown): string | undefined {
  const read = snapshotField(result, "readState");
  const id = snapshotField(snapshotField(read, "latestResult"), "id");
  if (
    snapshotField(read, "status") === "read" &&
    snapshotField(read, "freshness") === "current" &&
    typeof id === "string"
  )
    return id;
}

export function correlatedControlOutcome(
  ack: unknown,
  requestId: string,
  sessionId: string,
  runtimeBootId: unknown,
) {
  if (
    typeof runtimeBootId !== "string" ||
    !runtimeBootId ||
    snapshotField(ack, "requestId") !== requestId ||
    snapshotField(ack, "sessionId") !== sessionId ||
    snapshotField(ack, "runtimeBootId") !== runtimeBootId
  )
    return undefined;
  const accepted = snapshotField(ack, "accepted");
  const outcome = snapshotField(ack, "controlOutcome");
  if (accepted === true && (outcome === undefined || outcome === "accepted")) return "accepted";
  if (accepted === false && outcome === REMOTE_CONTROL_OUTCOMES.notDispatched)
    return REMOTE_CONTROL_OUTCOMES.notDispatched;
  return undefined;
}

export function relativeConversationPath(pathname: string): string {
  return pathname.startsWith(`${REMOTE_ROUTE_BASE}/`)
    ? pathname.slice(REMOTE_ROUTE_BASE.length)
    : pathname;
}

export function isConversationReceiptPath(pathname: string): boolean {
  const prefix = REMOTE_ROUTE_PREFIXES.requests;
  return (
    pathname.startsWith(prefix) && /^[A-Za-z0-9_-]{1,128}$/.test(pathname.slice(prefix.length))
  );
}

export function codexPostOperation(pathname: string): string | undefined {
  const { prefix, postOperations } = REMOTE_LEGACY_CODEX;
  if (!pathname.startsWith(prefix)) return;
  const operation = pathname.slice(prefix.length);
  if (postOperations.includes(operation)) return operation;
}

export function isLegacyCodexPostPath(pathname: string): boolean {
  return codexPostOperation(pathname) !== undefined;
}

function routeSpec(method: string | undefined, path: string) {
  if (method !== "GET" && method !== "POST") return undefined;
  const routes = REMOTE_ROUTE_SPECS[method];
  return Object.hasOwn(routes, path) ? routes[path] : undefined;
}

export function lanPreflightAllowed(method: string | undefined, path: string): boolean {
  const receiptPrefix = REMOTE_ROUTE_PREFIXES.requests;
  // Receipt IDs are dynamic. LAN clients also need to recover ambiguous control outcomes.
  return (
    routeSpec(method, path)?.lan === true ||
    (REMOTE_RECEIPT_ROUTE.lan &&
      method === REMOTE_RECEIPT_ROUTE.method &&
      path.startsWith(receiptPrefix) &&
      path.length > receiptPrefix.length &&
      !path.includes("/", receiptPrefix.length))
  );
}

export function isProjectAgentAssignmentControl(
  method: string | undefined,
  path: string,
  operation: unknown,
): boolean {
  return (
    method === "POST" &&
    path === REMOTE_ROUTE.managedProjectAgent &&
    operation === REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT.assignOperation
  );
}

export function isControlRequest(
  method: string | undefined,
  path: string,
  operation?: string | null,
): boolean {
  if (isProjectAgentAssignmentControl(method, path, operation) || routeSpec(method, path)?.control)
    return true;
  // The remaining legacy POSTs are control requests. Inspect is a read-only probe.
  return (
    method === "POST" &&
    path.startsWith(REMOTE_LEGACY_CODEX.prefix) &&
    path !== REMOTE_LEGACY_CODEX.nonControlPath
  );
}

/** Only bounded history reads can be cancelled through the trusted desktop bridge. */
export function isHistoryReadConversationPath(path: string): boolean {
  if (path.includes("\\")) return false;
  if (!path.startsWith("/")) path = `/${path}`;
  const url = new URL(path, "http://local");
  if (url.origin !== "http://local" || url.search || url.hash) return false;
  const name = relativeConversationPath(url.pathname);
  return [
    REMOTE_ROUTE.historySearch,
    REMOTE_ROUTE.historyLocate,
    REMOTE_ROUTE.historyReferences,
    REMOTE_ROUTE.historyStatus,
  ].some((route) => route === name);
}

// This is a closed application API, never an arbitrary Runtime or HTTP proxy.
export function isConversationPath(path: string, post: boolean) {
  if (!path.startsWith("/") || path.includes("\\")) return false;
  const url = new URL(path, "http://local");
  if (url.origin !== "http://local") return false;
  const name = relativeConversationPath(url.pathname);
  if (name === REMOTE_USER_TODO_CONTRACT.path || name === REMOTE_ROUTE.sendWhileRunningPreference)
    return true;
  return post
    ? [
        REMOTE_ROUTE.pushPolicy,
        REMOTE_ROUTE.approvalRulesRevoke,
        REMOTE_ROUTE.readState,
        REMOTE_ROUTE.sessionPin,
        REMOTE_ROUTE.historySearch,
        REMOTE_ROUTE.historyLocate,
        REMOTE_ROUTE.historyReferences,
        REMOTE_ROUTE.historyConfigure,
        REMOTE_ROUTE.historyClear,
        REMOTE_ROUTE.historyRebuild,
        REMOTE_ROUTE.send,
        REMOTE_ROUTE.stop,
        REMOTE_ROUTE.devinTerminal,
        REMOTE_ROUTE.approve,
        REMOTE_ROUTE.answer,
        REMOTE_ROUTE.abandonRequest,
        REMOTE_ROUTE.artifactTickets,
        REMOTE_ROUTE.attachments,
        REMOTE_ROUTE.attachmentsDelete,
        REMOTE_ROUTE.managedCreate,
        REMOTE_ROUTE.managedRelease,
        REMOTE_ROUTE.managedReconcile,
        REMOTE_ROUTE.managedAction,
        REMOTE_ROUTE.managedSettingsPrepare,
      ].some((route) => route === name) || isLegacyCodexPostPath(name)
    : [
        REMOTE_ROUTE.pushPolicy,
        REMOTE_ROUTE.pushActivity,
        REMOTE_ROUTE.approvalAudit,
        REMOTE_ROUTE.approvalRules,
        REMOTE_ROUTE.readState,
        REMOTE_ROUTE.historyStatus,
        REMOTE_ROUTE.access,
        REMOTE_ROUTE.info,
        REMOTE_ROUTE.catalog,
        REMOTE_ROUTE.events,
        REMOTE_ROUTE.subagentEvents,
        REMOTE_ROUTE.sessionImages,
        REMOTE_ROUTE.sessionMedia,
        REMOTE_ROUTE.live,
        REMOTE_ROUTE.attachments,
        REMOTE_ROUTE.codexCapabilities,
        REMOTE_ROUTE.codexQueue,
        REMOTE_ROUTE.codexSessionSettings,
        REMOTE_ROUTE.codexGoals,
        REMOTE_ROUTE.codexContextOptions,
        REMOTE_ROUTE.managedOptions,
        REMOTE_ROUTE.managedCapabilities,
        REMOTE_ROUTE.managedInspect,
        REMOTE_ROUTE.managedContext,
        REMOTE_ROUTE.managedResumeCommand,
        REMOTE_ROUTE.managedSettings,
        REMOTE_ROUTE.managedQueue,
        REMOTE_ROUTE.managedGoals,
        REMOTE_ROUTE.managedResources,
        REMOTE_ROUTE.filesWorkspaces,
        REMOTE_ROUTE.filesList,
        REMOTE_ROUTE.filesText,
        REMOTE_ROUTE.artifacts,
        REMOTE_ROUTE.artifactsResolve,
        REMOTE_ROUTE.diff,
      ].some((route) => route === name) || isConversationReceiptPath(name);
}
