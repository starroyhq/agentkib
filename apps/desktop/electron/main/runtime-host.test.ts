import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_SEND_SCOPE_CAPABILITY } from "@agentkib/runtime-protocol";
import { PROTOCOL_VERSION, RUNTIME_METHODS } from "../generated/runtime-protocol";
import {
  DesktopRuntimeHost,
  RuntimeUnavailableError,
  type RuntimeHostStatus,
} from "./runtime-host";
import { createStdioTransport } from "./runtime-transport";

const fakeRuntimeSource = String.raw`
const readline = require("node:readline");
const fs = require("node:fs");
const mode = process.env.FAKE_RUNTIME_MODE;
if (mode === "exit-before-handshake") process.exit(12);
if (mode === "ignore-sigterm" || mode === "stuck-ignore-sigterm") process.on("SIGTERM", () => {});
if (mode === "restart-once") {
  const marker = process.env.FAKE_RUNTIME_MARKER;
  if (!fs.existsSync(marker)) {
    fs.writeFileSync(marker, "failed");
    process.exit(13);
  }
}
const lines = readline.createInterface({ input: process.stdin });
let heldShadow;
const respond = (request, result) => process.stdout.write(JSON.stringify({
  jsonrpc: "2.0",
  id: request.id,
  result,
}) + "\n");
lines.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "agentkib.handshake") {
    if (mode === "never-handshake" || mode === "stuck-ignore-sigterm") return;
    const send = () => respond(request, {
      protocolVersion: mode === "previous-protocol" ? ${PROTOCOL_VERSION - 1} : ${PROTOCOL_VERSION},
      runtime: { name: "fake-runtime", version: "0.0.0" },
      pid: process.pid,
      boot: "fake-boot",
      ...(mode === "send-scope" && { capabilities: ["${SESSION_SEND_SCOPE_CAPABILITY}"] }),
    });
    if (mode === "delayed") setTimeout(send, 60);
    else send();
    return;
  }
  if (request.method === "agentkib.shutdown") {
    if (mode === "ignore-shutdown" || mode === "ignore-sigterm") return;
    if (mode === "record-quit-work") fs.writeFileSync(process.env.FAKE_RUNTIME_MARKER, JSON.stringify(request.params));
    respond(request, null);
    process.exit(0);
  }
  if (mode === "hold-shadow" && request.method === "localRuntime.scopeShadow" && !heldShadow) {
    heldShadow = request;
    return;
  }
  if (mode === "hold-shadow" && request.method === "release-shadow") {
    respond(heldShadow, { old: true });
  }
  if (request.method === "crash") process.exit(14);
  else if (request.method === "hold") return;
  else respond(request, request.params);
});
`;

