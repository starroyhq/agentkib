import { randomUUID } from "node:crypto";
import { REMOTE_ERROR_CODES, RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { protectPrivateDataDirectory } from "../private-data-path";
import {
  cancelReadDelivery,
  openReadDeliveryAuthority,
  type ReadDeliveryAuthority,
  type ReadDeliveryTicket,
} from "./read-delivery-coordination";
import {
  assertReadDeliverySource,
  handoffReadDelivery,
  readDeliveryBinding,
  READ_DELIVERY_CANCEL,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  type ReadDeliveryCandidate,
} from "./read-delivery-ipc";
import { readDeliveryObservation, type ReadDeliveryObservation } from "./read-delivery-observation";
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
  prepared?: { ticket: ReadDeliveryTicket; binding: string };
};

type Reply = { result?: unknown; error?: unknown };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function now(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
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
  const detail =
    error instanceof Error &&
    [
      "invalid-request",
      REMOTE_ERROR_CODES.codexHomeChanged,
      REMOTE_ERROR_CODES.codexHomeUnavailable,
    ].some((reason) => reason === error.message)
      ? error.message
      : REMOTE_ERROR_CODES.sessionUnavailable;
  return { error: { code: -32000, message: "AgentKib command failed", data: { detail } } };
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
    dispatch: () => Promise<Reply>,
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
      try {
        assertReadDeliverySource(handoff.evidence.source);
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
    send: (reply: Reply) => T,
  ): Promise<T> {
    const originalAuthority = this.authority.observe();
    const instance = this.authority.instance;
    const evidence: ReadDeliveryObservation = {};
    let handingOff = false;
    try {
      const reply = await readDeliveryObservation.run(evidence, dispatch);
      requireCurrent(admitted);
      if (!reply.error && evidence.witness) {
        assertReadDeliverySource(evidence.source);
        const id = randomUUID();
        const binding = readDeliveryBinding([id], Buffer.from(JSON.stringify(reply)));
        const current = () => originalAuthority() && admitted() && evidence.witness!.current();
        const ticket = this.authority.register(binding, current);
        return handoffReadDelivery(
          this.dataDir,
          { id, instance, source: evidence.source },
          ticket,
          binding,
          () => requireCurrent(admitted),
          () => {
            handingOff = true;
            return send(reply);
          },
        );
      }
      handingOff = true;
      return send(reply);
    } catch (error) {
      if (handingOff) throw error;
      return send(readFailure(error));
    } finally {
      evidence.witness?.close();
    }
  }

  async #read(
    client: object,
    params: unknown,
    admitted: () => boolean,
    dispatch: () => Promise<Reply>,
  ): Promise<Reply> {
    const request = record(record(record(params)?.host)?.request);
    if (
      typeof request?.sessionId !== "string" ||
      (request.operation !== "queue-list" && request.operation !== "capabilities")
    )
      throw new Error("invalid-request");
    this.#sweep();
    if (this.#candidates.size + this.#collecting >= readDeliverySlotCount)
      throw new Error(REMOTE_ERROR_CODES.sessionUnavailable);
    const originalAuthority = this.authority.observe();
    const instance = this.authority.instance;
    const expire = now() + readDeliveryTtlMs;
    const evidence: ReadDeliveryObservation = {};
    let retained = false;
    this.#collecting++;
    try {
      const reply = await readDeliveryObservation.run(evidence, dispatch);
      if (reply.error) return reply;
      requireCurrent(admitted);
      if (!evidence.witness) return { result: { result: reply.result } };
      assertReadDeliverySource(evidence.source);
      const current = () => {
        if (!admitted() || now() >= expire || !originalAuthority() || !evidence.witness?.current())
          return false;
        try {
          assertReadDeliverySource(evidence.source);
          return true;
        } catch {
          return false;
        }
      };
      requireCurrent(current);
      const id = randomUUID();
      const handoff = { client, instance, expire, evidence, current };
      this.#candidates.set(id, handoff);
      const candidate: ReadDeliveryCandidate = {
        id,
        instance,
        ...(evidence.source && { source: evidence.source }),
      };
      retained = true;
      return { result: { result: reply.result, candidate } };
    } finally {
      this.#collecting--;
      if (!retained) evidence.witness?.close();
    }
  }

  #forget(id: string, handoff: Handoff, cancel = true): void {
    if (this.#candidates.get(id) !== handoff) return;
    this.#candidates.delete(id);
    handoff.evidence.witness?.close();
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
