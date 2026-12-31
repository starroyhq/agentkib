import { randomUUID } from "node:crypto";
import { ServerResponse } from "node:http";
import { setTimeout } from "node:timers/promises";
import {
  assertReadDeliverySource,
  handoffReadDeliveries,
  matchesReadDeliveryTarget,
  type PreparedReadDelivery,
  readDeliveryBinding,
  readDeliveryDeleteAvailable,
  readDeliveryDeleteProof,
  readDeliveryResultMatchesSession,
  readDeliveryTarget,
  READ_DELIVERY_CANCEL,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  type ReadDeliveryCandidate,
  type ReadDeliveryReply,
  type ReadDeliveryRole,
  type ReadDeliveryTarget,
} from "@agentkib/backend/read-delivery-ipc";
import {
  cancelReadDelivery,
  ReadDeliveryError,
  type ReadDeliveryTicket,
} from "@agentkib/backend/read-delivery-coordination";
import {
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  type SessionScopeClaim,
  sessionProviderDeclaration,
} from "@agentkib/runtime-protocol";
import { pairedControlIngress } from "./relay/forwarding";
import { RuntimeRequestError, type RuntimeHost } from "../runtime-host";
import {
  LocalConversationResponse,
  prepareConversationJson,
  type ConversationResponse,
  type PreparedConversationJson,
} from "./conversation-transport";
import { HttpError, HttpReadRefusal } from "./http-error";
import { scopedRpcRefusal } from "./session-read-exit";
import { mapScopeFailure } from "./session-read-routes";
import { protectedReadRefusal, witnessedReadRefusal } from "./read-request-errors";
import { waitForSessionRequest } from "./catalog-read";
import { requestSessionThroughHost } from "./claude-dispatch";
import { snapshotField } from "./catalog-stream";
import { shadowCurrentDecision } from "./session-scope-shadow-http";
import { classifyProtectedDelivery } from "./protected-delivery-admission";
import { proveReadProjection } from "./read-delivery-projection";
import type { WebAccessService } from "./service";
import type { HostSessionRequest } from "./service-types";

export type ReadDeliveryConnection = {
  current(): boolean;
  request<T>(method: string, params: unknown): Promise<T>;
};

export type DesktopReadDelivery = {
  readonly dataDir: string;
  connect(): ReadDeliveryConnection;
};

export type ReadDeliveryDestination = {
  readonly scope: readonly string[];
  authorize(): void;
};

export type RefreshReadDelivery = (error: unknown) => Promise<boolean>;

type StagedRead = {
  refresh?: RefreshReadDelivery;
  complete?: () => void;
  response?: { status: number; reply: PreparedConversationJson };
  project(status: number, reply: PreparedConversationJson): void;
  deliver<T>(destination: ReadDeliveryDestination, bytes: Uint8Array, send: () => T): Promise<T>;
  close(): void;
};

const stagedReads = new WeakMap<ConversationResponse, StagedRead>();

const refusalAuthorizations = new WeakMap<ConversationResponse, () => void>();
const startedHandoffs = new WeakSet<ConversationResponse>();

export function bindReadRefusal(res: ConversationResponse, authorize: () => void): void {
  refusalAuthorizations.set(res, authorize);
}

export function hasReadRefusal(res: ConversationResponse): boolean {
  return refusalAuthorizations.has(res);
}

export function currentReadRefusal(res: ConversationResponse, error: unknown): unknown {
  try {
    refusalAuthorizations.get(res)?.();
    return error;
  } catch (authorization) {
    return mapScopeFailure(authorization);
  }
}

export function readHandoffStarted(res: ConversationResponse): boolean {
  return startedHandoffs.has(res);
}

export function handoffReadOnce<T>(res: ConversationResponse, send: () => T): T {
  if (readHandoffStarted(res)) throw unavailable();
  startedHandoffs.add(res);
  try {
    return send();
  } catch (error) {
    res.destroy();
    throw error;
  }
}

export function sessionRequiresReadDelivery(agent: string): boolean {
  return sessionProviderDeclaration(agent)?.connection?.kind === "native-app";
}

function unavailable() {
  return HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionUnavailable);
}

export function assertReadResultSession(result: unknown, sessionId: string, scoped = false) {
  if (!readDeliveryResultMatchesSession(result, sessionId, scoped)) throw unavailable();
  return result;
}

