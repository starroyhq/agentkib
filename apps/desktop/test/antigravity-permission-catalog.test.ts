import { expect, it, vi } from "vitest";
import { sessionProviderCapabilities } from "@agentkib/web-client";
import { antigravityChoices } from "../../../packages/backend/src/agents/antigravity/antigravity-config-options";
import { validateAntigravityControl } from "../../../packages/backend/src/sessions/validate/antigravity";
import {
  newSessionCreateFields,
  newSessionPermissions,
} from "../../../packages/session-ui/src/new-session";
import { projectPermissionModes } from "../electron/main/web/permission-catalog";

const native = [
  { value: "request-review", name: "Request Review", description: "Ask first" },
  { value: "default", name: "Default from App" },
  { value: "auto", name: "Auto" },
  { value: "turbo", name: "AGY Turbo" },
  { value: "new-tier", name: "Native fifth tier" },
];

it("keeps every native permission choice and default in the shared catalogs", () => {
  const raw = antigravityChoices([
    {
      id: "mode",
      options: [{ group: "native", options: native }],
    },
  ]);
  const string = (value: unknown) => (typeof value === "string" ? value : undefined);
  const full = projectPermissionModes("acp-managed", raw.permissionModes, true, string);
  expect(full.map(({ id, name }) => [id, name])).toEqual(
    native.map(({ value, name }) => [value, name]),
  );
  const restricted = projectPermissionModes("acp-managed", raw.permissionModes, false, string);
  expect(restricted.filter((mode) => mode.available).map(({ id }) => id)).toEqual([
    "request-review",
  ]);
  const options = {
    available: true,
    provider: sessionProviderCapabilities("antigravity"),
    permissionModes: raw.permissionModes,
    defaults: { permissionMode: "turbo" },
  };
  expect(newSessionPermissions("antigravity", options, "zh-CN")).toMatchObject({
    initial: "turbo",
    choices: [
      { id: "request-review", name: "Request Review", risky: false },
      { id: "default", name: "Default from App", risky: true },
      { id: "auto", name: "Auto", risky: true },
      { id: "turbo", name: "AGY Turbo", risky: true },
      { id: "new-tier", name: "Native fifth tier", risky: true },
    ],
  });
  expect(
    newSessionPermissions("antigravity", options, "zh-CN", { fullAccess: false }),
  ).toMatchObject({ choices: [{ id: "request-review" }], initial: undefined });
  expect(
    newSessionCreateFields({ agent: "antigravity", workspaceId: "w" }, options),
  ).not.toHaveProperty("permissionMode");
});

it("requires full access for native automatic modes and rejects unoffered values", () => {
  const requireFullAccess = vi.fn();
  const setMode = (permissionMode: string) =>
    validateAntigravityControl(
      {
        operation: "settings",
        legacyCodex: false,
        settings: {
          body: { permissionMode, expectedRevision: 7 },
          state: {
            revision: 7,
            writable: { permissionMode: { available: true } },
            permissionModes: native.map(({ value }) => ({ id: value })),
          },
        },
      },
      {
        executionMode: "acp-managed",
        verifiedClaudeManaged: false,
        verifiedSerialQueue: true,
        requireFullAccess,
      },
    );
  expect(setMode("request-review")).toMatchObject({
    settings: { permissionMode: "request-review" },
  });
  expect(requireFullAccess).not.toHaveBeenCalled();
  expect(setMode("turbo")).toMatchObject({ settings: { permissionMode: "turbo" } });
  expect(setMode("new-tier")).toMatchObject({ settings: { permissionMode: "new-tier" } });
  expect(requireFullAccess).toHaveBeenCalledTimes(2);
  expect(() => setMode("absent")).toThrow("unsupported_permission_mode");
  expect(requireFullAccess).toHaveBeenCalledTimes(2);
  requireFullAccess.mockImplementationOnce(() => {
    throw new Error("permission_denied");
  });
  expect(() => setMode("turbo")).toThrow("permission_denied");
});
