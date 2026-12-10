// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  AntigravityLoginHandoff,
  antigravityLoginGate,
} from "../../../packages/backend/src/sessions/native-login-handoff";

describe("Antigravity login handoff", () => {
  it("blocks launches until owned idle processes exit and the terminal takes over", async () => {
    const gate = new AntigravityLoginHandoff();
    const exiting = Promise.withResolvers<void>();
    let pending: string | undefined;
    let terminalActive = false;
    const lease = { busy: () => terminalActive, reserve: () => () => {} };
    const retire = vi.fn();
    const launch = vi.fn(async (reservation: string) => {
      pending = reservation;
    });
    gate.track({ retire: () => retire, closed: exiting.promise });
    const handoff = gate.launch(lease, launch);
    expect(retire).toHaveBeenCalledOnce();
    expect(gate.available(lease)).toBe(false);
    expect(() => gate.assertCanStart()).toThrow("session-unavailable");
    await expect(gate.launch(lease, launch)).rejects.toThrow("account_unavailable");
    expect(launch).not.toHaveBeenCalled();
    exiting.resolve();
    await handoff;
    expect(gate.available(lease)).toBe(false);
    expect(() => gate.assertCanStart()).toThrow("session-unavailable");
    terminalActive = true;
    rmdirSync(pending!);
    expect(gate.available(lease)).toBe(false);
    terminalActive = false;
    expect(gate.available(lease)).toBe(true);
    expect(launch).toHaveBeenCalledOnce();
  });

  it("removes a failed reservation before releasing the account lock", async () => {
    const gate = new AntigravityLoginHandoff();
    let pending: string | undefined;
    const unlock = vi.fn(() => {
      expect(() => rmdirSync(pending!)).toThrow(expect.objectContaining({ code: "ENOENT" }));
    });
    const lease = { busy: () => false, reserve: () => unlock };
    await expect(
      gate.launch(lease, async (reservation) => {
        pending = reservation;
        throw new Error("terminal launch failed");
      }),
    ).rejects.toThrow("terminal launch failed");
    expect(unlock).toHaveBeenCalledOnce();
  });

  it("reports unavailable if another host takes the account lock while the idle runner exits", async () => {
    const gate = new AntigravityLoginHandoff();
    const closed = Promise.withResolvers<void>();
    gate.track({ closed: closed.promise, retire: () => closed.resolve });
    const lease = {
      busy: () => false,
      reserve: () => {
        throw new Error("session-managed-by-another-runtime");
      },
    };
    const launch = vi.fn(async () => {});
    await expect(gate.launch(lease, launch)).rejects.toThrow("account_unavailable");
    expect(launch).not.toHaveBeenCalled();
  });

  it("leaves idle processes alone when another process is busy", async () => {
    const gate = new AntigravityLoginHandoff();
    const idle = vi.fn();
    const lease = { busy: () => false, reserve: () => () => {} };
    gate.track({ retire: () => idle, closed: new Promise(() => {}) });
    gate.track({ retire: () => undefined, closed: new Promise(() => {}) });
    const launch = vi.fn(async () => {});
    expect(gate.available(lease)).toBe(false);
    await expect(gate.launch(lease, launch)).rejects.toThrow("account_unavailable");
    expect(idle).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });
});

it.skipIf(process.platform !== "darwin")(
  "uses one exclusive terminal lock across host processes",
  async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ak-login-lock-fixture-"));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const login = antigravityLoginGate({ HOME: home });
    const release = login.acquireClient();
    onTestFinished(release);
    expect(login.busy()).toBe(false);
    expect(() => login.reserve()).toThrow("session-managed-by-another-runtime");
    const unlock = login.acquireClient();
    onTestFinished(unlock);
    release();
    unlock();

    const dir = path.join(home, "test-terminal");
    mkdirSync(dir);
    const script = path.join(dir, "client");
    writeFileSync(script, '#!/bin/sh\nprintf "locked\n"\nread -r input\n', { mode: 0o700 });
    const terminal = spawn("/usr/bin/lockf", ["-ksn", "-t", "0", login.file, script]);
    onTestFinished(() => terminal.kill());
    const exited = once(terminal, "close");
    expect(String((await once(terminal.stdout, "data"))[0])).toBe("locked\n");
    expect(login.busy()).toBe(true);
    expect(() => login.acquireClient()).toThrow("session-managed-by-another-runtime");
    terminal.stdin.end("\n");
    expect(await exited).toEqual([0, null]);
    expect(login.busy()).toBe(false);
  },
);
