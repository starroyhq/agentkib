import { execFileSync, type ChildProcess } from "node:child_process";
import {
  createNativeProcessStopPort,
  nativeProcessStopEntered,
  type NativeProcessStop,
} from "./native-process";
import { nativeBindings } from "./native-files";

type Identity = { pid: number; seconds: bigint; micros: bigint };
export type MacOwnedExitEvidence = Array<[pid: number, seconds: string, micros: string]>;
type ProcessInfo = {
  identity: Identity;
  parent: number;
  uid: number;
  group: number;
  status: number;
};
const BSD_INFO_SIZE = 136;
const MAX_PROCESSES = 4096;
const SZOMB = 5;
const SSTOP = 4;
const PROCESS_SCAN_BUFFER_LIMIT = 4 * 1024 * 1024;
const CTL_KERN = 1;
const KERN_PROCARGS2 = 49;

let api:
  | {
      info: (pid: number, flavor: number, arg: bigint, buffer: Buffer, size: number) => number;
      children: (pid: number, buffer: Buffer, size: number) => number;
      group: (type: number, group: number, buffer: Buffer, size: number) => number;
      executable: (pid: number, buffer: Buffer, size: number) => number;
      sysctl: (
        mib: Buffer,
        count: number,
        output: Buffer | null,
        length: Buffer,
        input: null,
        inputLength: number,
      ) => number;
      errno: () => number;
      clearErrno: () => void;
    }
  | undefined;

function procApi() {
  if (api) return api;
  const ffi = nativeBindings();
  const proc = ffi.load("/usr/lib/libproc.dylib");
  const system = ffi.load("/usr/lib/libSystem.B.dylib");
  const errnoPointer = system.func("int *__error()");
  const errnoAddress = errnoPointer();
  api = {
    info: proc.func(
      "int proc_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int buffersize)",
    ),
    children: proc.func("int proc_listchildpids(int ppid, void *buffer, int buffersize)"),
    group: proc.func(
      "int proc_listpids(uint32_t type, uint32_t group, void *buffer, int buffersize)",
    ),
    executable: proc.func("int proc_pidpath(int pid, void *buffer, uint32_t size)"),
    sysctl: system.func(
      "int sysctl(int *name, unsigned int namelen, void *oldp, size_t *oldlenp, void *newp, size_t newlen)",
    ),
    errno: () => ffi.decode(errnoAddress, "int"),
    clearErrno: () => ffi.encode(errnoAddress, "int", 0),
  };
  return api;
}

/**
 * A process's birth identity, or null when there is none to read. macOS answers ESRCH for a
 * process that is gone and also for one that has exited without being reaped yet (measured on
 * macOS 27.0.1), while `proc_listchildpids` still lists the latter under its parent.
 */
function info(pid: number): ProcessInfo | null {
  const native = procApi();
  const bytes = Buffer.alloc(BSD_INFO_SIZE);
  native.clearErrno();
  const count = native.info(pid, 3, 0n, bytes, bytes.length);
  if (count === 0 && native.errno() === 3) return null; // ESRCH
  if (count !== BSD_INFO_SIZE) throw new Error("incomplete process identity");
  const foundPid = bytes.readUInt32LE(12);
  const parent = bytes.readUInt32LE(16);
  const status = bytes.readUInt32LE(4);
  const seconds = bytes.readBigUInt64LE(120);
  const micros = bytes.readBigUInt64LE(128);
  if (foundPid !== pid || seconds === 0n || micros >= 1_000_000n)
    throw new Error("invalid process identity");
  return {
    identity: { pid: foundPid, seconds, micros },
    parent,
    uid: bytes.readUInt32LE(20),
    group: bytes.readUInt32LE(100),
    status,
  };
}

function sameIdentity(left: Identity, right: Identity): boolean {
  return left.pid === right.pid && left.seconds === right.seconds && left.micros === right.micros;
}

