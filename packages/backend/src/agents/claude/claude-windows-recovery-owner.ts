import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { safeAgentHomePath } from "../../agent-home";
import { isReparseOrSymlink, nativeBindings } from "../../native-files";
import { resolveClaudeConfig } from "./claude-config";
import { uuidPattern } from "./claude-quit-evidence";

const MAX_REGISTRY_ENTRIES = 1024;
const MAX_REGISTRY_BYTES = 64 * 1024;
const MAX_PROCESSES = 16_384;
const MAX_IMAGE_CHARS = 260;
const MAX_IMAGE_PATH_CHARS = 32_768;
const MAX_COMMAND_BYTES = 64 * 1024;
const SNAP_PROCESSES = 0x00000002;
const QUERY_LIMITED_INFORMATION = 0x1000;
const SYNCHRONIZE = 0x00100000;
const ERROR_NO_MORE_FILES = 18;
const ERROR_INVALID_PARAMETER = 87;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 258;
const WINDOWS_EPOCH_TICKS = 116_444_736_000_000_000n;
const DOTNET_EPOCH_TICKS = 621_355_968_000_000_000n;
const localWindowsPidDomain = `win32:${hostname().toLowerCase()}`;
// ProcessCommandLineInformation returns an inline UNICODE_STRING on supported Windows versions.
// https://github.com/winsiderss/systeminformer/blob/master/phnt/include/ntpsapi.h
const PROCESS_COMMAND_LINE_INFORMATION = 60;
class RecoveryOwnerObservationError extends Error {
  constructor(reason: string) {
    super("claude-owner-check-unavailable", { cause: reason });
  }
}

function windowsProcessBindings() {
  const ffi = nativeBindings();
  const kernel = ffi.load("kernel32.dll");
  const ntdll = ffi.load("ntdll.dll");
  const processEntry = ffi.struct({
    dwSize: "uint32_t",
    cntUsage: "uint32_t",
    th32ProcessID: "uint32_t",
    th32DefaultHeapID: "uintptr_t",
    th32ModuleID: "uint32_t",
    cntThreads: "uint32_t",
    th32ParentProcessID: "uint32_t",
    pcPriClassBase: "int32_t",
    dwFlags: "uint32_t",
    szExeFile: ffi.array("uint16_t", MAX_IMAGE_CHARS),
  });
  const unicodeString = ffi.struct({
    Length: "uint16_t",
    MaximumLength: "uint16_t",
    Buffer: "uintptr_t",
  });
  return {
    snapshot: kernel.func("__stdcall", "CreateToolhelp32Snapshot", "intptr_t", [
      "uint32_t",
      "uint32_t",
    ]),
    first: kernel.func("__stdcall", "Process32FirstW", "int", ["intptr_t", "void *"]),
    next: kernel.func("__stdcall", "Process32NextW", "int", ["intptr_t", "void *"]),
    open: kernel.func("__stdcall", "OpenProcess", "intptr_t", ["uint32_t", "int", "uint32_t"]),
    times: kernel.func("__stdcall", "GetProcessTimes", "int", [
      "intptr_t",
      "void *",
      "void *",
      "void *",
      "void *",
    ]),
    image: kernel.func("__stdcall", "QueryFullProcessImageNameW", "int", [
      "intptr_t",
      "uint32_t",
      "void *",
      "void *",
    ]),
    wait: kernel.func("__stdcall", "WaitForSingleObject", "uint32_t", ["intptr_t", "uint32_t"]),
    close: kernel.func("__stdcall", "CloseHandle", "int", ["intptr_t"]),
    error: kernel.func("__stdcall", "GetLastError", "uint32_t", []),
    query: ntdll.func("__stdcall", "NtQueryInformationProcess", "int32_t", [
      "intptr_t",
      "int",
      "void *",
      "uint32_t",
      "void *",
    ]),
    address: ffi.address,
    entrySize: ffi.sizeof(processEntry),
    pidOffset: ffi.offsetof(processEntry, "th32ProcessID"),
    imageOffset: ffi.offsetof(processEntry, "szExeFile"),
    commandHeaderSize: ffi.sizeof(unicodeString),
    commandPointerOffset: ffi.offsetof(unicodeString, "Buffer"),
    pointerSize: ffi.sizeof("uintptr_t"),
  };
}

