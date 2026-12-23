import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  blankReadDeliveryTable,
  ReadDeliveryError,
  readDeliveryBindingPattern,
  readDeliveryInstancePattern,
  readDeliverySlotCount,
  ReadDeliveryStorage,
  readDeliveryTtlMs,
  type ReadDeliverySlot,
  type ReadDeliveryTable,
} from "./read-delivery-storage";

export { ReadDeliveryError } from "./read-delivery-storage";

export type ReadDeliveryTicket = {
  instance: string;
  slot: number;
  serial: number;
  salt: string;
};

export type ReadDeliveryWrite<T> = {
  outcome: "committed" | "rolled-back" | "unknown";
  value: T;
};

type Candidate = {
  slot: number;
  current: () => boolean;
  stored: ReadDeliverySlot;
  release?: () => void;
};

export type ReadDeliveryAuthority = {
  readonly instance: string;
  observe(): () => boolean;
  register(
    binding: string,
    current: () => boolean,
    release?: () => void,
    expiresAt?: number,
  ): ReadDeliveryTicket;
  write<T>(run: () => ReadDeliveryWrite<T>): T;
  recover(): void;
  close(): void;
};

function clock(): number {
  // libuv's high-resolution clock is shared by processes on the same running system.
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function isLive(slot: ReadDeliverySlot, now: number): boolean {
  return slot.until > now && slot.until - now <= readDeliveryTtlMs;
}

function digest(salt: string, identity: string, binding: string): string {
  return createHash("sha256")
    .update(salt)
    .update("\0")
    .update(identity)
    .update("\0")
    .update(binding)
    .digest("base64url");
}

function storageFor(dataDir: string, initialize = false): ReadDeliveryStorage {
  try {
    return new ReadDeliveryStorage(dataDir, initialize);
  } catch {
    throw new ReadDeliveryError("unavailable");
  }
}

function readyTable(storage: ReadDeliveryStorage): ReadDeliveryTable {
  const table = storage.readTable();
  if (!table.ready || !storage.ownerAlive(table.instance))
    throw new ReadDeliveryError("unavailable");
  return table;
}

export function inspectReadDeliveryInstance(dataDir: string): string {
  const storage = storageFor(dataDir);
  return storage.locked(() => readyTable(storage).instance);
}

export type BoundReadDeliveryTicket = {
  ticket: ReadDeliveryTicket;
  binding: string;
};

function takeReadDeliveries<T>(
  dataDir: string,
  expectedInstance: string,
  entries: readonly BoundReadDeliveryTicket[],
  handoff: (() => T) | undefined,
): T | undefined {
  if (
    !readDeliveryInstancePattern.test(expectedInstance) ||
    !entries.length ||
    entries.length > readDeliverySlotCount ||
    new Set(entries.map(({ ticket }) => ticket?.slot)).size !== entries.length
  )
    throw new ReadDeliveryError("stale");
  for (const { ticket } of entries) {
    if (
      !ticket ||
      ticket.instance !== expectedInstance ||
      !Number.isSafeInteger(ticket.slot) ||
      ticket.slot < 0 ||
      ticket.slot >= readDeliverySlotCount ||
      !Number.isSafeInteger(ticket.serial) ||
      ticket.serial < 1 ||
      !readDeliveryBindingPattern.test(ticket.salt)
    )
      throw new ReadDeliveryError("stale");
  }
  const storage = storageFor(dataDir);
  return storage.locked(() => {
    const table = readyTable(storage);
    if (table.instance !== expectedInstance) throw new ReadDeliveryError("stale");
    const identity = storage.bindingIdentity(expectedInstance);
    const now = clock();
    for (const { ticket, binding } of entries) {
      const slot = table.slots[ticket.slot];
      if (
        !slot ||
        slot.state !== "valid" ||
        slot.serial !== ticket.serial ||
        slot.binding !== digest(ticket.salt, identity, binding) ||
        !isLive(slot, now)
      )
        throw new ReadDeliveryError("stale");
    }
    // The projection is only as current as its oldest observation. Validate every slot before
    // changing any, then consume them together in one write under the same lock.
    for (const { ticket } of entries) table.slots[ticket.slot] = null;
    try {
      storage.writeTable(table);
    } catch {
      throw new ReadDeliveryError("unavailable");
    }
    return handoff?.();
  });
}

export function consumeReadDeliveries<T>(
  dataDir: string,
  expectedInstance: string,
  entries: readonly BoundReadDeliveryTicket[],
  handoff: () => T,
): T {
  return takeReadDeliveries(dataDir, expectedInstance, entries, handoff) as T;
}

/** Spend one ticket and synchronously hand off its immutable result under the short lock. */
export function consumeReadDelivery<T>(
  dataDir: string,
  expectedInstance: string,
  ticket: ReadDeliveryTicket,
  binding: string,
  handoff: () => T,
): T {
  return consumeReadDeliveries(dataDir, expectedInstance, [{ ticket, binding }], handoff);
}

export function cancelReadDelivery(
  dataDir: string,
  expectedInstance: string,
  ticket: ReadDeliveryTicket,
  binding: string,
): void {
  takeReadDeliveries(dataDir, expectedInstance, [{ ticket, binding }], undefined);
}

class Authority implements ReadDeliveryAuthority {
  #instance = "";
  #physicalIdentity = "";
  #observationEpoch = Symbol();
  #serial = 0;
  #ready = false;
  #closed = false;
  #activeWrite: { unknown: boolean } | undefined;
  #releaseOwner: (() => void) | undefined;
  readonly #candidates = new Map<number, Candidate>();
  readonly #cleanup: (() => void)[] = [];
  readonly #sweepTimer: NodeJS.Timeout;

  constructor(private readonly storage: ReadDeliveryStorage) {
    storage.locked(() => this.#start());
    this.#sweepTimer = setInterval(() => this.#sweep(), 1_000);
    this.#sweepTimer.unref();
  }

  get instance(): string {
    return this.#instance;
  }

  #start(): void {
    const instance = randomUUID();
    let release: () => void;
    try {
      release = this.storage.createOwner(instance);
    } catch (error) {
      if (error instanceof ReadDeliveryError) throw error;
      throw new ReadDeliveryError("unavailable");
    }
    try {
      this.storage.writeTable(blankReadDeliveryTable(instance, true), true);
      this.#physicalIdentity = this.storage.bindingIdentity(instance);
    } catch {
      release();
      throw new ReadDeliveryError("unavailable");
    }
    this.#instance = instance;
    this.#releaseOwner = release;
    this.#serial = 0;
    this.#ready = true;
  }

  observe(): () => boolean {
    const epoch = this.#observationEpoch;
    const ready = this.#ready && !this.#activeWrite;
    return () => {
      if (!ready || !this.#ready || this.#observationEpoch !== epoch) return false;
      try {
        this.#assertPhysical();
        return true;
      } catch {
        this.#loseStorage();
        return false;
      }
    };
  }

  register(
    binding: string,
    current: () => boolean,
    release?: () => void,
    expiresAt?: number,
  ): ReadDeliveryTicket {
    let accepted = false;
    try {
      if (!this.#ready || this.#activeWrite) throw new ReadDeliveryError("unavailable");
      return this.#locked(() => {
        const table = this.#prepareTable();
        const now = clock();
        const deadline = now + readDeliveryTtlMs;
        const until = Math.min(deadline, expiresAt ?? deadline);
        if (!Number.isSafeInteger(until) || until <= now || !current())
          throw new ReadDeliveryError("stale");
        const slot = table.slots.indexOf(null);
        if (slot === -1) throw new ReadDeliveryError("capacity");
        const serial = this.#serial + 1;
        if (!Number.isSafeInteger(serial)) {
          this.#disable();
          throw new ReadDeliveryError("unavailable");
        }
        const ticket = {
          instance: this.#instance,
          slot,
          serial,
          salt: randomBytes(32).toString("base64url"),
        };
        const stored: ReadDeliverySlot = {
          serial,
          state: "valid",
          until,
          binding: digest(ticket.salt, this.#physicalIdentity, binding),
        };
        table.slots[slot] = stored;
        this.#publish(table);
        this.#serial = serial;
        this.#candidates.set(serial, { slot, current, stored, release });
        accepted = true;
        return ticket;
      });
    } finally {
      if (!accepted && release) this.#cleanup.push(release);
      this.#flushCleanup();
    }
  }

  write<T>(run: () => ReadDeliveryWrite<T>): T {
    if (this.#closed || !this.#releaseOwner) throw new ReadDeliveryError("unavailable");
    if (this.#activeWrite) return this.#run(this.#activeWrite, run).value;
    try {
      return this.#locked(() => {
        // A disabled delivery table can coexist with writes only while this host still owns it.
        this.#assertPhysical();
        const table = this.#ready ? this.#prepareTable() : undefined;
        const frozen: Candidate[] = [];
        if (table) {
          for (const candidate of this.#candidates.values()) {
            table.slots[candidate.slot] = { ...candidate.stored, state: "pending" };
            frozen.push(candidate);
          }
          if (frozen.length) this.#publish(table);
        }

        const attempt = { unknown: false };
        this.#activeWrite = attempt;
        let result: ReadDeliveryWrite<T>;
        try {
          result = this.#run(attempt, run);
        } catch (error) {
          this.#disable();
          throw error;
        } finally {
          this.#activeWrite = undefined;
        }
        if (attempt.unknown) {
          this.#disable();
        } else if (table && frozen.length) {
          this.#complete(table, frozen);
        }
        return result.value;
      });
    } finally {
      this.#flushCleanup();
    }
  }

  #run<T>(attempt: { unknown: boolean }, run: () => ReadDeliveryWrite<T>): ReadDeliveryWrite<T> {
    try {
      const result = run();
      if (result.outcome !== "committed" && result.outcome !== "rolled-back")
        attempt.unknown = true;
      return result;
    } catch (error) {
      attempt.unknown = true;
      throw error;
    }
  }

  #complete(table: ReadDeliveryTable, frozen: Candidate[]): void {
    const now = clock();
    try {
      // Check the published frozen slots again. An absent/mismatched reverse entry
      // after a business write makes this generation unusable.
      const onDisk = this.storage.readTable();
      this.#assertPhysical();
      if (
        !onDisk.ready ||
        onDisk.instance !== this.#instance ||
        onDisk.slots.some((value, index) => !sameSlot(value, table.slots[index]))
      ) {
        this.#disable();
        return;
      }
      for (const candidate of frozen) {
        const keep = isLive(candidate.stored, now) && this.#stillCurrent(candidate);
        table.slots[candidate.slot] = keep ? candidate.stored : null;
        if (!keep) this.#forget(candidate);
      }
      this.#publish(table);
    } catch {
      // The business result is already settled. Fail closed for readers without
      // changing the reported outcome or permitting the caller to repeat the write.
      this.#disable();
    }
  }

  #stillCurrent(candidate: Candidate): boolean {
    try {
      return candidate.current();
    } catch {
      return false;
    }
  }

  #assertPhysical(): void {
    if (this.storage.bindingIdentity(this.#instance) !== this.#physicalIdentity)
      throw new ReadDeliveryError("unavailable");
  }

  #prepareTable(): ReadDeliveryTable {
    try {
      this.#assertPhysical();
      const table = readyTable(this.storage);
      if (table.instance !== this.#instance) throw new ReadDeliveryError("unavailable");
      let expired = false;
      const now = clock();
      for (const [index, slot] of table.slots.entries()) {
        if (!slot) continue;
        const candidate = this.#candidates.get(slot.serial);
        if (!candidate || candidate.slot !== index || !sameSlot(candidate.stored, slot))
          throw new ReadDeliveryError("unavailable");
        if (!isLive(slot, now)) {
          expired = true;
          table.slots[index] = null;
        }
      }
      for (const candidate of this.#candidates.values()) {
        if (table.slots[candidate.slot]?.serial !== candidate.stored.serial)
          this.#forget(candidate);
      }
      if (expired) this.storage.writeTable(table);
      return table;
    } catch {
      this.#disable();
      throw new ReadDeliveryError("unavailable");
    }
  }

  #publish(table: ReadDeliveryTable): void {
    try {
      this.storage.writeTable(table);
    } catch {
      this.#disable();
      throw new ReadDeliveryError("unavailable");
    }
  }

  #forget(candidate: Candidate): void {
    this.#candidates.delete(candidate.stored.serial);
    if (candidate.release) this.#cleanup.push(candidate.release);
  }

  #flushCleanup(): void {
    for (const release of this.#cleanup.splice(0)) {
      try {
        release();
      } catch {
        // A release hook has no authority over slot state or business settlement.
      }
    }
  }

  #disable(): void {
    this.#observationEpoch = Symbol();
    for (const candidate of this.#candidates.values()) this.#forget(candidate);
    if (!this.#ready) return;
    this.#ready = false;
    try {
      this.#assertPhysical();
      this.storage.writeTable(blankReadDeliveryTable(this.#instance, false));
    } catch {
      // A surviving file is insufficient without the exact instance lease.
      this.#release();
    }
  }

  #locked<T>(run: () => T): T {
    try {
      return this.storage.locked(run);
    } catch (error) {
      if (this.#ready && error instanceof ReadDeliveryError && error.reason === "unavailable") {
        this.#loseStorage();
      }
      throw error;
    }
  }

  #loseStorage(): void {
    this.#ready = false;
    this.#observationEpoch = Symbol();
    for (const candidate of this.#candidates.values()) this.#forget(candidate);
    this.#release();
  }

  #release(): void {
    const release = this.#releaseOwner;
    this.#releaseOwner = undefined;
    try {
      release?.();
    } catch {
      // The portable lease closes its handle even when an unlock reports failure.
    }
  }

  #sweep(): void {
    try {
      if (this.#ready && this.#candidates.size > 0) this.#locked(() => this.#prepareTable());
    } catch {
      // A competing handoff can postpone cleanup until the next sweep.
    } finally {
      this.#flushCleanup();
    }
  }

  recover(): void {
    if (this.#closed || this.#activeWrite) throw new ReadDeliveryError("unavailable");
    try {
      this.#locked(() => {
        this.#disable();
        this.#release();
        try {
          this.storage.removeReleasedOwner(this.#instance);
        } catch {
          throw new ReadDeliveryError("unavailable");
        }
        this.#start();
      });
    } finally {
      this.#flushCleanup();
    }
  }

  close(): void {
    if (this.#closed) return;
    if (this.#activeWrite) throw new ReadDeliveryError("busy");
    this.#closed = true;
    clearInterval(this.#sweepTimer);
    try {
      this.#locked(() => {
        this.#disable();
        this.#release();
        this.storage.removeReleasedOwner(this.#instance);
      });
    } catch {
      this.#loseStorage();
    } finally {
      this.#flushCleanup();
    }
  }
}

function sameSlot(
  left: ReadDeliverySlot | null | undefined,
  right: ReadDeliverySlot | null | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.serial === right.serial &&
    left.state === right.state &&
    left.binding === right.binding &&
    left.until === right.until
  );
}

export function openReadDeliveryAuthority(dataDir: string): ReadDeliveryAuthority {
  return new Authority(storageFor(dataDir, true));
}