function assertReadEvidenceValue(result: unknown, target: ReadDeliveryTarget, scoped: boolean) {
  const value = scoped ? snapshotField(result, "result") : result;
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw unavailable();
  if (target.operation === "queue-list" && !Array.isArray(snapshotField(value, "data")))
    throw unavailable();
  return value;
}

export function desktopReadDelivery(
  dataDir: string,
  host: RuntimeHost,
  generation: () => object | undefined,
): DesktopReadDelivery {
  return {
    dataDir,
    connect() {
      const selected = generation();
      const current = () => selected !== undefined && generation() === selected;
      return {
        current,
        request<T>(method: string, params: unknown) {
          if (!current()) return Promise.reject(unavailable());
          return host.request<T>(method, params);
        },
      };
    },
  };
}

type InitialReadPlan = Readonly<{
  sessionId: string;
  role: ReadDeliveryRole;
  workspaceId?: string;
  requireStandaloneDelete?: boolean;
}>;

export function observeReadDelivery(svc: WebAccessService, plan: InitialReadPlan) {
  return svc.options.readDelivery && new SessionReadDelivery(svc.options.readDelivery, plan);
}

export async function readFromSession(
  svc: WebAccessService,
  params: Record<string, unknown> & { sessionId: string },
  delivery: SessionReadDelivery | undefined,
  scope?: SessionScopeClaim,
  required = false,
) {
  const request = svc.options.sessionRequest;
  try {
    if (delivery && !request && (required || delivery.needsStandaloneDelete())) throw unavailable();
    if (!delivery || !request)
      return assertReadResultSession(
        await svc.runtime(params, undefined, scope),
        params.sessionId,
        !!scope,
      );
    return await waitForSessionRequest(
      requestSessionThroughHost(
        (input) => delivery.read(input, () => request(input), required),
        svc.negotiateQueueAttachments(params),
        { scope, restrictCodexNativePolicy: false },
      ),
      snapshotField(params, "operation"),
    );
  } catch (error) {
    const refusal = (delivery && request ? protectedReadRefusal : witnessedReadRefusal)(error);
    if (refusal instanceof HttpReadRefusal) throw refusal;
    throw (scope ? scopedRpcRefusal(error) : undefined) ?? refusal ?? error;
  }
}

export class SessionReadDelivery {
  private readonly connection: ReadDeliveryConnection;
  private readonly expected: Set<ReadDeliveryRole>;
  private readonly requested = new Set<ReadDeliveryRole>();
  private readonly candidates = new Map<
    ReadDeliveryRole,
    { candidate: ReadDeliveryCandidate; target: ReadDeliveryTarget; value: object }
  >();
  private sealed = false;
  private closed = false;

  constructor(
    private readonly transport: DesktopReadDelivery,
    private readonly plan: InitialReadPlan,
  ) {
    this.connection = transport.connect();
    this.expected = new Set([plan.role]);
  }

  needsStandaloneDelete(): boolean {
    return this.plan.requireStandaloneDelete === true;
  }

  expectOwnerWait() {
    if (
      this.closed ||
      this.sealed ||
      this.plan.role !== "capabilities" ||
      !this.candidates.has("capabilities") ||
      this.expected.has("owner-wait")
    ) {
      this.close();
      throw unavailable();
    }
    this.expected.add("owner-wait");
  }