type WindowsProcessBindings = ReturnType<typeof windowsProcessBindings>;
let cached: WindowsProcessBindings | undefined;

function readCommandLine(
  api: WindowsProcessBindings,
  handle: number | bigint,
  bytes: Buffer,
  returned: Buffer,
): string | undefined {
  returned.fill(0);
  if (api.query(handle, PROCESS_COMMAND_LINE_INFORMATION, bytes, bytes.length, returned) !== 0)
    return;
  const length = bytes.readUInt16LE(0);
  const count = returned.readUInt32LE(0);
  if (count < api.commandHeaderSize || count > bytes.length || length === 0) return;
  const address =
    api.pointerSize === 8
      ? bytes.readBigUInt64LE(api.commandPointerOffset)
      : BigInt(bytes.readUInt32LE(api.commandPointerOffset));
  const offset = Number(address - api.address(bytes));
  if (
    length % 2 !== 0 ||
    length > bytes.readUInt16LE(2) ||
    offset < api.commandHeaderSize ||
    offset + length > count
  )
    return;
  return bytes.toString("utf16le", offset, offset + length);
}

function registryEntry(file: string) {
  const expected = lstatSync(file, { bigint: true });
  if (
    !expected.isFile() ||
    expected.size > MAX_REGISTRY_BYTES ||
    isReparseOrSymlink(file, expected)
  )
    throw new RecoveryOwnerObservationError("session-registry-entry");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== expected.dev || opened.ino !== expected.ino || !opened.isFile())
      throw new RecoveryOwnerObservationError("session-registry-entry");
    const bytes = Buffer.alloc(MAX_REGISTRY_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
    }
    const after = fstatSync(fd, { bigint: true });
    if (
      length > MAX_REGISTRY_BYTES ||
      after.mtimeNs !== opened.mtimeNs ||
      after.ctimeNs !== opened.ctimeNs ||
      after.size !== opened.size
    )
      throw new RecoveryOwnerObservationError("session-registry-entry");
    const value: unknown = JSON.parse(bytes.toString("utf8", 0, length));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new RecoveryOwnerObservationError("session-registry-entry");
    return value as Record<string, unknown>;
  } finally {
    closeSync(fd);
  }
}

type Registration = {
  sessionId: string;
  pidDomain: unknown;
  processStartedAt?: bigint | null;
  exactProcessStart?: boolean;
};

type RegisteredWriters = {
  entries: ReadonlyMap<number, Registration>;
  unreadable: ReadonlySet<number>;
};

function clockTicks(value: unknown): bigint | undefined {
  if (typeof value === "string" && /^\d{1,19}$/.test(value)) return BigInt(value);
}

function registeredProcessStart(value: Record<string, unknown>) {
  // The native Windows registry uses decimal FILETIME (procStartFt). Its older
  // procStart field had .NET ticks on Windows, including local-clock variants.
  const fileTime = clockTicks(value.procStartFt);
  if (value.procStartFt !== undefined && value.procStartFt !== null)
    return fileTime !== undefined && fileTime > WINDOWS_EPOCH_TICKS
      ? { processStartedAt: (fileTime - WINDOWS_EPOCH_TICKS) * 100n, exactProcessStart: true }
      : { processStartedAt: null };
  const ticks = clockTicks(value.procStart);
  if (ticks !== undefined && ticks > WINDOWS_EPOCH_TICKS) {
    const epoch = ticks > DOTNET_EPOCH_TICKS ? DOTNET_EPOCH_TICKS : WINDOWS_EPOCH_TICKS;
    return { processStartedAt: (ticks - epoch) * 100n };
  }
  return value.procStart === undefined ? {} : { processStartedAt: null };
}

function localRegistrationDomain(pidDomain: unknown): boolean {
  return typeof pidDomain === "string" && pidDomain.toLowerCase() === localWindowsPidDomain;
}