function readExecutableObservation(pid: number, checkOwner: boolean) {
  const first = info(pid);
  if (!first || (checkOwner && first.status === SZOMB)) return null;
  const executable = Buffer.alloc(4096);
  const size = procApi().executable(pid, executable, executable.length);
  const end = executable.indexOf(0);
  const latest = info(pid);
  if (!latest || (checkOwner && latest.status === SZOMB)) return null;
  if (
    !sameIdentity(first.identity, latest.identity) ||
    first.group !== latest.group ||
    (checkOwner && (first.parent !== latest.parent || first.uid !== latest.uid)) ||
    size <= 0 ||
    end <= 0
  )
    throw new Error("process executable identity unavailable");
  return {
    identity: {
      pid,
      pgid: latest.group,
      startTime: `${latest.identity.seconds}:${latest.identity.micros}`,
      executable: executable.toString("utf8", 0, end),
    },
    ppid: latest.parent,
    uid: latest.uid,
  };
}

/** Kernel birth and executable identity, with a second read to reject a PID change in flight. */
export function macProcessExecutableIdentity(pid: number) {
  return readExecutableObservation(pid, false)?.identity ?? null;
}

/** A live process's identity, including its effective uid and current parent. */
export function macProcessObservation(pid: number) {
  const row = readExecutableObservation(pid, true);
  return row ? { ...row.identity, ppid: row.ppid, uid: row.uid } : null;
}

export function macProcessList() {
  if (process.platform !== "darwin") throw new Error("process enumeration unavailable");
  const output = execFileSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,stat=,uid="], {
    encoding: "utf8",
    env: { LC_ALL: "C" },
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 1500,
    maxBuffer: PROCESS_SCAN_BUFFER_LIMIT,
  });
  const seen = new Set<number>();
  const rows = output
    .trim()
    .split("\n")
    .map((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+([HIRSTUZ?][A-Za-z+<>]*)\s+(-?\d+)\s*$/.exec(line);
      if (!match) throw new Error("invalid process list");
      const [, rawPid, rawParent, state, rawUid] = match;
      const [pid, ppid, uid] = [Number(rawPid), Number(rawParent), Number(rawUid)];
      // Darwin ps renders the uid_t as signed, including -2 for nobody.
      if (
        pid < 1 ||
        pid > 0x7fffffff ||
        ppid > 0x7fffffff ||
        uid < -0x80000000 ||
        uid > 0xffffffff ||
        seen.has(pid)
      )
        throw new Error("invalid process list");
      seen.add(pid);
      return { pid, ppid, uid: uid >>> 0, zombie: state!.startsWith("Z") };
    });
  if (!seen.has(process.pid)) throw new Error("incomplete process list");
  return rows;
}

function decodeProcessArguments(bytes: Buffer): string[] {
  if (bytes.length < 5) throw new Error("invalid process arguments");
  const count = bytes.readInt32LE();
  const pathEnd = bytes.indexOf(0, 4);
  if (pathEnd < 5) throw new Error("invalid process arguments");
  // XNU pads the exec path to a pointer-width boundary before the argv strings. The returned
  // leading argc remains four bytes. Skipping every NUL would swallow an empty first argument.
  const pathBytes = pathEnd + 1 - 4; // omit the leading argc and include the terminator
  let offset = 4 + Math.ceil(pathBytes / 8) * 8;
  if (
    count < 1 ||
    count > bytes.length - offset ||
    bytes.subarray(pathEnd, offset).some((byte) => byte !== 0)
  )
    throw new Error("invalid process arguments");
  const decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });
  const args: string[] = [];
  for (let index = 0; index < count; index++) {
    const end = bytes.indexOf(0, offset);
    if (end === -1) throw new Error("invalid process arguments");
    args.push(decoder.decode(bytes.subarray(offset, end)));
    offset = end + 1;
  }
  return args;
}

type MacProcessObservation = NonNullable<ReturnType<typeof macProcessObservation>>;

function verifyArgumentOwner(expected: MacProcessObservation): boolean {
  const current = macProcessObservation(expected.pid);
  if (!current) return false;
  if (
    current.startTime !== expected.startTime ||
    current.executable !== expected.executable ||
    current.pgid !== expected.pgid ||
    current.ppid !== expected.ppid ||
    current.uid !== expected.uid
  )
    throw new Error("process changed during argument observation");
  return true;
}

/** ps identifies candidate PIDs, but flattens spaces between argv entries. Query XNU for
 * NUL-delimited argv and verify that the PID still names the same process around the read. */
