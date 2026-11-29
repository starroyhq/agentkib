import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import path from "node:path";
import type { RuntimeShellEnvironmentFailure } from "@agentkib/backend/local-runtime-trace";

const SHELL_ENVIRONMENT_TIMEOUT_MS = 4_000;
const MAX_SHELL_ENVIRONMENT_BYTES = 1024 * 1024;

type ShellEnvironment = {
  environment: NodeJS.ProcessEnv;
  failure?: RuntimeShellEnvironmentFailure;
};

function loginShell(environment: NodeJS.ProcessEnv): string {
  if (environment.SHELL && path.isAbsolute(environment.SHELL)) return environment.SHELL;
  try {
    return userInfo().shell || "/bin/sh";
  } catch {
    return "/bin/sh";
  }
}

function readEnvironment(bytes: Buffer, marker: string, inherited: NodeJS.ProcessEnv) {
  const delimiter = Buffer.from(`\0${marker}\0`);
  const start = bytes.indexOf(delimiter);
  if (start < 0) return;
  const end = bytes.indexOf(delimiter, start + delimiter.length);
  if (end < 0) return;
  const environment: NodeJS.ProcessEnv = Object.create(null);
  for (const field of bytes.toString("utf8", start + delimiter.length, end).split("\0")) {
    const boundary = field.indexOf("=");
    if (boundary <= 0) continue;
    const key = field.slice(0, boundary);
    if (key === "PATH" || (!Object.hasOwn(inherited, key) && !/^(?:AGENTKIB|ELECTRON)_/.test(key)))
      environment[key] = field.slice(boundary + 1);
  }
  if (environment.PATH) return { ...environment };
}

/** Resolve a GUI launch's toolchain once, without updating the desktop process environment. */
export async function resolveRuntimeLoginShell(
  environment: NodeJS.ProcessEnv,
  platform = process.platform,
): Promise<ShellEnvironment> {
  if (platform !== "darwin" && platform !== "linux") return { environment: {} };
  const shell = loginShell(environment);
  const marker = randomUUID();
  const boundary = `/usr/bin/printf '\\000%s\\000' '${marker}'`;
  const command = `${boundary}; /usr/bin/env -0; ${boundary}`;
  const csh = /^(?:csh|tcsh)$/.test(path.basename(shell));
  try {
    const child = spawn(shell, csh ? ["-i", "-c", command] : ["-i", "-l", "-c", command], {
      ...(csh ? { argv0: `-${path.basename(shell)}` } : {}),
      env: environment,
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const timer = setTimeout(
        () => finish({ environment: {}, failure: "timeout" }, true),
        SHELL_ENVIRONMENT_TIMEOUT_MS,
      );
      function finish(result: ShellEnvironment, terminate = false) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (terminate) {
          if (child.pid) {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {
              child.kill("SIGKILL");
            }
          }
          child.stdout.destroy();
        }
        resolve(result);
      }
      child.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > MAX_SHELL_ENVIRONMENT_BYTES)
          finish({ environment: {}, failure: "invalid-output" }, true);
        else chunks.push(chunk);
      });
      child.once("error", () => finish({ environment: {}, failure: "spawn-failed" }));
      child.once("close", (code) => {
        if (settled) return;
        if (code !== 0) {
          finish({ environment: {}, failure: "shell-failed" });
          return;
        }
        const resolved = readEnvironment(Buffer.concat(chunks), marker, environment);
        finish(
          resolved ? { environment: resolved } : { environment: {}, failure: "invalid-output" },
        );
      });
    });
  } catch {
    return { environment: {}, failure: "spawn-failed" };
  }
}
