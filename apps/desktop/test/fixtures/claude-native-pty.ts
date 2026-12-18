import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { onTestFinished } from "vitest";
import {
  macOwnedGroupRemainders,
  macProcessObservation,
  stopMacOwnedGroupRemainders,
  type MacOwnedIdentity,
} from "../../../../packages/backend/src/mac-owned-process-tree";

const PYTHON_PTY = String.raw`
import os, sys, pty, select, json, signal, fcntl, termios, struct, time

def exit_terminal(*_):
    raise SystemExit(0)

signals = (signal.SIGTERM, signal.SIGHUP, signal.SIGINT)
for sig in signals:
    signal.signal(sig, exit_terminal)

ready_read, ready_write = os.pipe()
gate_read, gate_write = os.pipe()
pid, fd = pty.fork()
if pid == 0:
    os.close(ready_read)
    os.close(gate_write)
    os.write(ready_write, b'1')
    os.close(ready_write)
    # If the wrapper dies before the test owner records our identity, there is
    # no acknowledgement and the native command is never started.
    allowed = os.read(gate_read, 1)
    os.close(gate_read)
    if allowed != b'1':
        os._exit(1)
    os.chdir(sys.argv[1])
    os.execvpe(sys.argv[2], sys.argv[2:], os.environ)

owned = False
pending = b''
try:
    os.close(ready_write)
    os.close(gate_read)
    owned = os.read(ready_read, 1) == b'1' and os.getpgid(pid) == pid
    os.close(ready_read)
    if not owned:
        raise RuntimeError("PTY did not establish its own group")
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 120, 0, 0))
    print(json.dumps({'owner': pid}), flush=True)
    while True:
        ready, _, _ = select.select([fd, 0], [], [], 1)
        if fd in ready:
            try: data = os.read(fd, 65536)
            except OSError: break
            if not data: break
            print(json.dumps({'data': data.decode('utf-8', 'replace')}), flush=True)
        if 0 in ready:
            data = os.read(0, 65536)
            if not data: break
            pending += data
            while b'\n' in pending:
                row, pending = pending.split(b'\n', 1)
                message = json.loads(row)
                if message.get('ownerVerified') is True and gate_write is not None:
                    os.write(gate_write, b'1')
                    os.close(gate_write)
                    gate_write = None
                elif message.get('stop'):
                    exit_terminal()
                elif 'text' in message and gate_write is None:
                    os.write(fd, message['text'].encode())
finally:
    for sig in signals:
        signal.signal(sig, signal.SIG_IGN)
    if gate_write is not None:
        os.close(gate_write)
    # Retain the unreaped leader's PID until every group signal has been sent.
    # Its process group can contain descendants even after the leader's exit.
    if owned:
        try: os.killpg(pid, signal.SIGTERM)
        except ProcessLookupError: pass
        time.sleep(0.2)
        try: os.killpg(pid, signal.SIGKILL)
        except ProcessLookupError: pass
    else:
        try: os.kill(pid, signal.SIGKILL)
        except ProcessLookupError: pass
    os.close(fd)
    _, status = os.waitpid(pid, 0)
    print(json.dumps({'exit': status}), flush=True)
`;

export function startClaudeNativeTerminal(
  executable: string,
  args: string[],
  workspace: string,
  env: NodeJS.ProcessEnv,
) {
  const terminal = wrapClaudeNativeTerminal(
    spawn("python3", ["-u", "-c", PYTHON_PTY, workspace, executable, ...args], {
      env,
      stdio: "pipe",
    }),
  );
  onTestFinished(terminal.close);
  return terminal;
}

async function closesWithin(closed: Promise<void>, timeout: number) {
  const abort = new AbortController();
  try {
    return await Promise.race([
      closed.then(() => true),
      delay(timeout, false, { signal: abort.signal }),
    ]);
  } finally {
    abort.abort();
  }
}

export function wrapClaudeNativeTerminal(child: ChildProcessWithoutNullStreams) {
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let owner: MacOwnedIdentity | undefined;
  let error: unknown;
  let transcript = "";
  let pending = "";
  let closing: Promise<void> | undefined;
  const reportFailure = (cause: unknown) => {
    error ??= cause;
    child.stdin.end();
  };
  child.once("error", reportFailure);
  child.stdin.on("error", (cause: NodeJS.ErrnoException) => {
    if (cause.code !== "EPIPE" && cause.code !== "ERR_STREAM_DESTROYED") reportFailure(cause);
  });
  child.stdout.on("data", (chunk: Buffer) => {
    pending += chunk.toString();
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      try {
        const value = JSON.parse(line);
        if (value.owner !== undefined) {
          if (!Number.isInteger(value.owner) || value.owner < 2 || value.owner > 0x7fffffff)
            throw new Error("Invalid native Claude terminal group identity");
          const observed = macProcessObservation(value.owner);
          if (
            owner ||
            !observed ||
            observed.pid !== value.owner ||
            observed.ppid !== child.pid ||
            observed.pgid !== observed.pid ||
            observed.uid !== process.geteuid?.()
          )
            throw new Error("Could not verify ownership of the native Claude terminal group");
          const [seconds, micros] = observed.startTime.split(":");
          owner = [observed.pid, seconds!, micros!];
          if (!child.stdin.writableEnded)
            child.stdin.write(JSON.stringify({ ownerVerified: true }) + "\n");
        }
        if (typeof value.data === "string") transcript += value.data;
      } catch (cause) {
        reportFailure(cause);
      }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    transcript += chunk.toString();
  });

  // This runs when Python closes even when the caller has not reached its
  // finally block. The kernel identity still fences cleanup after reparenting.
  const reaped = closed.then(async () => {
    if (!owner) return;
    const deadline = performance.now() + 2000;
    for (;;) {
      const remaining = macOwnedGroupRemainders(owner, Date.now());
      if (!remaining.length) return;
      if (performance.now() >= deadline)
        throw new Error("Native Claude terminal group still alive");
      stopMacOwnedGroupRemainders(owner, remaining);
      await delay(25);
    }
  });
  void reaped.catch(() => undefined);

  async function close() {
    child.stdin.end();
    if (!(await closesWithin(closed, 1000))) {
      child.kill("SIGTERM");
      if (!(await closesWithin(closed, 1000))) {
        child.kill("SIGKILL");
        if (!(await closesWithin(closed, 1000)))
          throw new Error("Native Claude terminal wrapper did not exit");
      }
    }
    await reaped;
    if (error) throw error;
  }

  return {
    child,
    write(text: string) {
      child.stdin.write(JSON.stringify({ text }) + "\n");
    },
    get text() {
      // oxlint-disable-next-line no-control-regex -- Native PTY output contains ANSI control sequences.
      return transcript.replace(/\x1b\[[0-9;?<>]*[A-Za-z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
    },
    close: () => (closing ??= close()),
  };
}