export function macProcessArguments(expected: MacProcessObservation): string[] | null {
  if (!verifyArgumentOwner(expected)) return null;
  const { sysctl } = procApi();
  const mib = Buffer.alloc(12);
  mib.writeInt32LE(CTL_KERN);
  mib.writeInt32LE(KERN_PROCARGS2, 4);
  mib.writeInt32LE(expected.pid, 8);
  const length = Buffer.alloc(8);
  const sized = sysctl(mib, 3, null, length, null, 0);
  const size = Number(length.readBigUInt64LE());
  if (sized !== 0 || size < 5 || size > PROCESS_SCAN_BUFFER_LIMIT) {
    if (!verifyArgumentOwner(expected)) return null;
    throw new Error("process arguments unavailable");
  }

  const bytes = Buffer.alloc(size);
  try {
    const read = sysctl(mib, 3, bytes, length, null, 0);
    if (!verifyArgumentOwner(expected)) return null;
    const used = Number(length.readBigUInt64LE());
    if (read !== 0 || used > size) throw new Error("process arguments unavailable");
    return decodeProcessArguments(bytes.subarray(0, used));
  } finally {
    // The raw response can contain environment variables after argv.
    bytes.fill(0);
  }
}

function alive(identity: Identity): boolean {
  const current = info(identity.pid);
  return current !== null && sameIdentity(current.identity, identity) && current.status !== SZOMB;
}

function groupLeaderIsReused(root: Identity): boolean {
  const leader = info(root.pid);
  return !!leader && leader.group === root.pid && !sameIdentity(leader.identity, root);
}

export type MacOwnedIdentity = MacOwnedExitEvidence[number];

export function isMacOwnedIdentity(value: unknown): value is MacOwnedIdentity {
  if (!Array.isArray(value) || value.length !== 3) return false;
  const [pid, seconds, micros] = value;
  return (
    Number.isInteger(pid) &&
    pid >= 2 &&
    pid <= 0x7fffffff &&
    typeof seconds === "string" &&
    /^[1-9][0-9]{0,19}$/.test(seconds) &&
    typeof micros === "string" &&
    /^[0-9]{1,6}$/.test(micros)
  );
}

function tuple({ pid, seconds, micros }: Identity): MacOwnedIdentity {
  return [pid, String(seconds), String(micros)];
}

/** Read the leader's old process group by kernel identity, not by executable title. */
export function macOwnedGroupRemainders(
  root: MacOwnedIdentity,
  fencedAt: number,
): MacOwnedExitEvidence {
  const [group, seconds, micros] = root;
  const started = BigInt(seconds) * 1_000_000n + BigInt(micros);
  const fence = BigInt(fencedAt) * 1_000n + 999n;
  if (fence < started) throw new Error("process group fence predates root");
  const native = procApi();
  const buffer = Buffer.alloc(MAX_PROCESSES * 4);
  native.clearErrno();
  const bytes = native.group(2, group, buffer, buffer.length); // PROC_PGRP_ONLY
  if (
    bytes < 0 ||
    bytes >= buffer.length ||
    bytes % 4 !== 0 ||
    (bytes === 0 && native.errno() !== 0)
  )
    throw new Error("process group observation unavailable");
  const remaining: MacOwnedExitEvidence = [];
  for (let offset = 0; offset < bytes; offset += 4) {
    const pid = buffer.readInt32LE(offset);
    if (pid < 2) throw new Error("invalid process group member");
    const row = info(pid);
    if (row?.group !== group || row.status === SZOMB) continue;
    const birth = row.identity.seconds * 1_000_000n + row.identity.micros;
    if (pid === group && birth !== started) throw new Error("process group identity changed");
    if (birth >= started && birth <= fence) remaining.push(tuple(row.identity));
  }
  return remaining;
}

export function stopMacOwnedGroupRemainders(
  root: MacOwnedIdentity,
  remaining: MacOwnedExitEvidence,
): void {
  const [pid, seconds, micros] = root;
  if (groupLeaderIsReused({ pid, seconds: BigInt(seconds), micros: BigInt(micros) }))
    throw new Error("process group identity changed");
  for (const [pid, seconds, micros] of remaining) {
    const row = info(pid);
    if (
      row?.group === root[0] &&
      row.identity.seconds === BigInt(seconds) &&
      row.identity.micros === BigInt(micros)
    )
      signal(row.identity, "SIGKILL");
  }
}

