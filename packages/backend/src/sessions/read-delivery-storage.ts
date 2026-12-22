import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { acquirePortableFileLease, existingFileLeaseBusy } from "../managed-session-lock";
import { isReparseOrSymlink } from "../native-files";
import { restrictRemotePath } from "../remote-tls";

export const readDeliverySlotCount = 64;
export const readDeliveryTtlMs = 10_000;
const maximumTableBytes = 16_384;
const maximumOwnerFiles = 8;
const noFollow = constants.O_NOFOLLOW ?? 0;
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
export const readDeliveryInstancePattern = new RegExp(`^${uuid}$`);
const ownerPattern = new RegExp(`^owner-(${uuid})\\.lease$`);
export const readDeliveryBindingPattern = /^[a-zA-Z0-9_-]{43}$/;

export class ReadDeliveryError extends Error {
  constructor(readonly reason: "busy" | "unavailable" | "capacity" | "stale") {
    super(`read-delivery-${reason}`);
  }
}

export type ReadDeliverySlot = {
  serial: number;
  state: "valid" | "pending";
  until: number;
  binding: string;
};

export type ReadDeliveryTable = {
  version: 1;
  instance: string;
  ready: boolean;
  slots: (ReadDeliverySlot | null)[];
};

export function blankReadDeliveryTable(instance: string, ready: boolean): ReadDeliveryTable {
  return { version: 1, instance, ready, slots: Array<null>(readDeliverySlotCount).fill(null) };
}