  async read(
    input: HostSessionRequest,
    readWithoutDelivery: () => Promise<unknown>,
    required: boolean,
  ): Promise<unknown> {
    if (this.closed || this.sealed || !this.connection.current()) throw unavailable();
    const payload = {
      ...input,
      deliveryRequestId: randomUUID(),
      ...(input.host.request.operation === "capabilities" && {
        deleteProtection: this.plan.requireStandaloneDelete ? "same-ticket-v1" : "not-required-v1",
      }),
    };
    const target = readDeliveryTarget(payload);
    if (
      !target ||
      target.sessionId !== this.plan.sessionId ||
      !this.expected.has(target.role) ||
      this.requested.has(target.role)
    ) {
      this.close();
      throw unavailable();
    }
    this.requested.add(target.role);

    let ownedCandidate: ReadDeliveryCandidate | undefined;
    try {
      const reply = await this.connection.request<ReadDeliveryReply<unknown>>(
        READ_DELIVERY_READ,
        payload,
      );
      const candidate = reply?.candidate;
      if (candidate) {
        // A response for another request is not ours to cancel.
        if (
          !matchesReadDeliveryTarget(candidate.target, target) ||
          typeof candidate.id !== "string" ||
          !candidate.id ||
          typeof candidate.instance !== "string" ||
          !candidate.instance
        )
          throw unavailable();
        ownedCandidate = candidate;
      }
      if (
        this.closed ||
        this.sealed ||
        !this.connection.current() ||
        !reply ||
        !Object.hasOwn(reply, "result") ||
        !matchesReadDeliveryTarget(reply.target, target) ||
        (required && !candidate)
      )
        throw unavailable();

      const result = assertReadResultSession(reply.result, target.sessionId, !!input.host.scope);
      if (candidate) {
        const value = assertReadEvidenceValue(result, target, !!input.host.scope);
        const needsDeleteProof =
          target.deleteProtection === "same-ticket-v1" && readDeliveryDeleteAvailable(value);
        const deleteProof = readDeliveryDeleteProof(candidate.deleteProof, candidate.id);
        if (needsDeleteProof ? !deleteProof : candidate.deleteProof !== undefined)
          throw unavailable();
        for (const entry of this.candidates.values())
          if (
            entry.candidate.id === candidate.id ||
            entry.candidate.instance !== candidate.instance
          )
            throw unavailable();
        if (candidate.source?.kind === "owner-wait-empty") {
          const rows = snapshotField(value, "data");
          if (!Array.isArray(rows) || rows.length !== 0) throw unavailable();
        }
        this.candidates.set(target.role, {
          candidate: { ...candidate, deleteProof },
          target,
          // Keep the observed queue header even if a later projection edits its input.
          value: target.role === "queue" ? { ...value } : value,
        });
        ownedCandidate = undefined;
      }
      return result;
    } catch (error) {
      // Compatibility: Older runtimes do not implement the private read method.
      // This result has no proof and cannot be emitted by a protected route.
      if (
        error instanceof RuntimeRequestError &&
        error.code === REMOTE_ERROR_CONTRACT.rpcMethodNotFound.ipc.rpcCode
      ) {
        if (!required && target.deleteProtection !== "same-ticket-v1")
          return assertReadResultSession(
            await readWithoutDelivery(),
            target.sessionId,
            !!input.host.scope,
          );
        this.close();
        throw unavailable();
      }
      this.close();
      throw error;
    } finally {
      if (ownedCandidate) this.cancel(ownedCandidate);
    }
  }

  assertProtected() {
    if (
      this.closed ||
      this.candidates.size !== this.expected.size ||
      [...this.expected].some((role) => !this.candidates.has(role))
    )
      throw unavailable();
  }

  standaloneDeleteAllowed(sessionId: string, workspaceId: string): boolean {
    const cap = this.candidates.get("capabilities");
    if (
      !cap ||
      cap.target.deleteProtection !== "same-ticket-v1" ||
      cap.target.sessionId !== sessionId ||
      cap.candidate.source?.workspaceId !== workspaceId ||
      !cap.candidate.deleteProof
    )
      throw unavailable();
    return cap.candidate.deleteProof.decision === "independent";
  }