/** Only the captured kill set can be rechecked, including after the host restarts. */
export function macOwnedExitConfirmed(value: unknown): boolean {
  if (
    process.platform !== "darwin" ||
    !Array.isArray(value) ||
    !value.length ||
    value.length > MAX_PROCESSES
  )
    return false;
  const seen = new Set<number>();
  return value.every((row) => {
    if (!isMacOwnedIdentity(row)) return false;
    const [pid, seconds, micros] = row;
    if (seen.has(pid)) return false;
    seen.add(pid);
    return !alive({ pid, seconds: BigInt(seconds), micros: BigInt(micros) });
  });
}

function children(pid: number): number[] {
  const native = procApi();
  let capacity = 32;
  for (;;) {
    const buffer = Buffer.alloc(capacity * 4);
    native.clearErrno();
    const count = native.children(pid, buffer, buffer.length);
    const error = native.errno();
    if (count < 0 || (count === 0 && error !== 0))
      throw new Error(`process child enumeration failed (${error || "unknown"})`);
    if (count < capacity) {
      const result = Array.from({ length: count }, (_, index) => buffer.readInt32LE(index * 4));
      if (result.some((child) => child <= 1)) throw new Error("invalid child PID");
      return result;
    }
    if (capacity >= MAX_PROCESSES) throw new Error("process tree exceeds cleanup capacity");
    capacity *= 2;
  }
}

