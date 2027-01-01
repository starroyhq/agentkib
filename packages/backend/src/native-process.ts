import { createEffectPort, EffectNotEntered } from "./managed/effect-port";
import { withEffectPreparation, type EffectSourceCheck } from "./managed/effect-permission";
import { setTimeout as delay } from "node:timers/promises";
import { nativeBindings } from "./native-files";

declare const processStopGrant: unique symbol;
declare const processStopTarget: unique symbol;
export type ProcessStopPermit = { readonly [processStopGrant]: true };
type BoundProcessStop = { readonly [processStopTarget]: true };
export type NativeProcessStop = "cleanup" | BoundProcessStop;

type ProcessAction = {
  check: EffectSourceCheck;
  bound: boolean;
  entered: boolean;
  refused: boolean;
};
const processActions = new WeakMap<ProcessStopPermit, ProcessAction>();
const processTargets = new WeakMap<
  BoundProcessStop,
  {
    action: ProcessAction;
    owner: object;
    target: EffectSourceCheck;
    started(): void;
  }
>();
const refuseStop = () => new Error("not-dispatched");

/** The source is fixed before selection reaches the owned process adapter. */
export function issueProcessStop(
  source: EffectSourceCheck,
  prepare?: () => void,
): ProcessStopPermit {
  if (typeof source !== "function") throw refuseStop();
  const permit = Object.freeze({}) as ProcessStopPermit;
  processActions.set(permit, {
    check: prepare ? withEffectPreparation(prepare, source) : source,
    bound: false,
    entered: false,
    refused: false,
  });
  return permit;
}

export function bindProcessStop(
  permit: ProcessStopPermit,
  owner: object,
  ownsProcess: () => boolean,
  started: () => void,
): BoundProcessStop {
  const action = processActions.get(permit);
  if (!action || action.bound) throw refuseStop();
  const handle = Object.freeze({}) as BoundProcessStop;
  action.bound = true;
  processTargets.set(handle, {
    action,
    owner,
    target: () => {
      if (!ownsProcess()) throw new Error("owned process changed");
    },
    started,
  });
  return handle;
}

export function processStopEntered(permit: ProcessStopPermit): boolean {
  return processActions.get(permit)?.entered === true;
}

export function processStopRefused(permit: ProcessStopPermit): boolean {
  return processActions.get(permit)?.refused === true;
}

export function nativeProcessStopEntered(stop: NativeProcessStop): boolean {
  return stop !== "cleanup" && processTargets.get(stop)?.action.entered === true;
}

/** A physical process writer binds this capability once, never passing its write function upward. */
export function createNativeProcessStopPort<Input, Result>(
  copy: (input: Input) => Input,
  write: (input: Input) => Result,
) {
  type Capture = NonNullable<ReturnType<typeof processTargets.get>>;
  const port = createEffectPort(
    (step: { input: Input; captured: Capture | undefined }) => ({
      input: copy(step.input),
      captured: step.captured,
    }),
    ({ input, captured }) => {
      if (captured) captured.action.entered = true;
      try {
        return write(input);
      } finally {
        captured?.started();
      }
    },
  );
  return (
    stop: NativeProcessStop,
    owner: object,
    input: Input,
    owned: EffectSourceCheck,
  ): Result => {
    const captured = stop === "cleanup" ? undefined : processTargets.get(stop);
    if (stop !== "cleanup" && captured?.owner !== owner) throw refuseStop();
    const available = () => {
      if (captured?.action.entered || captured?.action.refused) throw refuseStop();
    };
    const ticket = port.seal(
      { input, captured },
      captured ? [captured.action.check, captured.target, owned, available] : [owned],
    );
    try {
      return port.enter(ticket);
    } catch (error) {
      if (!(error instanceof EffectNotEntered)) throw error;
      if (captured && !captured.action.entered) captured.action.refused = true;
      throw error.failure;
    }
  };
}

export interface NativeProcessTree {
  terminate(): void;
  close(): void;
}

export interface WindowsProcessTree extends NativeProcessTree {
  terminateAndConfirm(): Promise<void>;
  terminateWorkerAndConfirm(stop: BoundProcessStop, owner: object): Promise<void>;
}