  private cancel(candidate: ReadDeliveryCandidate) {
    if (this.connection.current())
      void this.connection
        .request(READ_DELIVERY_CANCEL, { candidate: candidate.id })
        .catch(() => {});
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const { candidate } of this.candidates.values()) this.cancel(candidate);
  }

  stage(
    res: ConversationResponse,
    authorize: () => void,
    refresh?: RefreshReadDelivery,
    workspaceId = this.plan.workspaceId,
    requireStandaloneDelete = false,
  ): boolean {
    if (!this.candidates.size) return false;
    if (this.sealed) throw unavailable();
    this.assertProtected();
    if (workspaceId === undefined) throw unavailable();
    this.sealed = true;
    const candidates = [...this.expected].map((role) => {
      const read = this.candidates.get(role);
      if (!read) throw unavailable();
      return read;
    });
    const primary = candidates[0];
    const deleteProofRequired =
      requireStandaloneDelete && readDeliveryDeleteAvailable(primary.value);
    if (
      deleteProofRequired &&
      (primary.target.deleteProtection !== "same-ticket-v1" || !primary.candidate.deleteProof)
    )
      throw unavailable();
    let projection: ReturnType<typeof proveReadProjection> | undefined;
    stagedReads.set(res, {
      refresh,
      project(status, reply) {
        if (projection || status !== 200) throw unavailable();
        projection = proveReadProjection(
          JSON.parse(reply.json),
          primary.value,
          primary.candidate.source,
          primary.target,
          deleteProofRequired ? primary.candidate.deleteProof : undefined,
        );
        if (!projection.disclosureSafe)
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestFailed);
        if (!projection.projectionConsistent) throw unavailable();
        this.response = {
          status,
          reply: {
            json: reply.json,
            headers: { ...reply.headers },
            bytes: Buffer.from(reply.bytes),
          },
        };
      },
      deliver: async (destination, bytes, send) => {
        if (!projection) throw unavailable();
        const projected = projection;
        const verify = () => {
          destination.authorize();
          try {
            authorize();
          } catch (error) {
            throw mapScopeFailure(error);
          }
          if (this.closed || !this.connection.current() || res.destroyed) throw unavailable();
          return true;
        };
        const prepared: PreparedReadDelivery[] = [];
        const checkSources = () => {
          for (const { candidate, target } of candidates)
            assertReadDeliverySource(candidate.source, target, workspaceId);
        };
        const expectedBindings = candidates.map(({ candidate, target }) =>
          readDeliveryBinding(
            [
              ...destination.scope,
              target.requestId,
              target.operation,
              target.role,
              target.sessionId,
              candidate.id,
              target.deleteProtection ?? "",
              candidate.deleteProof?.decision ?? "",
            ],
            bytes,
          ),
        );
        let handingOff = false;
        try {
          verify();
          for (const [index, { candidate, target }] of candidates.entries()) {
            verify();
            checkSources();
            const binding = expectedBindings[index];
            const ticket = await this.connection.request<ReadDeliveryTicket>(
              READ_DELIVERY_PREPARE,
              {
                candidate: candidate.id,
                target,
                binding,
                ...(candidate.deleteProof && { deleteProof: candidate.deleteProof }),
              },
            );
            prepared.push({ ticket, binding, candidate });
          }
          for (let attempt = 0; ; attempt++) {
            try {
              return handoffReadDeliveries(this.transport.dataDir, prepared, verify, () => {
                // The lock holder has just rechecked every physical source. This layer
                // ties those same sources to the scope selected by the original reader.
                const sourcesVerified = candidates.every(
                  ({ candidate }) => candidate.source?.workspaceId === workspaceId,
                );
                const requestMatches =
                  this.requested.size === this.expected.size &&
                  candidates.every(({ candidate, target }) =>
                    matchesReadDeliveryTarget(candidate.target, target),
                  );
                const deliveryBound =
                  prepared.length === candidates.length &&
                  prepared.every(({ binding }, index) => binding === expectedBindings[index]);
                const kind = classifyProtectedDelivery({
                  operation: primary.target.operation,
                  evidence: {
                    authorized: verify(),
                    requestMatches,
                    generationCurrent: this.connection.current() && !this.closed,
                    sourcesVerified,
                    projectionConsistent: projected.projectionConsistent,
                    disclosureSafe: projected.disclosureSafe,
                    deliveryBound,
                  },
                  wholeReadRefused: this.closed,
                  claims: projected.claims,
                });
                if (!kind) throw unavailable();
                handingOff = true;
                return handoffReadOnce(res, send);
              });
            } catch (error) {
              if (
                handingOff ||
                !(error instanceof ReadDeliveryError) ||
                error.reason !== "busy" ||
                attempt >= 2
              )
                throw error;
              await setTimeout(10 * (attempt + 1));
            }
          }
        } catch (error) {
          if (handingOff) throw error;
          // A concurrent revocation takes precedence over the state of the old source.
          verify();
          const refusal = protectedReadRefusal(error);
          if (
            refusal &&
            (refusal instanceof HttpReadRefusal ||
              refusal.code !== REMOTE_ERROR_CODES.sessionUnavailable)
          )
            throw refusal;
          try {
            checkSources();
          } catch (sourceError) {
            throw protectedReadRefusal(sourceError) ?? unavailable();
          }
          throw refusal ?? unavailable();
        } finally {
          if (!handingOff)
            for (const { ticket, candidate, binding } of prepared)
              try {
                cancelReadDelivery(this.transport.dataDir, candidate.instance, ticket, binding);
              } catch {
                // Invalid, contended and abandoned tickets expire at their original deadline.
              }
        }
      },
      close: () => this.close(),
    });
    return true;
  }
}