const signalProcess = createNativeProcessStopPort(
  (target: { identity: Identity; name: NodeJS.Signals }) => ({
    ...target,
    identity: { ...target.identity },
  }),
  ({ identity, name }) => {
    try {
      process.kill(identity.pid, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  },
);

function signal(
  identity: Identity,
  name: NodeJS.Signals,
  stop: NativeProcessStop = "cleanup",
  owner = identity as object,
): void {
  if (!alive(identity)) return;
  signalProcess(stop, owner, { identity, name }, () => {
    if (!alive(identity)) throw new Error("owned process identity changed");
  });
}

/** Captures descendants by kernel birth identity and confirms termination, including detached children. */
export class MacOwnedProcessTree {
  readonly #root: Identity;
  readonly #known = new Map<number, Identity>();
  #exitEvidence?: MacOwnedExitEvidence;

  private constructor(root: Identity) {
    this.#root = root;
    this.#known.set(root.pid, root);
  }

  static attach(child: ChildProcess): MacOwnedProcessTree {
    if (!child.pid) throw new Error("owned process has no PID");
    const root = info(child.pid);
    if (!root) throw new Error("owned root disappeared");
    return new MacOwnedProcessTree(root.identity);
  }

  static hasLiveRoot(tree: unknown): boolean {
    try {
      return tree instanceof MacOwnedProcessTree && tree.rootRunning();
    } catch {
      return false;
    }
  }

  static rootExitConfirmed(tree: unknown): boolean {
    try {
      return tree instanceof MacOwnedProcessTree && !tree.rootRunning();
    } catch {
      return false;
    }
  }

  rootRunning(): boolean {
    return alive(this.#root);
  }

  rootIdentity(): MacOwnedIdentity {
    return tuple(this.#root);
  }

  refresh(): void {
    if (!alive(this.#root)) throw new Error("owned root exited before complete capture");
    const queue = [this.#root];
    const visited = new Set<number>();
    for (let offset = 0; offset < queue.length; offset++) {
      const parent = queue[offset]!;
      if (!alive(parent)) throw new Error("owned parent exited during capture");
      for (const pid of children(parent.pid)) {
        const child = info(pid);
        // Listed but with nothing to read: it has exited. Nothing of it is left to own.
        if (!child) continue;
        if (child.parent !== parent.pid || !alive(parent))
          throw new Error("process parent changed during capture");
        const old = this.#known.get(pid);
        if (old && !sameIdentity(old, child.identity)) throw new Error("child PID reused");
        this.#known.set(pid, child.identity);
        if (!visited.has(pid)) {
          visited.add(pid);
          queue.push(child.identity);
        }
        if (queue.length > MAX_PROCESSES) throw new Error("process tree exceeds cleanup capacity");
      }
    }
  }

  async terminate(child: ChildProcess, stop: NativeProcessStop): Promise<void> {
    let failure: unknown;
    let refused = false;
    const send = (identity: Identity, name: NodeJS.Signals) => {
      const first = stop !== "cleanup" && !nativeProcessStopEntered(stop);
      try {
        signal(identity, name, first ? stop : "cleanup", this);
      } catch (error) {
        refused = first && !nativeProcessStopEntered(stop);
        throw error;
      }
    };
    const recordFailure = (error: unknown) => {
      if (refused) throw error;
      failure ??= error;
    };
    if (!this.#exitEvidence) {
      try {
        this.#freeze(send);
      } catch (error) {
        recordFailure(error);
      }
      for (const identity of this.#known.values()) {
        if (identity.pid === this.#root.pid) continue;
        try {
          send(identity, "SIGKILL");
        } catch (error) {
          recordFailure(error);
        }
      }
      try {
        send(this.#root, "SIGKILL");
      } catch (error) {
        recordFailure(error);
      }
      // Incomplete capture or a failed signal never supplies a proof for a later reader.
      if (failure === undefined) this.#exitEvidence = [...this.#known.values()].map(tuple);
    }
    try {
      await this.#confirmExit(child, Date.now() + 2000);
    } catch (error) {
      failure ??= error;
    }
    if (failure) throw failure;
  }

  exitEvidence(): MacOwnedExitEvidence | undefined {
    return this.#exitEvidence;
  }

  #freeze(send: (identity: Identity, name: NodeJS.Signals) => void): void {
    if (!alive(this.#root)) throw new Error("owned root exited before frozen capture");
    const queue = [
      this.#root,
      ...[...this.#known.values()].filter((item) => item.pid !== this.#root.pid),
    ];
    const deadline = Date.now() + 2000;
    const frozen = new Set<number>();
    for (let offset = 0; offset < queue.length; offset++) {
      if (Date.now() >= deadline) throw new Error("process tree freeze deadline exceeded");
      const parent = queue[offset]!;
      if (frozen.has(parent.pid)) continue;
      if (!alive(parent)) throw new Error("owned parent exited before frozen capture");
      send(parent, "SIGSTOP");
      const localDeadline = Math.min(deadline, Date.now() + 300);
      for (;;) {
        const current = info(parent.pid);
        if (!current) throw new Error("process disappeared before freeze");
        if (!sameIdentity(current.identity, parent))
          throw new Error("process identity changed before freeze");
        if (current.status === SSTOP) break;
        if (current.status === SZOMB || Date.now() >= localDeadline)
          throw new Error("process freeze unconfirmed");
        sleepSync(5);
      }
      frozen.add(parent.pid);
      for (const pid of children(parent.pid)) {
        const child = info(pid);
        // Listed but with nothing to read: it exited before its frozen parent could reap it,
        // which Claude Code is in for a moment after every short command it runs (`git` at
        // startup). It runs nothing and can start nothing, so there is nothing to stop or to
        // wait for; what it started earlier left this tree when it exited, as with any child
        // that ended before the capture.
        if (!child) continue;
        if (child.parent !== parent.pid) throw new Error("child ownership changed");
        const previous = this.#known.get(pid);
        if (previous && !sameIdentity(previous, child.identity))
          throw new Error("child PID reused");
        this.#known.set(pid, child.identity);
        if (!frozen.has(pid)) queue.push(child.identity);
        if (this.#known.size > MAX_PROCESSES || queue.length > MAX_PROCESSES * 2)
          throw new Error("process tree exceeds cleanup capacity");
      }
    }
  }

  async #confirmExit(child: ChildProcess, deadline: number): Promise<void> {
    let failure: unknown;
    for (;;) {
      let any = false;
      for (const identity of this.#known.values()) {
        try {
          if (alive(identity)) any = true;
        } catch (error) {
          failure ??= error;
          any = true;
        }
      }
      const reaped = child.exitCode !== null || child.signalCode !== null;
      if (!any && reaped) break;
      if (Date.now() >= deadline) {
        failure ??= new Error(
          reaped ? "owned process exit unconfirmed" : "owned root exit unconfirmed",
        );
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    if (failure) throw failure;
  }
}

function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}
