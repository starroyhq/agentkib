import { randomUUID } from "node:crypto";
import {
  decodeReadRefusal,
  HostReadRefusal,
  REMOTE_ERROR_CODES,
  RUNTIME_METHODS,
} from "@agentkib/runtime-protocol";
import { assertProjectedCapability, readDeliveryNow as now } from "./read-delivery-capability";
import { protectPrivateDataDirectory } from "../private-data-path";
import { isDeclaredRpcFailure, rpcFailure } from "../rpc";
import {
  cancelReadDelivery,
  openReadDeliveryAuthority,
  type ReadDeliveryAuthority,
  type ReadDeliveryTicket,
} from "./read-delivery-coordination";
import {
  assertReadDeliverySource,
  handoffReadDelivery,
  matchesReadDeliveryTarget,
  readDeliveryBinding,
  readDeliveryDeleteAvailable,
  sameReadDeliveryDeleteProof,
  readDeliveryResultMatchesSession,
  readDeliveryTarget,
  READ_DELIVERY_CANCEL,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  type ReadDeliveryCandidate,
  type ReadDeliveryDeleteProof,
  type ReadDeliveryTarget,
  type ReadDeliverySource,
} from "./read-delivery-ipc";
import {
  closeReadDeliveryObservation,
  readDeliveryObservation,
  readDeliveryObservationCurrent,
  readDeliverySource,
  type ReadDeliveryObservation,
} from "./read-delivery-observation";
import {
  readDeliveryBindingPattern,
  readDeliverySlotCount,
  readDeliveryTtlMs,
} from "./read-delivery-storage";
import { installReadDeliveryWriteAuthority } from "./read-delivery-write";

type PrivateMethod =
  | typeof READ_DELIVERY_READ
  | typeof READ_DELIVERY_PREPARE
  | typeof READ_DELIVERY_CANCEL;

type Handoff = {
  readonly client: object;
  readonly instance: string;
  readonly current: () => boolean;
  readonly expire: number;
  readonly evidence: ReadDeliveryObservation;
  readonly source: ReadDeliverySource;
  readonly target: ReadDeliveryTarget;
  readonly deleteProof?: ReadDeliveryDeleteProof;
  prepared?: { ticket: ReadDeliveryTicket; binding: string };
};

type Reply = { result?: unknown; error?: unknown };
type DispatchRead = (params: { host: unknown }) => Promise<Reply>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function requireCurrent(current: () => boolean): void {
  if (!current()) throw new Error(REMOTE_ERROR_CODES.sessionUnavailable);
}

export function isReadDeliveryMethod(method: string): method is PrivateMethod {
  return (
    method === READ_DELIVERY_READ ||
    method === READ_DELIVERY_PREPARE ||
    method === READ_DELIVERY_CANCEL
  );
}

export function readDeliveryFrame(value: unknown) {
  const incoming = record(value);
  if (incoming?.jsonrpc !== "2.0" || typeof incoming.method !== "string") return;
  const { method, params } = incoming;
  if (isReadDeliveryMethod(method)) return { id: incoming.id ?? null, method, params };
}

export function readDeliveryDataDir(value: unknown, initializeMethod: string): string | undefined {
  const incoming = record(value);
  if (incoming?.jsonrpc !== "2.0" || incoming.method !== initializeMethod) return;
  const directory = record(incoming.params)?.dataDir;
  if (typeof directory === "string") return directory;
}

export function isDirectReadDelivery(method: string, params: unknown): boolean {
  if (
    method !== RUNTIME_METHODS.sessionRequest &&
    method !== RUNTIME_METHODS.codexManaged &&
    method !== RUNTIME_METHODS.webRequest
  )
    return false;
  const body = record(params);
  const request = record(record(body?.host)?.request) ?? record(body?.request) ?? body;
  return request?.operation === "queue-list" || request?.operation === "capabilities";
}

function readFailure(error: unknown): Reply {
  if (error instanceof HostReadRefusal) return { error: rpcFailure(null, error).error };
  const detail =
    error instanceof Error && error.message === "invalid-request"
      ? "invalid-request"
      : REMOTE_ERROR_CODES.sessionUnavailable;
  return { error: { code: -32000, message: "AgentKib command failed", data: { detail } } };
}

function safeReadDispatchFailure(error: unknown): Reply {
  const structured = decodeReadRefusal(record(error)?.data);
  if (structured) return readFailure(new HostReadRefusal(structured.code, structured.category));
  return { error: rpcFailure(null, new Error("Backend operation failed")).error };
}