export function discardStagedRead(res: ConversationResponse) {
  const read = stagedReads.get(res);
  stagedReads.delete(res);
  read?.close();
}

/** The caller supplies the final IPC reply or WebSocket frame, including its original destination. */
export async function deliverStagedRead<T>(
  res: ConversationResponse,
  destination: ReadDeliveryDestination,
  bytes: Uint8Array,
  send: () => T,
): Promise<T> {
  const read = stagedReads.get(res);
  if (!read?.response) throw unavailable();
  try {
    const delivered = await read.deliver(destination, bytes, send);
    read.complete?.();
    return delivered;
  } finally {
    discardStagedRead(res);
  }
}

export function bindStagedReadProjection(
  res: ConversationResponse,
  status: number,
  reply: PreparedConversationJson,
): void {
  const read = stagedReads.get(res);
  if (!read) throw unavailable();
  read.project(status, reply);
}

export function stagedReadResponse(res: LocalConversationResponse) {
  const response = stagedReads.get(res)?.response;
  if (!response) throw unavailable();
  return { status: response.status, body: JSON.parse(response.reply.json) as unknown };
}

export function stagedReadRefresh(res: ConversationResponse): RefreshReadDelivery | undefined {
  return stagedReads.get(res)?.refresh;
}

export function hasStagedRead(res: ConversationResponse): boolean {
  return stagedReads.has(res);
}

export async function sendStagedHttpRead(res: ServerResponse) {
  const prepared = stagedReads.get(res)?.response;
  if (!prepared) throw unavailable();
  const { status, reply } = prepared;
  const ingress = pairedControlIngress(res.req);
  const previous = Object.fromEntries(
    Object.entries(res.getHeaders()).map(([name, value]) => [
      name,
      Array.isArray(value) ? [...value] : value,
    ]),
  );
  const previousHeaders = JSON.stringify(previous);
  const headers = { ...previous, ...reply.headers, "Content-Length": reply.bytes.length };
  const scope = ["http", randomUUID(), String(status), JSON.stringify(headers)];
  return deliverStagedRead(
    res,
    {
      scope,
      authorize: () => {
        if (ingress && !ingress.current())
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
        if (
          res.destroyed ||
          res.headersSent ||
          res.writableEnded ||
          JSON.stringify(res.getHeaders()) !== previousHeaders
        )
          throw unavailable();
      },
    },
    reply.bytes,
    () => {
      res.writeHead(status, headers);
      res.end(reply.bytes);
    },
  );
}

export function completeConversationJson(
  svc: WebAccessService,
  res: ConversationResponse,
  status: number,
  data: unknown,
  capabilitiesOutsideScope?: boolean,
) {
  svc.options.scopeShadow?.complete(
    res,
    shadowCurrentDecision(status, data, capabilitiesOutsideScope),
  );
  svc.requestTraces.get(res)?.respond(status, data);
}

export async function deliverSessionJson(
  svc: WebAccessService,
  res: ConversationResponse,
  status: number,
  data: unknown,
  options?: {
    compress?: boolean;
    maxBytes?: number;
    capabilitiesOutsideScope?: boolean;
    protected?: boolean;
  },
) {
  const staged = stagedReads.get(res);
  if (!staged) {
    if (options?.protected) throw unavailable();
    return svc.json(res, status, data, options);
  }
  const reply = prepareConversationJson(res, data, options?.compress ?? false, options?.maxBytes);
  bindStagedReadProjection(res, status, reply);
  const refresh = staged.refresh;
  if (res instanceof LocalConversationResponse) {
    // An in-memory body is provisional until the outer IPC or WebSocket handoff.
    res.body = JSON.parse(reply.bytes.toString());
    res.statusCode = status;
    staged.complete = () =>
      completeConversationJson(svc, res, status, data, options?.capabilitiesOutsideScope);
    return;
  }
  if (!(res instanceof ServerResponse)) throw unavailable();
  try {
    await sendStagedHttpRead(res);
  } catch (error) {
    if (!readHandoffStarted(res) && (await refresh?.(error))) return;
    throw error;
  }
  completeConversationJson(svc, res, status, data, options?.capabilitiesOutsideScope);
}
