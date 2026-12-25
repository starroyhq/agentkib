import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { AntigravityRunnerRecord } from "./session-target";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class AntigravitySessionSettings {
  constructor(private readonly dataDir: string) {}

  read(): Record<string, unknown> {
    try {
      const stored: unknown = JSON.parse(readFileSync(this.#settingsFile(), "utf8"));
      if (isObject(stored)) return stored;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    }
    throw new AcpUndispatchedError("session-unavailable");
  }

  saved(nativeId: string, all = this.read()): Record<string, string> {
    if (!Object.hasOwn(all, nativeId)) return {};
    const saved = all[nativeId];
    if (!isObject(saved)) throw new AcpUndispatchedError("session-unavailable");
    const settings: Record<string, string> = {};
    for (const id of ["model", "thought_level", "mode"]) {
      if (!Object.hasOwn(saved, id)) continue;
      const value = saved[id];
      if (typeof value !== "string" || !value)
        throw new AcpUndispatchedError("session-unavailable");
      settings[id] = value;
    }
    return settings;
  }

  verifyConfirmed(nativeId: string, confirmed: Readonly<Record<string, string>>) {
    const saved = this.saved(nativeId);
    if (Object.entries(saved).some(([id, value]) => confirmed[id] !== value))
      throw new AcpUndispatchedError("stale-or-disabled-control");
  }

  observeNativeMode(record: AntigravityRunnerRecord | undefined, mode: string) {
    if (!record?.runner.connected) return;
    try {
      this.save(record.nativeId, { mode });
    } catch {
      console.warn("Could not save the Antigravity native permission mode");
    }
  }

  save(nativeId: string, values: Readonly<Record<string, string>>) {
    const all = this.read();
    const saved = this.saved(nativeId, all);
    if (Object.entries(values).every(([id, value]) => saved[id] === value)) return;
    const stored = all[nativeId];
    all[nativeId] = { ...(isObject(stored) ? stored : {}), ...values };
    const file = this.#settingsFile();
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(all)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  }

  #settingsFile() {
    return path.join(this.dataDir, "antigravity-session-settings.json");
  }
}
