// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bindDevinLaunch } from "../../../packages/backend/src/agents/acp/native-launch";
import { AntigravityAcp } from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import * as executable from "../../../packages/backend/src/agents/devin/devin-executable";
import { DevinRoleLogin } from "../../../packages/backend/src/agents/devin/devin-role-login";
import { devinConfigHome } from "../../../packages/backend/src/agents/devin/devin-session-home";
import { DevinSessionManagement } from "../../../packages/backend/src/agents/devin/devin-session-management";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "agentkib-devin-management-store-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function fixture(override?: string) {
  const environment = {
    HOME: root,
    APPDATA: path.join(root, "app-data"),
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    DEVIN_SESSIONS_DIR: path.join(root, "sessions"),
    DEVIN_SESSION_STORE: override,
  };
  const configHome = devinConfigHome(environment);
  mkdirSync(configHome, { recursive: true });
  const config = path.join(configHome, "config.json");
  const cli = path.join(root, "devin");
  writeFileSync(cli, "", { mode: 0o700 });
  vi.spyOn(executable, "devinExecutable").mockReturnValue(cli);
  vi.spyOn(DevinRoleLogin.prototype, "readiness").mockResolvedValue({
    launch: { args: ["acp", "--process-model", "in-process"], binding: bindDevinLaunch(cli) },
  });
  vi.spyOn(DevinRoleLogin.prototype, "observedCliVersion").mockReturnValue("3000.16.11");

  const calls: string[] = [];
  let nextFakePid = 2_147_483_647;
  const spawn = vi
    .spyOn(AntigravityAcp, "spawn")
    .mockImplementation((_ticket, _args, _cwd, _env, options) => {
      const output = new PassThrough();
      const input = new PassThrough();
      input.on("data", (chunk: Buffer) => {
        const request = JSON.parse(chunk.toString("utf8")) as { id: unknown; method: string };
        calls.push(request.method);
        const result =
          request.method === "initialize"
            ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: {} } } }
            : {};
        output.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
      });
      const client = new AntigravityAcp(output, input);
      let alive = true;
      output.once("close", () => {
        alive = false;
      });
      options?.onSpawn?.(client, {
        pid: nextFakePid--,
        isAlive: () => alive,
        onExit: (listener) => {
          output.once("close", listener);
        },
      });
      return client;
    });
  return {
    management: new DevinSessionManagement(environment),
    target: { workspace: root, nativeId: "test-session" },
    config,
    writeConfig(text: string) {
      writeFileSync(config, text);
    },
    calls,
    spawn,
  };
}

it("disables management when the native config selects file storage", async () => {
  const fixtureData = fixture();
  const { management, target, spawn } = fixtureData;
  fixtureData.writeConfig('{ "session_store": "files" }');

  await expect(management.features(target)).rejects.toThrow("session-unavailable");
  for (const operation of ["rename", "delete"] as const) {
    const dispatch = vi.fn();
    await expect(
      management.execute(target, operation, "Renamed", async () => undefined, dispatch),
    ).rejects.toThrow("session-unavailable");
    expect(dispatch).not.toHaveBeenCalled();
  }
  expect(spawn).not.toHaveBeenCalled();
});

it("honors the explicit SQLite override over the native file-store setting", async () => {
  const { management, target, writeConfig, spawn, calls } = fixture("sqlite");
  writeConfig('{ "session_store": "files" }');

  await expect(management.features(target)).resolves.toEqual({ rename: true, delete: true });
  await management.execute(target, "delete", undefined, async () => undefined, vi.fn());
  expect(calls).toEqual(["initialize", "initialize", "session/delete"]);
  expect(spawn.mock.calls.every(([, , , env]) => env?.DEVIN_SESSION_STORE === "sqlite")).toBe(true);
});

it("lets the explicit file-store override block a native SQLite setting", async () => {
  const { management, target, writeConfig, spawn } = fixture("files");
  writeConfig('{ "session_store": "sqlite" }');

  await expect(management.features(target)).rejects.toThrow("session-unavailable");
  expect(spawn).not.toHaveBeenCalled();
});

it.each([undefined, '{ "theme": "dark" }', '{ // Native comments\n "session_store": "sqlite" }'])(
  "uses SQLite for a missing config, missing selection or a native SQLite setting (%s)",
  async (document) => {
    const { management, target, writeConfig, spawn } = fixture();
    if (document !== undefined) writeConfig(document);

    await expect(management.features(target)).resolves.toEqual({ rename: true, delete: true });
    expect(spawn.mock.lastCall?.[3]?.DEVIN_SESSION_STORE).toBe("sqlite");
  },
);

it.each(["invalid config", '{ "session_store": "unknown" }'])(
  "fails closed when native store selection cannot be verified (%s)",
  async (document) => {
    const { management, target, writeConfig, spawn } = fixture();
    writeConfig(document);

    await expect(management.features(target)).rejects.toThrow("session-unavailable");
    expect(spawn).not.toHaveBeenCalled();
  },
);

it("fails closed when the native config cannot be read as a file", async () => {
  const { management, target, config, spawn } = fixture();
  mkdirSync(config);

  await expect(management.features(target)).rejects.toThrow("session-unavailable");
  expect(spawn).not.toHaveBeenCalled();
});

it("rechecks the effective store after initialize, before native dispatch", async () => {
  const { management, target, writeConfig, calls } = fixture();
  writeConfig('{ "session_store": "sqlite" }');
  const dispatch = vi.fn();
  const changeConfig = async () => writeConfig('{ "session_store": "files" }');

  await expect(
    management.execute(target, "delete", undefined, changeConfig, dispatch),
  ).rejects.toThrow("session-unavailable");
  expect(dispatch).not.toHaveBeenCalled();
  expect(calls).toEqual(["initialize"]);
});