async function withinCollectionBudget<T>(dispatch: () => Promise<T>, expire: number): Promise<T> {
  const remaining = expire - now();
  if (remaining <= 0)
    throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = await Promise.race([
      dispatch(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible")),
          remaining,
        );
        timer.unref();
      }),
    ]);
    if (now() >= expire)
      throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
    return reply;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class ReadDeliveryService {
  readonly #candidates = new Map<string, Handoff>();
  readonly #timer: NodeJS.Timeout;
  readonly #detach: () => void;
  #collecting = 0;

  constructor(
    private readonly dataDir: string,
    private readonly authority: ReadDeliveryAuthority,
  ) {
    this.#detach = installReadDeliveryWriteAuthority(dataDir, authority);
    this.#timer = setInterval(() => this.#sweep(), 1000);
    this.#timer.unref();
  }

  async request(
    client: object,
    method: PrivateMethod,
    params: unknown,
    admitted: () => boolean,
    dispatch: DispatchRead,
  ): Promise<Reply> {
    try {
      requireCurrent(admitted);
      if (method === READ_DELIVERY_READ)
        return await this.#read(client, params, admitted, dispatch);
      const input = record(params);
      if (!input || typeof input.candidate !== "string") throw new Error("invalid-request");
      const id = input.candidate;
      const handoff = this.#candidates.get(id);
      if (!handoff || handoff.client !== client || handoff.prepared)
        throw new Error(REMOTE_ERROR_CODES.sessionUnavailable);
      if (method === READ_DELIVERY_CANCEL) {
        this.#forget(id, handoff);
        return { result: null };
      }
      const { binding } = input;
      if (typeof binding !== "string" || !readDeliveryBindingPattern.test(binding))
        throw new Error("invalid-request");
      if (!matchesReadDeliveryTarget(input.target, handoff.target))
        throw new Error(REMOTE_ERROR_CODES.sessionUnavailable);
      try {
        requireCurrent(() => sameReadDeliveryDeleteProof(input.deleteProof, handoff.deleteProof));
        assertReadDeliverySource(handoff.source, handoff.target);
        if (handoff.evidence.capability)
          requireCurrent(() => readDeliveryObservationCurrent(handoff.evidence));
        requireCurrent(handoff.current);
        const ticket = this.authority.register(
          binding,
          handoff.current,
          () => this.#forget(id, handoff, false),
          handoff.expire,
        );
        handoff.prepared = { ticket, binding };
        return { result: ticket };
      } catch (error) {
        this.#forget(id, handoff);
        throw error;
      }
    } catch (error) {
      return readFailure(error);
    }
  }

  async direct<T>(
    admitted: () => boolean,
    dispatch: () => Promise<Reply>,
    prepare: (reply: Reply) => {
      bytes: Uint8Array;
      current?: () => boolean;
      handoff: () => T;
    },
  ): Promise<T | undefined> {
    const originalAuthority = this.authority.observe();
    const instance = this.authority.instance;
    const expire = now() + readDeliveryTtlMs;
    const evidence: ReadDeliveryObservation = { collectionDeadline: expire };
    let handingOff = false;
    try {
      const reply = await readDeliveryObservation.run(evidence, () =>
        withinCollectionBudget(dispatch, expire),
      );
      if (!admitted()) return;
      const protectedRead = evidence.required || Boolean(evidence.witness);
      const outbox = prepare(
        protectedRead && reply.error ? safeReadDispatchFailure(reply.error) : reply,
      );
      const authorize = () => requireCurrent(() => admitted() && (outbox.current?.() ?? true));
      authorize();
      if (!reply.error && protectedRead) {
        const scoped = record(reply.result)?.scope !== undefined;
        assertProjectedCapability(evidence, reply.result, scoped);
        requireCurrent(() => readDeliveryObservationCurrent(evidence));
        const observed = () => readDeliveryObservationCurrent(evidence, true);
        const source = readDeliverySource(evidence);
        assertReadDeliverySource(source);
        const id = randomUUID();
        const binding = readDeliveryBinding(
          [id, source.sessionId, source.workspaceId],
          outbox.bytes,
        );
        const current = () => originalAuthority() && admitted() && observed();
        const ticket = this.authority.register(binding, current, undefined, expire);
        return handoffReadDelivery(
          this.dataDir,
          { id, instance, source },
          ticket,
          binding,
          authorize,
          () => {
            handingOff = true;
            return outbox.handoff();
          },
        );
      }
      requireCurrent(() => now() < expire);
      handingOff = true;
      return outbox.handoff();
    } catch (error) {
      if (handingOff) throw error;
      if (now() >= expire) return;
      const refusal = prepare(readFailure(error));
      if (admitted() && (refusal.current?.() ?? true)) return refusal.handoff();
    } finally {
      closeReadDeliveryObservation(evidence);
    }
  }

  async #read(
    client: object,
    params: unknown,
    admitted: () => boolean,
    dispatch: DispatchRead,
  ): Promise<Reply> {
    const target = readDeliveryTarget(params);
    if (!target) throw new Error("invalid-request");
    this.#sweep();
    if (this.#candidates.size + this.#collecting >= readDeliverySlotCount)
      throw new Error(REMOTE_ERROR_CODES.sessionUnavailable);
    const originalAuthority = this.authority.observe();
    const instance = this.authority.instance;
    const expire = now() + readDeliveryTtlMs;
    const evidence: ReadDeliveryObservation = {
      collectionDeadline: expire,
      ...(target.deleteProtection === "same-ticket-v1" && { needsDeleteProtection: true }),
    };
    let retained = false;
    this.#collecting++;
    try {
      // The delivery ID belongs to the private envelope. Application routing
      // sees only the existing strict host params, on either runtime transport.
      const reply = await readDeliveryObservation.run(evidence, async (): Promise<Reply> => {
        try {
          return await withinCollectionBudget(
            () => dispatch({ host: record(params)?.host }),
            expire,
          );
        } catch (error) {
          return rpcFailure(null, error);
        }
      });
      requireCurrent(admitted);
      if (reply.error)
        return isDeclaredRpcFailure(reply.error) ? reply : safeReadDispatchFailure(reply.error);
      const scoped = record(record(params)?.host)?.scope !== undefined;
      requireCurrent(() =>
        readDeliveryResultMatchesSession(reply.result, target.sessionId, scoped),
      );
      if (!evidence.witness) {
        if (evidence.required)
          throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
        return { result: { result: reply.result, target } };
      }
      assertProjectedCapability(evidence, reply.result, scoped);
      const id = randomUUID();
      const needsProof =
        target.deleteProtection === "same-ticket-v1" &&
        readDeliveryDeleteAvailable(scoped ? record(reply.result)?.result : reply.result);
      requireCurrent(() => target.role !== "capabilities" || target.deleteProtection !== undefined);
      requireCurrent(() => Boolean(evidence.deleteProtection) === needsProof);
      const deleteProof = evidence.deleteProtection && {
        candidateId: id,
        decision: evidence.deleteProtection.decision,
      };
      const source = readDeliverySource(evidence);
      assertReadDeliverySource(source, target);
      const current = () => {
        if (
          !admitted() ||
          now() >= expire ||
          !originalAuthority() ||
          !readDeliveryObservationCurrent(evidence, true)
        )
          return false;
        // Prepared protected capabilities carry the physical source to the actual
        // delivery guard. Ordinary writes need only inspect published semantics.
        if (evidence.capability) return true;
        try {
          assertReadDeliverySource(source);
          return true;
        } catch {
          return false;
        }
      };
      requireCurrent(() => readDeliveryObservationCurrent(evidence));
      requireCurrent(current);
      const handoff = { client, instance, expire, evidence, current, target, source, deleteProof };
      this.#candidates.set(id, handoff);
      const candidate: ReadDeliveryCandidate = {
        id,
        instance,
        target,
        source,
        ...(deleteProof && { deleteProof }),
      };
      retained = true;
      return { result: { result: reply.result, target, candidate } };
    } finally {
      this.#collecting--;
      if (!retained) closeReadDeliveryObservation(evidence);
    }
  }

  #forget(id: string, handoff: Handoff, cancel = true): void {
    if (this.#candidates.get(id) !== handoff) return;
    this.#candidates.delete(id);
    closeReadDeliveryObservation(handoff.evidence);
    if (cancel && handoff.prepared) {
      try {
        const { ticket, binding } = handoff.prepared;
        cancelReadDelivery(this.dataDir, handoff.instance, ticket, binding);
      } catch {
        // A competing mutation or handoff holds the same guard. The slot itself expires.
      }
    }
  }

  #sweep(): void {
    const cutoff = now();
    for (const [id, handoff] of this.#candidates)
      if (handoff.expire <= cutoff) this.#forget(id, handoff);
  }

  disconnect(client: object): void {
    for (const [id, handoff] of this.#candidates)
      if (handoff.client === client) this.#forget(id, handoff);
  }

  close(): void {
    clearInterval(this.#timer);
    for (const [id, handoff] of this.#candidates) this.#forget(id, handoff);
    this.#detach();
    this.authority.close();
  }
}

export function openReadDeliveryService(dataDir: string): ReadDeliveryService {
  protectPrivateDataDirectory(dataDir, true);
  const authority = openReadDeliveryAuthority(dataDir);
  try {
    return new ReadDeliveryService(dataDir, authority);
  } catch (error) {
    authority.close();
    throw error;
  }
}
