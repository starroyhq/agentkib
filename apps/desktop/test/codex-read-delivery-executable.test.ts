// @vitest-environment node
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Commands } from "../../../packages/backend/src/commands";
import { acquirePortableFileLease } from "../../../packages/backend/src/managed-session-lock";
import {
  ReadDeliveryError,
  ReadDeliveryStorage,
} from "../../../packages/backend/src/sessions/read-delivery-storage";
import * as executables from "../../../packages/backend/src/agents/codex/codex-executable";
import { fixture } from "./fixtures/codex-auto-continue";
import { withDestination } from "./fixtures/codex-read-delivery-destination";

const unavailable = { status: 409, body: { error: "session-unavailable" } };

function versionFile(destination: string, version: string) {
  writeFileSync(
    destination,
    process.platform === "win32" ? version : `#!/bin/sh\nprintf 'codex-cli ${version}\\n'\n`,
  );
  chmodSync(destination, 0o700);
}

describe.each(["paired HTTP", "paired WebSocket", "desktop direct"] as const)(
  "protected Codex CLI evidence via %s",
  (transport) => {
    describe.each(["managed", "codex"] as const)("%s routes", (family) => {
      const cases = (["read", "prepare", "handoff"] as const).flatMap((stage) =>
        (["cold", "resident"] as const).map((resident) => ({ stage, resident })),
      );
      it.each(cases)(
        "rejects a replaced preflight at $stage ($resident) and accepts a fresh read",
        async ({ stage, resident }) => {
          const filename = process.platform === "win32" ? "codex.exe" : "codex";
          vi.spyOn(executables, "codexExecutables").mockImplementation((environment) => [
            join(environment.PATH!, filename),
          ]);
          const f = fixture();
          f.setServerUserAgent("agentkib/0.167.0");
          if (resident === "resident") expect(await f.send()).toMatchObject({ accepted: true });
          const executable = join(f.bin, filename);
          const successor = join(f.bin, "replacement-cli");
          versionFile(executable, "0.167.0");
          versionFile(successor, "0.100.0");
          f.version.mockRestore();
          const run = vi.spyOn(Commands.prototype, "run");
          if (process.platform === "win32")
            run.mockImplementation(async (program, args) => {
              expect(args).toEqual(["--version"]);
              return {
                bytes: Buffer.from("codex-cli " + readFileSync(program, "utf8")),
                error: "",
                success: true,
                truncated: false,
                exitCode: 0,
              };
            });
          let change: "replace" | "remove" | "restore" | "unrelated" | undefined;
          let observations = 0;
          await withDestination(
            f,
            transport,
            (when) => {
              if (when !== stage || change === undefined) return;
              observations++;
              if (change === "replace") renameSync(successor, executable);
              if (change === "remove") rmSync(executable);
              if (change === "restore") versionFile(executable, "0.167.0");
              if (change === "unrelated") writeFileSync(join(f.bin, "unrelated"), "new");
              change = undefined;
            },
            async (read) => {
              const path = "/" + family + "/capabilities?sessionId=" + f.summary.id;
              const feature = resident === "resident" ? "steer" : "send";
              const stable = await read(path);
              expect(stable).toMatchObject({
                status: 200,
                body: { features: { [feature]: { available: true } } },
              });
              expect(JSON.stringify(stable)).not.toContain(f.bin);

              change = "unrelated";
              expect(await read(path)).toMatchObject({
                status: 200,
                body: { features: { [feature]: { available: true } } },
              });

              const versionCalls = run.mock.calls.length;
              change = "replace";
              expect(await read(path)).toEqual(unavailable);
              expect(run).toHaveBeenCalledTimes(versionCalls);
              expect(await read(path)).toMatchObject({
                status: 200,
                body: { features: { [feature]: { available: false } } },
              });
              expect(run).toHaveBeenCalledTimes(versionCalls + 1);

              change = "remove";
              expect(await read(path)).toEqual(unavailable);
              const absent = await read(path);
              expect(absent).toMatchObject({
                status: 200,
                body: { features: { [feature]: { available: false } } },
              });

              if (resident === "resident") {
                const queue = "/" + family + "/queue?sessionId=" + f.summary.id;
                expect(await read(queue)).toMatchObject({ status: 200, body: { data: [] } });
              }

              change = "restore";
              expect(await read(path)).toEqual(unavailable);
              expect(await read(path)).toMatchObject({
                status: 200,
                body: { features: { [feature]: { available: true } } },
              });
              expect(observations).toBe(4);
            },
          );
        },
      );
    });
  },
);

