// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

// Check references too, so bracket access and aliased setters cannot install a second handler.
const handlers =
  /\b(?:setPermissionCheckHandler|setPermissionRequestHandler|setDevicePermissionHandler|setDisplayMediaRequestHandler)\b/;

it("keeps Electron session permission handlers under one installer", () => {
  const owners = readdirSync(__dirname, { recursive: true, withFileTypes: true })
    .filter(
      ({ name }) => /\.[cm]?[jt]sx?$/.test(name) && !/\.(?:test|spec|d)\.[cm]?[jt]sx?$/.test(name),
    )
    .filter(
      (file) =>
        file.isFile() && handlers.test(readFileSync(join(file.parentPath, file.name), "utf8")),
    )
    .map((file) => join(file.parentPath, file.name));
  expect(owners.sort()).toEqual([join(__dirname, "desktop-permissions.ts")]);
});
