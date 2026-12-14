import { performance } from "node:perf_hooks";

export const ANTIGRAVITY_SHARED_TURN_CAPACITY = 2;
const MAX_CREATION_RESERVATION_MS = 20_000;

export type AntigravityCreationReservation = Readonly<{
  requestId: string;
  deadline: number;
}>;

type ReservationResult =
  | { status: "reserved"; reservation: AntigravityCreationReservation }
  | { status: "full" | "expired" | "conflict" | "closed" };

type Reservation = {
  ticket: AntigravityCreationReservation;
  timer?: ReturnType<typeof setTimeout>;
  creating: boolean;
  nativeId?: string;
  binding?: { nativeId: string; generation: number };
};

type Host = {
  activeCount(): number;
  activeSession(nativeId: string): boolean;
  generation(nativeId: string): number | undefined;
  /** Synchronously assign seats to older eligible prompt waiters. */
  drain(): void;
  refused(reason: "session-unavailable" | "operation-busy"): Error;
  now?(): number;
};

/** A single ACP connection owns these unused seats alongside its active prompts. */
export class AntigravityCreationCapacity {
  readonly #reservations = new Map<string, Reservation>();
  #closed = false;

  constructor(private readonly host: Host) {}

  get size(): number {
    const now = this.#now();
    let reserved = 0;
    for (const { ticket } of this.#reservations.values()) if (ticket.deadline > now) reserved++;
    return reserved;
  }

  hasNative(nativeId: string): boolean {
    const now = this.#now();
    for (const reservation of this.#reservations.values())
      if (
        reservation.ticket.deadline > now &&
        (reservation.nativeId === nativeId || reservation.binding?.nativeId === nativeId)
      )
        return true;
    return false;
  }

  /** No I/O or yielding between reclaiming seats, draining waiters and taking a seat. */
  tryReserve(requestId: string, callerDeadline = Infinity, nativeId?: string): ReservationResult {
    if (this.#closed) return { status: "closed" };
    const now = this.#now();
    const deadline = Math.min(now + MAX_CREATION_RESERVATION_MS, callerDeadline);
    for (const reservation of this.#reservations.values())
      if (reservation.ticket.deadline <= now) this.#remove(reservation);
    this.host.drain();
    if (this.#closed) return { status: "closed" };
    if (!Number.isFinite(deadline) || deadline <= this.#now()) return { status: "expired" };
    if (
      this.#reservations.has(requestId) ||
      (nativeId && (this.hasNative(nativeId) || this.host.activeSession(nativeId)))
    )
      return { status: "conflict" };
    if (this.host.activeCount() + this.size >= ANTIGRAVITY_SHARED_TURN_CAPACITY)
      return { status: "full" };
    const ticket = Object.freeze({ requestId, deadline });
    const reservation = { ticket, nativeId, creating: false };
    this.#reservations.set(requestId, reservation);
    this.#arm(reservation);
    return { status: "reserved", reservation: ticket };
  }

  assertCreate(ticket: AntigravityCreationReservation): void {
    this.#beforeCreate(ticket);
  }

  /** Called at the actual session/new write, after the caller's authorization checks. */
  beginCreate(ticket: AntigravityCreationReservation): void {
    this.#beforeCreate(ticket).creating = true;
  }

  bind(ticket: AntigravityCreationReservation, nativeId: string, generation: number): void {
    const reservation = this.#live(ticket);
    if (
      reservation.nativeId
        ? reservation.nativeId !== nativeId
        : !reservation.creating || this.hasNative(nativeId)
    )
      throw this.host.refused("session-unavailable");
    if (
      reservation.binding ||
      !nativeId ||
      !Number.isSafeInteger(generation) ||
      generation <= 0 ||
      this.host.generation(nativeId) !== generation ||
      this.host.activeSession(nativeId)
    )
      throw this.host.refused("session-unavailable");
    reservation.binding = { nativeId, generation };
  }

  assertSend(ticket: AntigravityCreationReservation, nativeId: string): void {
    if (this.#live(ticket).nativeId !== nativeId) throw this.host.refused("session-unavailable");
  }

  assertPrompt(ticket: AntigravityCreationReservation, nativeId: string, generation: number): void {
    this.#beforePrompt(ticket, nativeId, generation);
  }

  /** Transfers ownership at the write boundary. markActive must synchronously install the prompt
   * in the same owner's active map. That map alone settles the resulting prompt. */
  consumePrompt(
    ticket: AntigravityCreationReservation,
    nativeId: string,
    generation: number,
    markActive: () => void,
  ): void {
    const reservation = this.#beforePrompt(ticket, nativeId, generation);
    markActive();
    this.#remove(reservation);
  }

  release(ticket: AntigravityCreationReservation): boolean {
    const reservation = this.#lookup(ticket);
    if (!reservation) return false;
    this.#remove(reservation);
    this.host.drain();
    return true;
  }

  close(): void {
    this.#closed = true;
    for (const reservation of this.#reservations.values()) this.#remove(reservation);
  }

  #now() {
    return this.host.now?.() ?? performance.now();
  }

  #lookup(ticket: AntigravityCreationReservation) {
    const reservation = this.#reservations.get(ticket.requestId);
    return reservation?.ticket === ticket ? reservation : undefined;
  }

  #live(ticket: AntigravityCreationReservation) {
    const reservation = this.#lookup(ticket);
    if (!reservation || this.#closed) throw this.host.refused("session-unavailable");
    if (ticket.deadline <= this.#now()) {
      this.release(ticket);
      throw this.host.refused("operation-busy");
    }
    return reservation;
  }

  #beforeCreate(ticket: AntigravityCreationReservation) {
    const reservation = this.#live(ticket);
    if (reservation.creating || reservation.nativeId)
      throw this.host.refused("session-unavailable");
    return reservation;
  }

  #beforePrompt(ticket: AntigravityCreationReservation, nativeId: string, generation: number) {
    const reservation = this.#live(ticket);
    const binding = reservation.binding;
    if (
      binding?.nativeId !== nativeId ||
      binding.generation !== generation ||
      this.host.generation(nativeId) !== generation ||
      this.host.activeSession(nativeId)
    )
      throw this.host.refused("session-unavailable");
    return reservation;
  }

  #arm(reservation: Reservation) {
    const { ticket } = reservation;
    reservation.timer = setTimeout(
      () => {
        if (!this.#lookup(ticket)) return;
        if (ticket.deadline <= this.#now()) this.release(ticket);
        else this.#arm(reservation);
      },
      Math.max(1, Math.ceil(ticket.deadline - this.#now())),
    );
    reservation.timer.unref?.();
  }

  #remove(reservation: Reservation) {
    this.#reservations.delete(reservation.ticket.requestId);
    clearTimeout(reservation.timer);
  }
}
