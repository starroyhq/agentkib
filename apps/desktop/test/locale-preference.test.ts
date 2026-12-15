import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  followUpPreference,
  preferenceSnapshot,
  writePreference,
  writePreferences,
} from "../../../packages/backend/src/preferences";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("locale preference", () => {
  it("reads Traditional Chinese saved as zh-TW, before it became zh-Hant", () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "agentkib-locale-"));
    roots.push(dataDir);
    writePreference(dataDir, "locale_preference", "zh-TW");
    expect(preferenceSnapshot(dataDir, {})).toMatchObject({
      locale_preference: "zh-Hant",
      effective_locale: "zh-Hant",
    });
    writePreference(dataDir, "locale_preference", "ja-JP");
    expect(preferenceSnapshot(dataDir, {})).toMatchObject({ effective_locale: "ja-JP" });
    writePreference(dataDir, "locale_preference", "system");
    expect(preferenceSnapshot(dataDir, { AGENTKIB_LOCALE: "zh-Hant" })).toMatchObject({
      locale_preference: "system",
      effective_locale: "zh-Hant",
    });
  });

  it.each(['{"theme_preference":', '["unexpected schema"]'])(
    "does not replace saved preferences when the previous object cannot be read",
    (broken) => {
      const dataDir = mkdtempSync(path.join(tmpdir(), "agentkib-locale-"));
      roots.push(dataDir);
      const file = path.join(dataDir, "preferences.json");
      writeFileSync(file, broken);
      expect(preferenceSnapshot(dataDir, {}).locale_preference).toBe("system");
      let replaced = false;
      expect(() =>
        writePreferences(dataDir, { locale_preference: "ja-JP" }, () => {
          replaced = true;
        }),
      ).toThrow("invalid_saved_configuration");
      expect(replaced).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(broken);

      writeFileSync(file, '{"theme_preference":"dark","future_setting":{"value":1}}');
      writePreference(dataDir, "locale_preference", "ja-JP");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        theme_preference: "dark",
        future_setting: { value: 1 },
        locale_preference: "ja-JP",
      });
    },
  );

  it("accepts 240–380 sidebar widths and clamps stored 381–400 preferences to 380", () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "agentkib-sidebar-width-"));
    roots.push(dataDir);
    for (const [saved, expected] of [
      [239, null],
      [240, 240],
      [274, 274],
      [380, 380],
      [381, 380],
      [395, 380],
      [400, 380],
      [401, null],
    ] as const) {
      writePreference(dataDir, "sidebar_width_preference", saved);
      expect(preferenceSnapshot(dataDir, {}).sidebar_width_preference).toBe(expected);
    }
  });
});

it("imports the old follow-up choice once and preserves other saved preferences", () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "agentkib-follow-up-"));
  roots.push(dataDir);
  expect(followUpPreference(dataDir)).toEqual({ preference: null, changed: false });
  writePreference(dataDir, "theme_preference", "dark");
  expect(followUpPreference(dataDir, { preference: "steer", ifUnset: true })).toEqual({
    preference: "steer",
    changed: true,
  });
  expect(followUpPreference(dataDir, { preference: "queue", ifUnset: true })).toEqual({
    preference: "steer",
    changed: false,
  });
  expect(followUpPreference(dataDir, { preference: "queue" })).toEqual({
    preference: "queue",
    changed: true,
  });
  expect(JSON.parse(readFileSync(path.join(dataDir, "preferences.json"), "utf8"))).toEqual({
    theme_preference: "dark",
    send_while_running_preference: "queue",
  });
});
