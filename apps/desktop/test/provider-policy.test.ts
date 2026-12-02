// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderPolicy } from "../../../packages/backend/src/sessions/provider-policy";
import {
  SessionProviderRegistry,
  type SessionProviders,
} from "../../../packages/backend/src/session-provider";
import { antigravityAcpEnabled } from "../../../packages/backend/src/agents/antigravity/acp-enabled";

let dir: string | undefined;
function dataDir() {
  return (dir = mkdtempSync(path.join(tmpdir(), "agentkib-provider-policy-")));
}
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  vi.useRealTimers();
});

describe("Provider master switch policy", () => {
  it("is independent of ACP eligibility and only affects the two providers in this release", () => {
    const home = dataDir();
    const environment = { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "0" };
    const policy = new ProviderPolicy(home, environment);
    expect(antigravityAcpEnabled(environment)).toBe(false);
    expect(policy.disabledSessionProviders()).toEqual({});
    expect(
      new ProviderPolicy(home, {
        AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
        AGENTKIB_DISABLED_SESSION_PROVIDERS: " antigravity, unknown, codex ",
      }).disabledSessionProviders(),
    ).toEqual({ antigravity: "session-unavailable" });
  });

  it("keeps disablement across reboot and honors forced disablement on reopen", () => {
    const root = dataDir();
    const policy = new ProviderPolicy(root, {});
    const park = vi.fn();
    policy.change("devin", false, park);
    expect(park).toHaveBeenCalledExactlyOnceWith(expect.anything(), 1);
    const forced = new ProviderPolicy(root, { AGENTKIB_DISABLED_SESSION_PROVIDERS: "devin" });
    expect(forced.disabledSessionProviders()).toEqual({ devin: "session-unavailable" });
    expect(() => forced.change("devin", true, park)).toThrow("session-unavailable");
    const rebooted = new ProviderPolicy(root, {});
    expect(rebooted.isEnabled("devin")).toBe(false);
    rebooted.change("devin", true, park);
    expect(park).toHaveBeenLastCalledWith(expect.anything(), 2);
    expect(new ProviderPolicy(root, {}).isEnabled("devin")).toBe(true);
  });

  it("rolls back both settings and work when lifecycle persistence fails", () => {
    const root = dataDir();
    const policy = new ProviderPolicy(root, {});
    policy.change("antigravity", false, () => {});
    expect(() =>
      policy.change("antigravity", true, (db) => {
        db.exec("CREATE TABLE should_rollback(id INTEGER PRIMARY KEY)");
        throw new Error("fixture lifecycle write failed");
      }),
    ).toThrow("fixture lifecycle write failed");
    expect(policy.isEnabled("antigravity")).toBe(false);
    const reloaded = new ProviderPolicy(root, {});
    expect(reloaded.isEnabled("antigravity")).toBe(false);
    reloaded.change("antigravity", true, (db, revision) => {
      expect(revision).toBe(2);
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name = 'should_rollback'").get(),
      ).toBeUndefined();
    });
  });

  it("does not treat a damaged policy as an enabled provider", () => {
    const root = dataDir();
    mkdirSync(path.join(root, "codex-managed"), { mode: 0o700 });
    writeFileSync(path.join(root, "codex-managed/executions.sqlite"), "invalid db", {
      mode: 0o600,
    });
    expect(new ProviderPolicy(root, {}).disabledSessionProviders()).toEqual({
      antigravity: "session-unavailable",
      devin: "session-unavailable",
    });
  });

  it("retries a failed settings read after backoff without accidentally enabling a disabled provider", () => {
    vi.useFakeTimers();
    const root = dataDir();
    const directory = path.join(root, "codex-managed");
    const file = path.join(directory, "executions.sqlite");
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(file, "invalid db", { mode: 0o600 });
    const recovering = new ProviderPolicy(root, {});
    expect(recovering.isEnabled("antigravity")).toBe(false);
    rmSync(file);
    new ProviderPolicy(root, {}).change("devin", false, () => {});
    expect(recovering.isEnabled("antigravity")).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(recovering.isEnabled("antigravity")).toBe(true);
    expect(recovering.isEnabled("devin")).toBe(false);
  });

  it("gates registered controls but preserves resident turns for shutdown", () => {
    const policy = new ProviderPolicy(dataDir(), {});
    const providers = {
      antigravity: { agent: "antigravity" },
      devin: { agent: "devin", runningSessionIds: () => ["resident"] },
    } as SessionProviders;
    const registry = new SessionProviderRegistry(providers, (id) => policy.isEnabled(id));
    expect(registry.get("antigravity")).toBe(providers.antigravity);
    expect(registry.require("devin")).toBe(providers.devin);
    policy.change("antigravity", false, () => {});
    policy.change("devin", false, () => {});
    expect(registry.get("antigravity")).toBeUndefined();
    expect(registry.typed("devin")).toBeUndefined();
    expect(registry.creatable("devin")).toBeUndefined();
    expect(registry.runningSessionIds()).toEqual(new Set(["resident"]));
  });
});
