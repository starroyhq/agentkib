// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeManagedRunnerProcess,
  type ClaudeRunnerOptionsSnapshot,
} from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import { ClaudeStartupDiscovery } from "../../../packages/backend/src/agents/claude/claude-startup-discovery";

const catalog: ClaudeRunnerOptionsSnapshot = {
  models: [{ value: "fixture-model", displayName: "Fixture Model" }],
  commands: [],
  settings: { model: "fixture-model", effort: null, permissionMode: "default" },
  settingsAcknowledged: true,
};

function setup(...unconfirmed: string[]) {
  const discovery = new ClaudeStartupDiscovery();
  const owned = new Set<string>();
  const blocked = new Set(unconfirmed);
  const mockNow = vi.spyOn(Date, "now").mockReturnValue(1_000);
  vi.spyOn(ClaudeManagedRunnerProcess.prototype, "hasWorker", "get").mockImplementation(
    function (this: ClaudeManagedRunnerProcess) {
      return owned.has(this.sessionId);
    },
  );
  const prepare = vi
    .spyOn(ClaudeManagedRunnerProcess.prototype, "prepare")
    .mockImplementation(async function (this: ClaudeManagedRunnerProcess) {
      expect(this.options.catalogOnly).toBe(true);
      owned.add(this.sessionId);
      return catalog;
    });
  const shutdown = vi
    .spyOn(ClaudeManagedRunnerProcess.prototype, "shutdown")
    .mockImplementation(async function (this: ClaudeManagedRunnerProcess) {
      if (blocked.has(this.sessionId)) throw new Error("cleanup unconfirmed");
      owned.delete(this.sessionId);
    });
  return {
    blocked,
    discovery,
    mockNow,
    owned,
    prepare,
    shutdown,
    read: (session: string, revalidate = false) =>
      discovery.read(
        "/workspace",
        "/claude",
        "2.1.332",
        "/home",
        {},
        revalidate,
        undefined,
        session,
      ),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("Claude startup discovery cleanup", () => {
  it("reuses a confirmed catalog and lets another session initialize while cleanup is unconfirmed", async () => {
    const fixture = setup("first");

    await expect(fixture.read("first")).rejects.toThrow("cleanup unconfirmed");
    await expect(fixture.read("first")).resolves.toEqual(catalog);
    await expect(fixture.read("first", true)).resolves.toBeUndefined();
    await expect(fixture.read("second")).resolves.toEqual(catalog);
    expect(fixture.prepare).toHaveBeenCalledTimes(2);
    expect([...fixture.owned]).toEqual(["first"]);

    fixture.blocked.clear();
    await fixture.discovery.shutdown();
    expect(fixture.owned.size).toBe(0);
  });

  it("bounds retained probes, coalesces cleanup retries, and resumes when a slot becomes safe", async () => {
    const fixture = setup("first", "second");

    await expect(fixture.read("first")).rejects.toThrow("cleanup unconfirmed");
    await expect(fixture.read("second")).rejects.toThrow("cleanup unconfirmed");
    const attempts = [fixture.read("third"), fixture.read("fourth")];
    await expect(Promise.all(attempts)).resolves.toEqual([undefined, undefined]);
    expect(fixture.shutdown).toHaveBeenCalledTimes(4);
    expect(fixture.prepare).toHaveBeenCalledTimes(2);
    expect([...fixture.owned]).toEqual(["first", "second"]);

    fixture.blocked.delete("second");
    fixture.mockNow.mockReturnValue(6_000);
    await expect(fixture.read("third")).resolves.toEqual(catalog);
    expect(fixture.prepare).toHaveBeenCalledTimes(3);
    expect([...fixture.owned]).toEqual(["first"]);

    fixture.blocked.clear();
    await fixture.discovery.shutdown();
    expect(fixture.owned.size).toBe(0);
  });
});
