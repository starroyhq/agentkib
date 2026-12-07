import { shell } from "electron";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { McpManagementState } from "@agentkib/runtime-protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RUNTIME_METHODS } from "../../generated/runtime-protocol";
import { mcpRemove } from "./mcp-management-validation";
import { openMcpConfiguration } from "./mcp-open-configuration";

vi.mock("electron", () => ({ shell: { openPath: vi.fn(async () => "") } }));

let directory: string;
beforeEach(async () => {
  vi.clearAllMocks();
  directory = await realpath(await mkdtemp(path.join(tmpdir(), "ak-mcp-open-")));
});
afterEach(async () => {
  await rm(directory, { force: true, recursive: true });
});

const revision = "config-revision";
const invalidKey = "public:0";

async function fixture() {
  const configDirectory = path.join(directory, ".agentkib");
  await mkdir(configDirectory);
  const configPath = path.join(configDirectory, "mcp.json");
  await writeFile(configPath, "{}");
  const state: McpManagementState = {
    revision,
    servers: [],
    invalidServers: [
      {
        key: invalidKey,
        fileName: "mcp.json",
        rowNumber: 1,
        scope: "workspace",
        configPath,
        reason: "mcp-invalid-server",
      },
    ],
  };
  const request = vi.fn(async (_method: string, _params: unknown) => state);
  const runtime = {
    request: async <T>(method: string, params: unknown) => (await request(method, params)) as T,
  };
  const invoke = (input: unknown) => openMcpConfiguration(runtime, input);
  return { configPath, invoke, request };
}

it("opens the current registered config by scoped row identity", async () => {
  const { configPath, invoke, request } = await fixture();
  await invoke({ project: directory, revision, invalidKey });
  expect(request).toHaveBeenCalledExactlyOnceWith(RUNTIME_METHODS.mcpManagementState, {
    project: directory,
  });
  expect(shell.openPath).toHaveBeenCalledExactlyOnceWith(configPath);
});

it("rejects stale and mismatched records, renderer paths, and replaced config links", async () => {
  const { configPath, invoke } = await fixture();
  await expect(invoke({ project: directory, revision: "stale", invalidKey })).rejects.toThrow();
  await expect(invoke({ revision, invalidKey })).rejects.toThrow();
  await expect(invoke({ project: directory, revision, invalidKey, configPath })).rejects.toThrow();

  await rm(configPath);
  const other = path.join(directory, "other.json");
  await writeFile(other, "{}");
  await symlink(other, configPath);
  await expect(invoke({ project: directory, revision, invalidKey })).rejects.toThrow();
  expect(shell.openPath).not.toHaveBeenCalled();
});

it("admits exactly one removal selector and rejects file paths", () => {
  expect(mcpRemove({ revision, id: "ordinary" })).toEqual({
    project: undefined,
    revision,
    id: "ordinary",
  });
  expect(mcpRemove({ project: directory, revision, invalidKey })).toEqual({
    project: directory,
    revision,
    invalidKey,
  });
  expect(mcpRemove({ revision, invalidKey, confirmPrivateValuesRemoval: true })).toEqual({
    project: undefined,
    revision,
    invalidKey,
    confirmPrivateValuesRemoval: true,
  });
  expect(() =>
    mcpRemove({ revision, id: "ordinary", confirmPrivateValuesRemoval: true }),
  ).toThrow();
  expect(() => mcpRemove({ revision, invalidKey, confirmPrivateValuesRemoval: false })).toThrow();
  expect(() => mcpRemove({ revision, invalidKey, id: "ordinary" })).toThrow();
  expect(() => mcpRemove({ revision, invalidKey, configPath: "/another/mcp.json" })).toThrow();
});