function bindings() {
  const ffi = nativeBindings(),
    lib = ffi.load("kernel32.dll");
  const basic = ffi.struct({
    PerProcessUserTimeLimit: "int64_t",
    PerJobUserTimeLimit: "int64_t",
    LimitFlags: "uint32_t",
    MinimumWorkingSetSize: "size_t",
    MaximumWorkingSetSize: "size_t",
    ActiveProcessLimit: "uint32_t",
    Affinity: "uintptr_t",
    PriorityClass: "uint32_t",
    SchedulingClass: "uint32_t",
  });
  const io = ffi.struct({
    ReadOperationCount: "uint64_t",
    WriteOperationCount: "uint64_t",
    OtherOperationCount: "uint64_t",
    ReadTransferCount: "uint64_t",
    WriteTransferCount: "uint64_t",
    OtherTransferCount: "uint64_t",
  });
  const information = ffi.struct({
    BasicLimitInformation: basic,
    IoInfo: io,
    ProcessMemoryLimit: "size_t",
    JobMemoryLimit: "size_t",
    PeakProcessMemoryUsed: "size_t",
    PeakJobMemoryUsed: "size_t",
  });
  const accounting = ffi.struct({
    TotalUserTime: "int64_t",
    TotalKernelTime: "int64_t",
    ThisPeriodTotalUserTime: "int64_t",
    ThisPeriodTotalKernelTime: "int64_t",
    TotalPageFaultCount: "uint32_t",
    TotalProcesses: "uint32_t",
    ActiveProcesses: "uint32_t",
    TotalTerminatedProcesses: "uint32_t",
  });
  return {
    create: lib.func("__stdcall", "CreateJobObjectW", "intptr_t", ["void *", "str16"]),
    open: lib.func("__stdcall", "OpenProcess", "intptr_t", ["uint32_t", "int", "uint32_t"]),
    configure: lib.func("__stdcall", "SetInformationJobObject", "int", [
      "intptr_t",
      "int",
      "void *",
      "uint32_t",
    ]),
    query: lib.func("__stdcall", "QueryInformationJobObject", "int", [
      "intptr_t",
      "int",
      "void *",
      "uint32_t",
      "void *",
    ]),
    assign: lib.func("__stdcall", "AssignProcessToJobObject", "int", ["intptr_t", "intptr_t"]),
    terminate: lib.func("__stdcall", "TerminateJobObject", "int", ["intptr_t", "uint32_t"]),
    close: lib.func("__stdcall", "CloseHandle", "int", ["intptr_t"]),
    error: lib.func("__stdcall", "GetLastError", "uint32_t", []),
    size: ffi.sizeof(information),
    accountingSize: ffi.sizeof(accounting),
    activeProcessesOffset: ffi.offsetof(accounting, "ActiveProcesses"),
    flagsOffset:
      ffi.offsetof(information, "BasicLimitInformation") + ffi.offsetof(basic, "LimitFlags"),
  };
}
let cached: ReturnType<typeof bindings> | undefined;
/** Closing the last Job Object handle also terminates descendants after the wrapper exits. */
export function windowsProcessTree(pid: number): WindowsProcessTree {
  if (process.platform !== "win32") throw new Error("Windows process tree is unavailable");
  const api = (cached ??= bindings());
  const processHandle = api.open(0x0101, 0, pid);
  if (!processHandle) throw new Error(`Cannot open command process (${api.error()})`);
  let job: number | bigint = 0;
  try {
    job = api.create(null, null);
    if (!job) throw new Error(`Cannot create command job (${api.error()})`);
    const information = Buffer.alloc(api.size);
    information.writeUInt32LE(0x2000, api.flagsOffset);
    if (!api.configure(job, 9, information, information.length))
      throw new Error(`Cannot configure command job (${api.error()})`);
    if (!api.assign(job, processHandle))
      throw new Error(`Cannot supervise command process (${api.error()})`);
  } catch (error) {
    if (job) api.close(job);
    throw error;
  } finally {
    api.close(processHandle);
  }
  let closed = false;
  let exited = false;
  const terminateJob = createNativeProcessStopPort(
    (exitCode: number) => exitCode,
    (exitCode) => (api.terminate(job, exitCode) ? undefined : api.error()),
  );
  async function terminateAndConfirm(
    stop: NativeProcessStop,
    owner: object,
    close: () => void,
  ): Promise<void> {
    if (exited) return;
    if (closed) throw new Error("Cannot confirm exit of a closed command job");
    // A caller using this as proof must place the process in the job before it can
    // start descendants. Termination alone cannot prove existing members have exited.
    const terminateError = terminateJob(stop, owner, 1, () => {
      if (closed || exited) throw refuseStop();
    });
    const accounting = Buffer.alloc(api.accountingSize);
    const deadline = performance.now() + 2000;
    while (!closed) {
      if (!api.query(job, 1, accounting, accounting.length, null))
        throw new Error(`Cannot inspect command job (${api.error()})`);
      if (accounting.readUInt32LE(api.activeProcessesOffset) === 0) {
        exited = true;
        close();
        return;
      }
      if (terminateError !== undefined)
        throw new Error(`Cannot terminate command job (${terminateError})`);
      if (performance.now() >= deadline) break;
      await delay(20);
    }
    if (!exited) throw new Error("Command job exit unconfirmed");
  }
  return {
    terminate() {
      if (!closed && !api.terminate(job, 1)) {
        // KILL_ON_JOB_CLOSE still enforces cleanup when termination itself fails.
        this.close();
      }
    },
    async terminateAndConfirm() {
      return terminateAndConfirm("cleanup", this, () => this.close());
    },
    async terminateWorkerAndConfirm(stop, owner) {
      return terminateAndConfirm(stop, owner, () => this.close());
    },
    close() {
      if (!closed) {
        closed = true;
        api.close(job);
      }
    },
  };
}