describe("DesktopRuntimeHost", () => {
  let directory: string;
  let script: string;
  let hosts: DesktopRuntimeHost[];
  let children: ChildProcessWithoutNullStreams[];

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "agentkib-runtime-host-"));
    script = path.join(directory, "fake-runtime.cjs");
    await writeFile(script, fakeRuntimeSource);
    hosts = [];
    children = [];
  });

  afterEach(async () => {
    await Promise.all(hosts.map((host) => host.stop()));
    await rm(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function createHost(mode: () => string, maxRestarts = 3, handshakeTimeoutMs?: number) {
    const marker = path.join(directory, "restart.marker");
    const host = new DesktopRuntimeHost({
      executablePath: process.execPath,
      clientVersion: "test",
      maxRestarts,
      shutdownTimeoutMs: 200,
      ...(handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs }),
      spawnProcess: (_executablePath, _args, options) => {
        const child = spawn(process.execPath, [script], {
          ...options,
          env: {
            ...options?.env,
            FAKE_RUNTIME_MODE: mode(),
            FAKE_RUNTIME_MARKER: marker,
          },
        }) as ChildProcessWithoutNullStreams;
        children.push(child);
        return child;
      },
    });
    hosts.push(host);
    return host;
  }

  it("queues requests until the handshake succeeds", async () => {
    const host = createHost(() => "delayed");
    const starting = host.start();
    const request = host.request<{ value: number }>("echo", { value: 7 });

    await expect(starting).resolves.toMatchObject({ protocolVersion: PROTOCOL_VERSION });
    await expect(request).resolves.toEqual({ value: 7 });
    expect(host.status.state).toBe("ready");
  });

  it.each(["ready", "send-scope"])(
    "only writes pinned sends to the child proven by the router (%s)",
    async (mode) => {
      const host = createHost(() => mode);
      const { boot } = await host.start();
      const writes = vi.spyOn(children[0].stdin, "write");
      const params = {
        host: {
          request: {
            operation: "send",
            expectedSendScope: {
              workspaceId: "workspace",
              runtimeBootId: "provider",
              bindingId: "id",
            },
          },
        },
      };
      const send = (expectedBoot?: string) =>
        host.request(RUNTIME_METHODS.sessionRequest, params, expectedBoot);

      await expect(send()).rejects.toMatchObject({
        data: { detail: "runtime_unavailable", stage: "not-dispatched" },
      });
      await expect(send("old-boot")).rejects.toMatchObject({
        data: { detail: "runtime-restarted", stage: "not-dispatched" },
      });
      expect(writes).not.toHaveBeenCalled();

      if (mode === "send-scope") {
        await expect(send(boot)).resolves.toEqual(params);
        expect(writes).toHaveBeenCalledOnce();
      } else {
        await expect(send(boot)).rejects.toMatchObject({
          data: { detail: "runtime_unavailable", stage: "not-dispatched" },
        });
        expect(writes).not.toHaveBeenCalled();
      }
    },
  );

  it("recovers when creating a transport throws before a process exists", async () => {
    const createTransport = vi.fn((options) => {
      if (createTransport.mock.calls.length === 1) throw new Error("transport could not start");
      return createStdioTransport({ ...options, args: [script] });
    });
    const host = new DesktopRuntimeHost({
      executablePath: process.execPath,
      clientVersion: "test",
      maxRestarts: 1,
      createTransport,
    });
    hosts.push(host);
    await expect(host.start()).resolves.toMatchObject({ protocolVersion: PROTOCOL_VERSION });
    expect(createTransport).toHaveBeenCalledTimes(2);
    expect(host.status.restartCount).toBe(1);
  });

  it("reports a terminal transport creation failure only once", async () => {
    const host = new DesktopRuntimeHost({
      executablePath: process.execPath,
      clientVersion: "test",
      maxRestarts: 0,
      createTransport: () => {
        throw new Error("transport could not start");
      },
    });
    hosts.push(host);
    const crashLoop = vi.fn();
    host.on("crash-loop", crashLoop);
    await expect(host.start()).rejects.toBeInstanceOf(RuntimeUnavailableError);
    expect(crashLoop).toHaveBeenCalledTimes(1);
  });

  it("classifies requests awaiting a failed handshake as runtime outages", async () => {
    const host = createHost(() => "exit-before-handshake", 0);
    const starting = expect(host.start()).rejects.toBeInstanceOf(RuntimeUnavailableError);
    const waiting = expect(host.request("echo", {})).rejects.toBeInstanceOf(
      RuntimeUnavailableError,
    );
    await Promise.all([starting, waiting]);
  });

  it("rejects a previous Runtime protocol without dispatching queued controls", async () => {
    const host = createHost(() => "previous-protocol", 0);
    const starting = expect(host.start()).rejects.toThrow("expected " + PROTOCOL_VERSION);
    const writes = vi.spyOn(children[0].stdin, "write");
    const control = expect(host.request("echo", { control: true })).rejects.toBeInstanceOf(
      RuntimeUnavailableError,
    );

    await Promise.all([starting, control]);

    expect(host.status.state).toBe("failed");
    expect(writes.mock.calls.some(([line]) => String(line).includes('"method":"echo"'))).toBe(
      false,
    );
  });

  it("recovers queued startup requests after a failed first process", async () => {
    const statuses: RuntimeHostStatus[] = [];
    const host = createHost(() => "restart-once");
    host.on("state", (status: RuntimeHostStatus) => statuses.push(status));

    const starting = host.start();
    const request = host.request("echo", { recovered: true });

    await expect(starting).resolves.toMatchObject({ protocolVersion: PROTOCOL_VERSION });
    await expect(request).resolves.toEqual({ recovered: true });
    expect(statuses.some((status) => status.state === "restarting")).toBe(true);
    expect(host.status.state).toBe("ready");
  });

  it("rejects an in-flight request when the runtime exits", async () => {
    const host = createHost(() => "ready", 0);
    await host.start();

    await expect(host.request("crash", {})).rejects.toBeInstanceOf(RuntimeUnavailableError);
    await vi.waitFor(() => expect(host.status.state).toBe("failed"));
  });

  it("allows a terminal failure to be retried manually", async () => {
    let mode = "exit-before-handshake";
    const host = createHost(() => mode, 0);

    await expect(host.start()).rejects.toThrow();
    expect(host.status.state).toBe("failed");
    await expect(host.request("echo", {})).rejects.toBeInstanceOf(RuntimeUnavailableError);

    mode = "ready";
    await expect(host.retry()).resolves.toMatchObject({ protocolVersion: PROTOCOL_VERSION });
    expect(host.status.state).toBe("ready");
  });

  it("contains startup stdin errors and can retry without a stale error", async () => {
    let mode = "never-handshake";
    const host = createHost(() => mode, 0);
    const starting = expect(host.start()).rejects.toThrow("EPIPE");
    children[0].stdin.destroy(new Error("EPIPE"));
    await starting;
    expect(host.status.state).toBe("failed");

    mode = "ready";
    await host.retry();
    expect(host.status).toMatchObject({ state: "ready", restartCount: 0 });
    expect(host.status.error).toBeUndefined();
    // Old pipes can emit after the replacement process is already ready.
    expect(() => children[0].stdin.emit("error", new Error("late EPIPE"))).not.toThrow();
    await expect(host.request("echo", { recovered: true })).resolves.toEqual({ recovered: true });
  });

  it("rejects all pending requests on a broken pipe and restarts only once", async () => {
    const host = createHost(() => "ready", 1);
    await host.start();
    const exited = vi.fn();
    host.on("exit", exited);
    const first = expect(host.request("hold", {})).rejects.toBeInstanceOf(RuntimeUnavailableError);
    const second = expect(host.request("hold", {})).rejects.toThrow("EPIPE");
    children[0].stdin.destroy(new Error("EPIPE"));
    await Promise.all([first, second]);
    await expect(host.request("echo", { recovered: true })).resolves.toEqual({ recovered: true });
    expect(children).toHaveLength(2);
    expect(host.status.state).toBe("ready");
    expect(exited).toHaveBeenCalledTimes(1);
    expect(exited).toHaveBeenCalledWith(expect.objectContaining({ expected: false }));
  });

  it("handles synchronous write failure through the same recovery path", async () => {
    const host = createHost(() => "ready", 0);
    await host.start();
    vi.spyOn(children[0].stdin, "write").mockImplementation(() => {
      throw new Error("synchronous pipe failure");
    });
    await expect(host.request("echo", {})).rejects.toBeInstanceOf(RuntimeUnavailableError);
    expect(host.status.state).toBe("failed");
  });

  it("drops shadow requests before readiness or during a foreground request and contains send failure", async () => {
    const host = createHost(() => "ready", 0);
    await expect(host.requestScopeShadow({})).resolves.toBeNull();
    await host.start();
    const writes = vi.spyOn(children[0].stdin, "write");
    const foreground = host.request("echo", { foreground: true });
    await expect(host.requestScopeShadow({})).resolves.toBeNull();
    await expect(foreground).resolves.toEqual({ foreground: true });
    expect(writes).toHaveBeenCalledTimes(1);

    writes.mockImplementationOnce(() => {
      throw new Error("shadow send failed");
    });
    await expect(host.requestScopeShadow({})).rejects.toBeInstanceOf(RuntimeUnavailableError);
    expect(host.status).toMatchObject({ state: "ready", restartCount: 0 });
    await expect(host.request("echo", { recovered: true })).resolves.toEqual({ recovered: true });
  });

  it("forwards sleep and wake with only the event and its monotonic time, never before readiness", async () => {
    const host = createHost(() => "ready", 0);
    host.notifyPower("suspend", 1);
    await host.start();
    const writes = vi.spyOn(children[0].stdin, "write");
    host.notifyPower("resume", 1234.5);
    await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
    const frame = JSON.parse(String(writes.mock.calls[0]![0]));
    expect(frame).toMatchObject({ jsonrpc: "2.0", method: "localRuntime.power" });
    expect(frame.params).toStrictEqual({ event: "resume", monotonicMs: 1234.5 });
    expect(host.status).toMatchObject({ state: "ready", restartCount: 0 });
  });

  it("forgets a discarded shadow reply and ignores it if it arrives late", async () => {
    const host = createHost(() => "hold-shadow", 0);
    await host.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = expect(host.requestScopeShadow({ old: true })).rejects.toThrow("timed out");
      await vi.advanceTimersToNextTimerAsync();
      await pending;

      // A second probe can send, which proves the first pending ID was released.
      await expect(host.requestScopeShadow({ fresh: true })).resolves.toEqual({ fresh: true });
      const protocolError = vi.fn();
      host.on("protocol-error", protocolError);
      await expect(host.request("release-shadow", { foreground: true })).resolves.toEqual({
        foreground: true,
      });
      expect(host.status).toMatchObject({ state: "ready", restartCount: 0 });
      expect(protocolError).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels startup waiters when stopped", async () => {
    const host = createHost(() => "never-handshake");
    const starting = host.start();
    const request = host.request("echo", {});
    const startingResult = expect(starting).rejects.toThrow("stopping");
    const requestResult = expect(request).rejects.toBeInstanceOf(RuntimeUnavailableError);

    await host.stop();
    await startingResult;
    await requestResult;
    expect(host.status.state).toBe("stopping");
    await expect(host.request("echo", {})).rejects.toBeInstanceOf(RuntimeUnavailableError);
  });

  it("includes the approved work ticket and choice in graceful shutdown", async () => {
    const host = createHost(() => "record-quit-work");
    await host.start();
    const quitWork = { ticket: "ticket", resume: false };
    await host.stop(quitWork);
    const saved = await readFile(path.join(directory, "restart.marker"), "utf8");
    expect(JSON.parse(saved)).toEqual({ quitWork });
  });

  it.each(["application-update", "user-quit"] as const)(
    "sends %s as the shutdown reason when there is no quit ticket",
    async (reason) => {
      const host = createHost(() => "record-quit-work");
      await host.start();
      await host.stop({ reason });
      const saved = await readFile(path.join(directory, "restart.marker"), "utf8");
      expect(JSON.parse(saved)).toEqual({ reason });
    },
  );

  it("bounds shutdown when the runtime ignores the shutdown request", async () => {
    const host = createHost(() => "ignore-shutdown");
    await host.start();
    const startedAt = Date.now();

    await host.stop();

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(host.status.state).toBe("stopping");
  });

  it("force-kills a runtime that ignores both shutdown and SIGTERM", async () => {
    const host = createHost(() => "ignore-sigterm");
    await host.start();
    const child = children[0];

    await host.stop();

    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it("fails startup when the runtime never answers the handshake", async () => {
    const host = createHost(() => "never-handshake", 0, 100);
    const starting = expect(host.start()).rejects.toThrow("did not complete the handshake in time");
    const waiting = expect(host.request("echo", {})).rejects.toBeInstanceOf(
      RuntimeUnavailableError,
    );

    await Promise.all([starting, waiting]);
    expect(host.status.state).toBe("failed");
    await vi.waitFor(() =>
      expect(children[0].exitCode !== null || children[0].signalCode !== null).toBe(true),
    );
  });

  it("force-kills a runtime that times out the handshake and ignores SIGTERM", async () => {
    const host = createHost(() => "stuck-ignore-sigterm", 0, 100);
    await expect(host.start()).rejects.toThrow("did not complete the handshake in time");
    const child = children[0];
    await vi.waitFor(() => expect(child.signalCode ?? child.exitCode).not.toBeNull(), {
      timeout: 2_000,
    });
  });
});