function registeredWriters(environment: NodeJS.ProcessEnv): RegisteredWriters {
  const config = resolveClaudeConfig(environment, environment.HOME ?? homedir());
  if (config.invalid || !/^[a-z]:[\\/]/i.test(config.dir))
    throw new RecoveryOwnerObservationError("session-registry-location");
  const directory = safeAgentHomePath(path.join(config.dir, "sessions"));
  const metadata = lstatSync(directory, { throwIfNoEntry: false });
  const entries = new Map<number, Registration>();
  const unreadable = new Set<number>();
  if (!metadata) return { entries, unreadable };
  if (!metadata.isDirectory()) throw new RecoveryOwnerObservationError("session-registry-location");
  const names = readdirSync(directory);
  if (names.length > MAX_REGISTRY_ENTRIES)
    throw new RecoveryOwnerObservationError("session-registry-limit");
  for (const name of names) {
    if (!/^[1-9]\d{0,9}\.json$/.test(name)) continue;
    const pid = Number(name.slice(0, -5));
    if (pid > 0xffffffff) continue;
    let value: Record<string, unknown>;
    try {
      value = registryEntry(path.join(directory, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable.add(pid);
      continue;
    }
    if (
      value.pid !== pid ||
      typeof value.sessionId !== "string" ||
      !uuidPattern.test(value.sessionId)
    ) {
      unreadable.add(pid);
    } else {
      entries.set(pid, {
        sessionId: value.sessionId.toLowerCase(),
        pidDomain: value.pidDomain,
        ...registeredProcessStart(value),
      });
    }
  }
  return { entries, unreadable };
}

const isClaudeImage = (image?: string) =>
  /^(?:claude|claude-code)(?:-[a-z0-9.-]+)?(?:\.exe(?:\.old(?:\..+)?)?)?$/i.test(image ?? "");
const isRuntimeImage = (image?: string) => /^(?:node|nodejs|bun|deno)\.exe$/i.test(image ?? "");
const isClaudeEntry = (command: string) => /[\\/]@anthropic-ai[\\/]claude-code[\\/]/i.test(command);
const sessionFlags =
  /(?:^|[\s"])(?:--resume|-r|--session-id)"?(?:=|\s+)"?([0-9a-f-]{36})(?=["\s]|$)/gi;

function processSnapshot(api: WindowsProcessBindings): Map<number, string> {
  const entry = Buffer.alloc(api.entrySize);
  const handle = api.snapshot(SNAP_PROCESSES, 0);
  if (!handle || handle === -1 || handle === -1n)
    throw new RecoveryOwnerObservationError("process-snapshot-" + api.error());
  const processes = new Map<number, string>();
  try {
    entry.writeUInt32LE(entry.length);
    let available = api.first(handle, entry);
    while (available) {
      const pid = entry.readUInt32LE(api.pidOffset);
      const image = entry
        .toString("utf16le", api.imageOffset, api.imageOffset + MAX_IMAGE_CHARS * 2)
        .split("\0", 1)[0]
        ?.toLowerCase();
      if (processes.size === MAX_PROCESSES || !image || processes.has(pid))
        throw new RecoveryOwnerObservationError("process-list-incomplete");
      processes.set(pid, image);
      available = api.next(handle, entry);
    }
    const status = api.error();
    if (status !== ERROR_NO_MORE_FILES || !processes.has(process.pid))
      throw new RecoveryOwnerObservationError("process-enumeration-" + status);
    return processes;
  } finally {
    api.close(handle);
  }
}

type OpenProcessObservation =
  | { state: "exited" | "unavailable" }
  | {
      state: "opened";
      image?: string;
      createdAt?: bigint;
      commandReadable: boolean;
      claudeEntry: boolean;
      namesTarget: boolean;
      running: () => boolean | undefined;
      close: () => void;
    };

interface WindowsRecoveryOwnerProbe {
  snapshot: () => ReadonlyMap<number, string>;
  registrations: () => RegisteredWriters;
  open: (pid: number, target: string) => OpenProcessObservation;
}

function observeWindowsProcesses(api: WindowsProcessBindings) {
  const imageBytes = Buffer.alloc(MAX_IMAGE_PATH_CHARS * 2);
  const imageLength = Buffer.alloc(4);
  const times = Array.from({ length: 4 }, () => Buffer.alloc(8));
  const commandBytes = Buffer.alloc(api.commandHeaderSize + MAX_COMMAND_BYTES);
  const returned = Buffer.alloc(4);
  return (pid: number, target: string): OpenProcessObservation => {
    const handle = api.open(QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid);
    if (!handle)
      return { state: api.error() === ERROR_INVALID_PARAMETER ? "exited" : "unavailable" };
    const close = () => api.close(handle);
    try {
      imageLength.writeUInt32LE(MAX_IMAGE_PATH_CHARS);
      const copied = api.image(handle, 0, imageBytes, imageLength);
      const length = imageLength.readUInt32LE(0);
      const image =
        copied && length > 0 && length < MAX_IMAGE_PATH_CHARS
          ? path.win32.basename(imageBytes.toString("utf16le", 0, length * 2)).toLowerCase()
          : undefined;
      const created = api.times(handle, ...times) !== 0 ? times[0]!.readBigUInt64LE(0) : 0n;
      const command = readCommandLine(api, handle, commandBytes, returned);
      return {
        state: "opened",
        image,
        createdAt:
          created > WINDOWS_EPOCH_TICKS ? (created - WINDOWS_EPOCH_TICKS) * 100n : undefined,
        commandReadable: Boolean(command?.trim()),
        claudeEntry: Boolean(command && isClaudeEntry(command)),
        namesTarget: Boolean(
          command &&
          Array.from(command.matchAll(sessionFlags)).some(
            (match) => match[1]!.toLowerCase() === target,
          ),
        ),
        running: () => {
          const result = api.wait(handle, 0);
          if (result === WAIT_TIMEOUT) return true;
          if (result === WAIT_OBJECT_0) return false;
        },
        close,
      };
    } catch (error) {
      close();
      throw error;
    } finally {
      commandBytes.fill(0);
    }
  };
}

function currentRegistration(registry: RegisteredWriters, pid: number, createdAt?: bigint) {
  const entry = registry.entries.get(pid);
  if (
    entry &&
    createdAt !== undefined &&
    entry.exactProcessStart &&
    localRegistrationDomain(entry.pidDomain) &&
    entry.processStartedAt !== createdAt
  )
    return;
  return entry;
}

function confirmsOtherSession(
  first: Registration | undefined,
  latest: Registration | undefined,
  createdAt: bigint | undefined,
  target: string,
): boolean {
  // Exclusion needs the current registered session on the same live process.
  // A path, file write time, or launch argument alone cannot establish this.
  return (
    createdAt !== undefined &&
    first !== undefined &&
    latest !== undefined &&
    localRegistrationDomain(first.pidDomain) &&
    localRegistrationDomain(latest.pidDomain) &&
    first.processStartedAt === createdAt &&
    latest.processStartedAt === createdAt &&
    first.sessionId === latest.sessionId &&
    latest.sessionId !== target
  );
}

/** A read-only proof shared by the native bindings and the process handle tests. */
export function verifyWindowsRecoveryOwner(target: string, probe: WindowsRecoveryOwnerProbe): void {
  const firstRegistry = probe.registrations();
  const firstSnapshot = probe.snapshot();
  const observed = new Map<number, OpenProcessObservation>();
  const inspect = (pid: number) => {
    if (pid !== 0 && pid !== process.pid) observed.set(pid, probe.open(pid, target));
  };
  try {
    for (const pid of firstSnapshot.keys()) inspect(pid);
    // A retained handle prevents its PID being reused while we read the registry. A second
    // snapshot also covers replacement of an inaccessible PID and arrivals during the scan.
    const latestSnapshot = probe.snapshot();
    for (const pid of latestSnapshot.keys()) {
      if (observed.get(pid)?.state !== "opened") inspect(pid);
    }
    const latestRegistry = probe.registrations();
    for (const registry of [firstRegistry, latestRegistry])
      for (const entry of registry.entries.values())
        if (
          entry.sessionId === target &&
          entry.pidDomain !== undefined &&
          entry.pidDomain !== "win32" &&
          !localRegistrationDomain(entry.pidDomain)
        )
          throw new RecoveryOwnerObservationError("session-registry-foreign-pid");
    // A registration may appear after both process snapshots. Check its PID directly even
    // if it wasn't enumerated, and don't discard an unreadable new entry as unrelated.
    for (const [pid, entry] of latestRegistry.entries)
      if (entry.sessionId === target && observed.get(pid)?.state !== "opened") inspect(pid);
    for (const pid of latestRegistry.unreadable)
      if (!firstRegistry.unreadable.has(pid) && observed.get(pid)?.state !== "opened") inspect(pid);

    // An open handle pins its PID, but ACCESS_DENIED does not. Sample the process
    // list again after all opens to catch reuse that the second snapshot missed.
    // Stable inaccessible system rows are expected on Windows (e.g. CSRSS).
    const lastSnapshot = [...observed.values()].some(({ state }) => state !== "opened")
      ? probe.snapshot()
      : latestSnapshot;
    let uncertain = [...lastSnapshot.keys()].some(
      (pid) => pid !== 0 && pid !== process.pid && !observed.has(pid),
    )
      ? "process-identity"
      : undefined;
    for (const [pid, observation] of observed) {
      if (observation.state === "exited") {
        if (lastSnapshot.has(pid)) uncertain = "process-identity";
        continue;
      }
      const firstImage = firstSnapshot.get(pid);
      const intermediateImage = latestSnapshot.get(pid);
      const latestImage = lastSnapshot.get(pid);
      const possibleImage = [firstImage, intermediateImage, latestImage].some(
        (image) => isClaudeImage(image) || isRuntimeImage(image),
      );
      const unreadable = firstRegistry.unreadable.has(pid) || latestRegistry.unreadable.has(pid);
      if (observation.state !== "opened") {
        if (
          possibleImage ||
          firstRegistry.entries.has(pid) ||
          latestRegistry.entries.has(pid) ||
          unreadable ||
          (latestImage !== undefined &&
            (firstImage !== latestImage || intermediateImage !== latestImage))
        )
          uncertain = "process-identity";
        continue;
      }
      const running = observation.running();
      if (running === false) continue;
      const first = currentRegistration(firstRegistry, pid, observation.createdAt);
      const latest = currentRegistration(latestRegistry, pid, observation.createdAt);
      if (first?.sessionId === target || latest?.sessionId === target)
        throw new Error("claude-owner-busy");
      if (unreadable) uncertain = "session-registry-entry";
      const sameLiveProcess =
        running === true &&
        observation.createdAt !== undefined &&
        latestImage !== undefined &&
        latestImage === observation.image;
      const claude = isClaudeImage(observation.image) || observation.claudeEntry;
      if (
        (first || latest || claude) &&
        sameLiveProcess &&
        observation.commandReadable &&
        !unreadable &&
        confirmsOtherSession(first, latest, observation.createdAt, target)
      )
        continue;
      // Interactive /resume updates the registered session, while launch arguments remain stale.
      if (observation.namesTarget || (claude && sameLiveProcess && observation.commandReadable))
        throw new Error("claude-owner-busy");
      if (
        first ||
        latest ||
        claude ||
        (!sameLiveProcess && (possibleImage || firstImage !== latestImage)) ||
        (!observation.commandReadable && isRuntimeImage(observation.image))
      )
        uncertain = "process-identity";
    }
    if (uncertain) throw new RecoveryOwnerObservationError(uncertain);
  } finally {
    for (const observation of observed.values())
      if (observation.state === "opened") observation.close();
  }
}

/** Reconciliation-only observation. The managed writer's own exit proof comes from its Job. */
export async function ensureNoWindowsClaudeRecoveryOwner(
  environment: NodeJS.ProcessEnv,
  nativeId: string,
): Promise<void> {
  if (process.platform !== "win32" || !uuidPattern.test(nativeId))
    throw new RecoveryOwnerObservationError("invalid-probe-target");
  const target = nativeId.toLowerCase();
  try {
    const api = (cached ??= windowsProcessBindings());
    verifyWindowsRecoveryOwner(target, {
      snapshot: () => processSnapshot(api),
      registrations: () => registeredWriters(environment),
      open: observeWindowsProcesses(api),
    });
  } catch (error) {
    if (
      error instanceof RecoveryOwnerObservationError ||
      (error instanceof Error && error.message === "claude-owner-busy")
    )
      throw error;
    // Neither process arguments nor native and filesystem exception text are diagnostics.
    throw new RecoveryOwnerObservationError("process-scan");
  }
}