it.each(["read", "prepare"] as const)(
  "retires a published CLI version round trip with the same file at %s",
  async (stage) => {
    const filename = process.platform === "win32" ? "codex.exe" : "codex";
    vi.spyOn(executables, "codexExecutables").mockImplementation((environment) => [
      join(environment.PATH!, filename),
    ]);
    const f = fixture();
    f.version.mockRestore();
    const time = Date.now();
    let version = "0.167.0";
    const run = vi.spyOn(Commands.prototype, "run").mockImplementation(async (_program, args) => {
      expect(args).toEqual(["--version"]);
      return {
        bytes: Buffer.from("codex-cli " + version),
        error: "",
        success: true,
        truncated: false,
        exitCode: 0,
      };
    });
    let armed = true;
    let sawContention = false;
    await withDestination(
      f,
      "paired HTTP",
      (when) => {
        if (when !== stage || !armed) return;
        armed = false;
        return (async () => {
          const now = vi.spyOn(Date, "now");
          const release =
            when === "prepare"
              ? acquirePortableFileLease(join(f.root, "read-delivery", "guard.lock"))
              : undefined;
          const lock = ReadDeliveryStorage.prototype.locked;
          const spy = vi.spyOn(ReadDeliveryStorage.prototype, "locked");
          spy.mockImplementation(function (this: ReadDeliveryStorage, body) {
            try {
              return lock.call(this, body);
            } catch (error) {
              if (release && error instanceof ReadDeliveryError && error.reason === "busy") {
                sawContention = true;
                release();
              }
              throw error;
            }
          });
          try {
            version = "0.100.0";
            now.mockReturnValue(time + 31_000);
            expect(await f.live()).toMatchObject({ reason: "codex-cli-version-too-old" });
            version = "0.167.0";
            now.mockReturnValue(time + 62_000);
            expect(await f.live()).toMatchObject({ reason: null });
          } finally {
            release?.();
            spy.mockRestore();
            now.mockRestore();
          }
        })();
      },
      async (read) => {
        const path = "/managed/capabilities?sessionId=" + f.summary.id;
        expect(await read(path)).toEqual(unavailable);
        expect(armed).toBe(false);
        expect(sawContention).toBe(stage === "prepare");
        expect(await read(path)).toMatchObject({
          status: 200,
          body: { features: { send: { available: true } } },
        });
        expect(run).toHaveBeenCalledTimes(3);
      },
    );
  },
);

it.runIf(process.platform === "darwin")(
  "checks the desktop launcher's payload at handoff even if the launcher did not change",
  async () => {
    const locations = (root: string) => ({
      launcher: join(root, "codex-cli/bin/codex"),
      payload: join(root, "codex-cli/CodexCLI.app/Contents/MacOS/codex"),
    });
    vi.spyOn(executables, "codexExecutables").mockImplementation((environment) => [
      locations(environment.PATH!).launcher,
    ]);
    const f = fixture();
    f.version.mockRestore();
    const { launcher, payload } = locations(f.bin);
    mkdirSync(dirname(launcher), { recursive: true });
    mkdirSync(dirname(payload), { recursive: true });
    writeFileSync(launcher, `#!/bin/sh\nexec "${payload}" "$@"\n`);
    chmodSync(launcher, 0o700);
    versionFile(payload, "0.167.0");
    let replace = true;
    await withDestination(
      f,
      "paired HTTP",
      (stage) => {
        if (stage !== "handoff" || !replace) return;
        replace = false;
        versionFile(payload, "0.100.0");
      },
      async (read) => {
        const route = "/managed/capabilities?sessionId=" + f.summary.id;
        expect(await read(route)).toEqual(unavailable);
        expect(replace).toBe(false);
        expect(await read(route)).toMatchObject({
          status: 200,
          body: {
            reason: "codex-cli-version-too-old",
            features: { send: { available: false } },
          },
        });
      },
    );
  },
);