function unavailable(): never {
  throw new ReadDeliveryError("unavailable");
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function privateMode(metadata: BigIntStats, mode: bigint): boolean {
  return (
    process.getuid === undefined ||
    (metadata.uid === BigInt(process.getuid()) && (metadata.mode & 0o777n) === mode)
  );
}

function physicalDirectory(file: string, privateDirectory = false): BigIntStats {
  const metadata = lstatSync(file, { bigint: true });
  if (
    !metadata.isDirectory() ||
    isReparseOrSymlink(file, metadata) ||
    (privateDirectory && !privateMode(metadata, 0o700n))
  )
    unavailable();
  return metadata;
}

function physicalFile(file: string, empty = false): BigIntStats {
  const metadata = lstatSync(file, { bigint: true });
  if (
    !metadata.isFile() ||
    metadata.nlink !== 1n ||
    isReparseOrSymlink(file, metadata) ||
    !privateMode(metadata, 0o600n) ||
    (empty && metadata.size !== 0n)
  )
    unavailable();
  return metadata;
}

function openPhysicalFile(file: string, flags: number): number {
  const before = physicalFile(file);
  const descriptor = openSync(file, flags | noFollow | (constants.O_NONBLOCK ?? 0));
  try {
    if (
      !sameFile(before, fstatSync(descriptor, { bigint: true })) ||
      !sameFile(before, physicalFile(file))
    )
      unavailable();
    return descriptor;
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

function createPrivateFile(file: string): void {
  closeSync(
    openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | noFollow, 0o600),
  );
  if (process.platform === "win32") restrictRemotePath(file);
  physicalFile(file, true);
}

function verifiedTable(value: unknown): ReadDeliveryTable {
  if (typeof value !== "object" || value === null) unavailable();
  const table = value as ReadDeliveryTable;
  if (
    Object.keys(table).length !== 4 ||
    table.version !== 1 ||
    typeof table.instance !== "string" ||
    !readDeliveryInstancePattern.test(table.instance) ||
    typeof table.ready !== "boolean" ||
    !Array.isArray(table.slots) ||
    table.slots.length !== readDeliverySlotCount
  )
    unavailable();
  const serials = new Set<number>();
  for (const slot of table.slots) {
    if (slot === null) continue;
    if (
      !table.ready ||
      typeof slot !== "object" ||
      Object.keys(slot).length !== 4 ||
      !Number.isSafeInteger(slot.serial) ||
      slot.serial < 1 ||
      serials.has(slot.serial) ||
      (slot.state !== "valid" && slot.state !== "pending") ||
      !Number.isSafeInteger(slot.until) ||
      slot.until < 1 ||
      typeof slot.binding !== "string" ||
      !readDeliveryBindingPattern.test(slot.binding)
    )
      unavailable();
    serials.add(slot.serial);
  }
  return table;
}

export class ReadDeliveryStorage {
  readonly #requestedRoot: string;
  readonly #root: string;
  readonly #rootIdentity: BigIntStats;
  readonly #directory: string;
  readonly #directoryIdentity: BigIntStats;
  readonly #guard: string;
  readonly #guardIdentity: BigIntStats;
  readonly #table: string;

  constructor(dataDir: string, initialize = false) {
    this.#requestedRoot = path.resolve(dataDir);
    this.#root = realpathSync(this.#requestedRoot);
    this.#rootIdentity = physicalDirectory(this.#root);
    this.#directory = path.join(this.#root, "read-delivery");
    if (initialize) {
      try {
        mkdirSync(this.#directory, { mode: 0o700 });
        if (process.platform === "win32") restrictRemotePath(this.#directory, true);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    this.#directoryIdentity = physicalDirectory(this.#directory, true);
    this.#guard = path.join(this.#directory, "guard.lock");
    this.#table = path.join(this.#directory, "slots-v1");
    if (initialize) {
      try {
        createPrivateFile(this.#guard);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    this.#guardIdentity = physicalFile(this.#guard, true);
  }

  locked<T>(run: () => T): T {
    let release: () => void;
    try {
      this.assertPaths();
      release = acquirePortableFileLease(this.#guard);
      try {
        this.assertPaths();
      } catch (error) {
        release();
        throw error;
      }
    } catch (error) {
      if (error instanceof Error && error.message === "session-managed-by-another-runtime")
        throw new ReadDeliveryError("busy");
      unavailable();
    }
    try {
      return run();
    } finally {
      try {
        release();
      } catch {
        // The native lease closes its handle even on unlock failure. A completed
        // handoff or committed write cannot be reported as a rejected operation.
      }
    }
  }

  assertPaths(): void {
    if (
      !sameFile(this.#rootIdentity, physicalDirectory(realpathSync(this.#requestedRoot))) ||
      !sameFile(this.#rootIdentity, physicalDirectory(this.#root)) ||
      !sameFile(this.#guardIdentity, physicalFile(this.#guard, true)) ||
      !sameFile(this.#directoryIdentity, physicalDirectory(this.#directory, true))
    )
      unavailable();
  }

  readTable(): ReadDeliveryTable {
    try {
      this.assertPaths();
      const descriptor = openPhysicalFile(this.#table, constants.O_RDONLY);
      try {
        const data = Buffer.alloc(maximumTableBytes + 1);
        let size = 0;
        while (size < data.length) {
          const bytes = readSync(descriptor, data, size, data.length - size, size);
          if (!bytes) break;
          size += bytes;
        }
        if (size > maximumTableBytes || size === 0) unavailable();
        return verifiedTable(JSON.parse(data.toString("utf8", 0, size)));
      } finally {
        closeSync(descriptor);
      }
    } catch {
      unavailable();
    }
  }

  writeTable(table: ReadDeliveryTable, initialize = false): void {
    this.assertPaths();
    const data = Buffer.from(JSON.stringify(table));
    if (data.length > maximumTableBytes) unavailable();
    if (initialize) {
      try {
        createPrivateFile(this.#table);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const descriptor = openPhysicalFile(this.#table, constants.O_WRONLY);
    try {
      if (initialize && process.platform === "win32") restrictRemotePath(this.#table);
      writeFileSync(descriptor, data);
      ftruncateSync(descriptor, data.length);
    } finally {
      closeSync(descriptor);
    }
  }

  bindingIdentity(instance: string): string {
    try {
      this.assertPaths();
      const owner = physicalFile(this.#ownerPath(instance), true);
      const table = physicalFile(this.#table);
      return [this.#rootIdentity, this.#directoryIdentity, this.#guardIdentity, owner, table]
        .map((entry) => `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`)
        .join("/");
    } catch {
      unavailable();
    }
  }

  #ownerPath(instance: string): string {
    if (!readDeliveryInstancePattern.test(instance)) unavailable();
    return path.join(this.#directory, `owner-${instance}.lease`);
  }

  #ownedByAnother(file: string): boolean {
    const before = physicalFile(file, true);
    const busy = existingFileLeaseBusy(file);
    if (!sameFile(before, physicalFile(file, true))) unavailable();
    return busy;
  }

  ownerAlive(instance: string): boolean {
    try {
      this.assertPaths();
      return this.#ownedByAnother(this.#ownerPath(instance));
    } catch (error) {
      if (missing(error)) return false;
      unavailable();
    }
  }

  createOwner(instance: string): () => void {
    this.assertPaths();
    const directory = opendirSync(this.#directory);
    const released: string[] = [];
    try {
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        if (entry.name === "guard.lock" || entry.name === "slots-v1") continue;
        if (!ownerPattern.test(entry.name) || released.length >= maximumOwnerFiles) unavailable();
        const file = path.join(this.#directory, entry.name);
        if (this.#ownedByAnother(file)) throw new ReadDeliveryError("busy");
        released.push(file);
      }
    } finally {
      directory.closeSync();
    }
    for (const file of released) {
      if (this.#ownedByAnother(file)) throw new ReadDeliveryError("busy");
      unlinkSync(file);
    }
    const owner = this.#ownerPath(instance);
    createPrivateFile(owner);
    const before = physicalFile(owner, true);
    const release = acquirePortableFileLease(owner);
    try {
      if (!sameFile(before, physicalFile(owner, true))) unavailable();
    } catch (error) {
      release();
      throw error;
    }
    return release;
  }

  removeReleasedOwner(instance: string): void {
    try {
      this.assertPaths();
      const owner = this.#ownerPath(instance);
      if (!this.#ownedByAnother(owner)) unlinkSync(owner);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
}
