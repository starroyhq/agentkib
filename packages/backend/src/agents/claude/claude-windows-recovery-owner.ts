import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { safeAgentHomePath } from "../../agent-home";
import { isReparseOrSymlink, nativeBindings } from "../../native-files";
import { resolveClaudeConfig } from "./claude-config";
import { uuidPattern } from "./claude-quit-evidence";

const MAX_REGISTRY_ENTRIES = 1024;
const MAX_REGISTRY_BYTES = 64 * 1024;
const MAX_PROCESSES = 16_384;
const MAX_IMAGE_CHARS = 260;
const MAX_COMMAND_BYTES = 64 * 1024;
const SNAP_PROCESSES = 0x00000002;
const QUERY_LIMITED_INFORMATION = 0x1000;
const SYNCHRONIZE = 0x00100000;
const ERROR_NO_MORE_FILES = 18;
const ERROR_INVALID_PARAMETER = 87;
const WAIT_OBJECT_0 = 0;
// ProcessCommandLineInformation returns an inline UNICODE_STRING on supported Windows versions.
// https://github.com/winsiderss/systeminformer/blob/master/phnt/include/ntpsapi.h
const PROCESS_COMMAND_LINE_INFORMATION = 60;
const EXITED = Symbol("process-exited");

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
  pid: number,
  bytes: Buffer,
  returned: Buffer,
): string | typeof EXITED | undefined {
  const handle = api.open(QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid);
  if (!handle) return api.error() === ERROR_INVALID_PARAMETER ? EXITED : undefined;
  try {
    returned.fill(0);
    const status = api.query(
      handle,
      PROCESS_COMMAND_LINE_INFORMATION,
      bytes,
      bytes.length,
      returned,
    );
    if (status !== 0) return api.wait(handle, 0) === WAIT_OBJECT_0 ? EXITED : undefined;
    const length = bytes.readUInt16LE(0);
    const count = returned.readUInt32LE(0);
    if (count < api.commandHeaderSize || count > bytes.length) return undefined;
    if (length === 0) return "";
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
      return undefined;
    return bytes.toString("utf16le", offset, offset + length);
  } finally {
    api.close(handle);
  }
}

function registryEntry(file: string): Record<string, unknown> {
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
    if (length > MAX_REGISTRY_BYTES)
      throw new RecoveryOwnerObservationError("session-registry-entry");
    const value: unknown = JSON.parse(bytes.toString("utf8", 0, length));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new RecoveryOwnerObservationError("session-registry-entry");
    return value as Record<string, unknown>;
  } finally {
    closeSync(fd);
  }
}

function registeredWriters(environment: NodeJS.ProcessEnv, nativeId: string) {
  const config = resolveClaudeConfig(environment, environment.HOME ?? homedir());
  if (config.invalid || !/^[a-z]:[\\/]/i.test(config.dir))
    throw new RecoveryOwnerObservationError("session-registry-location");
  const directory = safeAgentHomePath(path.join(config.dir, "sessions"));
  const metadata = lstatSync(directory, { throwIfNoEntry: false });
  const registered = new Set<number>();
  const unreadable = new Set<number>();
  if (!metadata) return { registered, unreadable };
  if (!metadata.isDirectory()) throw new RecoveryOwnerObservationError("session-registry-location");
  const names = readdirSync(directory);
  if (names.length > MAX_REGISTRY_ENTRIES)
    throw new RecoveryOwnerObservationError("session-registry-limit");
  for (const name of names) {
    if (!/^[1-9]\d{0,9}\.json$/.test(name)) continue;
    const pid = Number(name.slice(0, -5));
    if (pid > 0xffffffff) continue;
    let entry: Record<string, unknown>;
    try {
      entry = registryEntry(path.join(directory, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable.add(pid);
      continue;
    }
    if (entry.pid !== pid || typeof entry.sessionId !== "string") {
      unreadable.add(pid);
    } else if (entry.sessionId.toLowerCase() === nativeId) {
      if (entry.pidDomain !== undefined && entry.pidDomain !== "win32")
        throw new RecoveryOwnerObservationError("session-registry-foreign-pid");
      registered.add(pid);
    }
  }
  return { registered, unreadable };
}

type RegisteredWriters = ReturnType<typeof registeredWriters>;

function hasLiveWriter(api: WindowsProcessBindings, target: string, registry: RegisteredWriters) {
  const entry = Buffer.alloc(api.entrySize);
  const bytes = Buffer.alloc(api.commandHeaderSize + MAX_COMMAND_BYTES);
  const returned = Buffer.alloc(4);
  const handle = api.snapshot(SNAP_PROCESSES, 0);
  if (!handle || handle === -1 || handle === -1n)
    throw new RecoveryOwnerObservationError("process-snapshot-" + api.error());
  let sawSelf = false;
  let count = 0;
  let uncertain: string | undefined;
  try {
    entry.writeUInt32LE(entry.length);
    let available = api.first(handle, entry);
    while (available) {
      const pid = entry.readUInt32LE(api.pidOffset);
      const image = entry
        .toString("utf16le", api.imageOffset, api.imageOffset + MAX_IMAGE_CHARS * 2)
        .split("\0", 1)[0]
        ?.toLowerCase();
      if (++count > MAX_PROCESSES || !image)
        throw new RecoveryOwnerObservationError("process-list-incomplete");
      if (pid === process.pid) {
        sawSelf = true;
      } else if (pid !== 0) {
        // These executables can move between sessions without changing their command line.
        if (registry.registered.has(pid) || /^(?:claude|claude-code)(?:\.exe)?$/.test(image))
          return true;
        if (registry.unreadable.has(pid)) uncertain = "session-registry-entry";
        const command = readCommandLine(api, pid, bytes, returned);
        if (typeof command === "string" && command.trim()) {
          if (/[\\/]@anthropic-ai[\\/]claude-code[\\/]/i.test(command)) return true;
          if (
            command.toLowerCase().includes(target) &&
            /(^|[\s"'=])(?:--resume|-r|--session-id)([\s"'=]|$)/i.test(command)
          )
            return true;
        } else if (command !== EXITED && /^(?:node|nodejs|bun|deno)\.exe$/.test(image)) {
          // Protected system processes may be unreadable. Known CLI runtimes remain candidates.
          uncertain = "process-command-line";
        }
      }
      available = api.next(handle, entry);
    }
    const status = api.error();
    if (status !== ERROR_NO_MORE_FILES || !sawSelf)
      throw new RecoveryOwnerObservationError("process-enumeration-" + status);
    if (uncertain) throw new RecoveryOwnerObservationError(uncertain);
    return false;
  } finally {
    bytes.fill(0);
    api.close(handle);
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
  let stage = "session-registry";
  let busy: boolean;
  try {
    const registry = registeredWriters(environment, target);
    stage = "process-bindings";
    const api = (cached ??= windowsProcessBindings());
    stage = "process-scan";
    busy = hasLiveWriter(api, target, registry);
  } catch (error) {
    if (error instanceof RecoveryOwnerObservationError) throw error;
    // Neither process arguments nor native and filesystem exception text are diagnostics.
    throw new RecoveryOwnerObservationError(stage);
  }
  if (busy) throw new Error("claude-owner-busy");
}
