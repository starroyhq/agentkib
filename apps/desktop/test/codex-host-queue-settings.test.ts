// @vitest-environment node
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  codexHostQueueSettingsMatch,
  ensureCodexHostQueueSettings,
} from "../../../packages/backend/src/agents/codex/codex-host-queue-settings";
import type { ManagedRecord } from "../../../packages/backend/src/agents/codex/managed-records";

let root: string;
let other: string;
const threadId = "thread";

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-codex-queue-settings-")));
  other = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-codex-other-")));
});
afterEach(() => {
  vi.useRealTimers();
  for (const directory of [root, other]) rmSync(directory, { recursive: true, force: true });
});

function confirmed() {
  return {
    cwd: root,
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandboxPolicy: {
      type: "workspaceWrite",
      writableRoots: [],
      networkAccess: false,
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: true,
    },
    model: "test-model",
    effort: "high",
    serviceTier: null,
    collaborationMode: {
      mode: "plan",
      settings: {
        model: "test-model",
        reasoning_effort: "high",
        developer_instructions: "Native preset",
      },
    },
  };
}

function record(native_settings: unknown = confirmed()): ManagedRecord {
  return {
    id: "host-session",
    workspace_id: "workspace",
    workspace: root,
    cwd: root,
    home: root,
    native_id: threadId,
    title: "Fixture",
    created_at: "2026-12-08T00:00:00Z",
    released: false,
    adopted: false,
    archived: false,
    policy_id: "workspace-write-on-request",
    model: "test-model",
    effort: "high",
    service_tier: null,
    mode: "plan",
    native_settings,
  };
}

function fixture(
  response = Promise.resolve<unknown>({}),
  preWrite?: (session: EventEmitter) => void,
) {
  const beforeWrite = vi.fn();
  const session = Object.assign(new EventEmitter(), {
    request: vi.fn(async (_method: string, _params: unknown, onDispatch?: () => void) => {
      preWrite?.(session);
      onDispatch?.();
      return response;
    }),
  });
  return {
    session,
    beforeWrite,
    notify: (threadSettings: unknown, id = threadId) =>
      session.emit("notification", {
        method: "thread/settings/updated",
        params: { threadId: id, threadSettings },
      }),
    ensure: (current: ManagedRecord) =>
      ensureCodexHostQueueSettings(session, threadId, current, root, beforeWrite),
  };
}

describe("managed Codex queue native settings", () => {
  it("uses a matching verified snapshot with implicit workspace root and default tier", async () => {
    const f = fixture();
    const { cwd: _cwd, ...cached } = confirmed();
    const current = record({ ...cached, serviceTier: "default" });
    expect(codexHostQueueSettingsMatch(current, root)).toBe(true);
    expect(codexHostQueueSettingsMatch({ ...current, service_tier: "default" }, root)).toBe(true);
    await expect(f.ensure(current)).resolves.toBe(false);
    expect(f.session.request).not.toHaveBeenCalled();
    expect(f.beforeWrite).not.toHaveBeenCalled();
  });

  it("compares implicit Default to the actual native mode without treating a missing field as Plan", () => {
    const native = confirmed();
    const current = { ...record(native), mode: null };
    expect(codexHostQueueSettingsMatch(current, root)).toBe(false);
    expect(
      codexHostQueueSettingsMatch(current, root, {
        ...native,
        collaborationMode: { ...native.collaborationMode, mode: "default" },
      }),
    ).toBe(true);
  });

  it("accepts an equivalent effort alias in an explicitly selected native mode", () => {
    const native = confirmed();
    expect(
      codexHostQueueSettingsMatch(
        record({
          ...native,
          collaborationMode: {
            mode: "plan",
            settings: { model: native.model, reasoningEffort: native.effort },
          },
        }),
        root,
      ),
    ).toBe(true);
  });

  it("writes only supported native fields and waits past the empty response for its thread", async () => {
    const f = fixture();
    const old = { ...confirmed(), model: "old-model", serviceTier: "priority" };
    const ready = vi.fn();
    const gate = f.ensure(record(old)).then(ready);
    expect(f.beforeWrite).toHaveBeenCalledOnce();
    expect(f.session.request).toHaveBeenCalledExactlyOnceWith(
      "thread/settings/update",
      {
        threadId,
        cwd: root,
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandboxPolicy: { ...confirmed().sandboxPolicy, writableRoots: [root] },
        model: "test-model",
        effort: "high",
        serviceTier: null,
        collaborationMode: {
          mode: "plan",
          settings: {
            model: "test-model",
            reasoning_effort: "high",
            developer_instructions: null,
          },
        },
      },
      expect.any(Function),
      expect.any(Number),
    );
    f.notify(confirmed(), "other-thread");
    for (let step = 0; step < 3; step++) await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();

    f.notify(confirmed());
    await gate;
    expect(ready).toHaveBeenCalledExactlyOnceWith(true);
    expect(f.session.listenerCount("notification")).toBe(0);
    expect(f.session.listenerCount("close")).toBe(0);
  });

  it("does not settle on an event received before the update reached the write guard", async () => {
    vi.useFakeTimers();
    const f = fixture(Promise.resolve({}), (session) => {
      session.emit("notification", {
        method: "thread/settings/updated",
        params: { threadId, threadSettings: confirmed() },
      });
    });
    const failure = expect(f.ensure(record(null))).rejects.toThrow("native-policy-unconfirmed");
    await vi.runAllTimersAsync();
    await failure;
  });

  it("uses the most recent same-thread settings when multiple frames arrive before the ack", async () => {
    vi.useFakeTimers();
    const response = Promise.withResolvers<unknown>();
    const f = fixture(response.promise);
    const failure = expect(f.ensure(record(null))).rejects.toThrow("native-policy-unconfirmed");
    f.notify(confirmed());
    f.notify({ ...confirmed(), approvalPolicy: "never" });
    response.resolve({});
    await vi.runAllTimersAsync();
    await failure;
  });

  it("preserves before-write authorization errors and releases notification listeners", async () => {
    const f = fixture();
    const error = new Error("authorization-changed");
    f.beforeWrite.mockImplementation(() => {
      throw error;
    });
    await expect(f.ensure(record(null))).rejects.toBe(error);
    expect(f.session.listenerCount("notification")).toBe(0);
  });

  it.each([
    { name: "the thread closes", stop: (f: ReturnType<typeof fixture>) => f.session.emit("close") },
    { name: "the confirmation deadline expires", stop: () => undefined },
  ])("fails closed and releases listeners when $name", async ({ stop }) => {
    vi.useFakeTimers();
    const rpc = Promise.withResolvers<unknown>();
    const f = fixture(rpc.promise);
    const failure = expect(f.ensure(record(null))).rejects.toThrow("native-policy-unconfirmed");
    stop(f);
    await vi.runAllTimersAsync();
    await failure;
    expect(f.session.listenerCount("notification")).toBe(0);
    expect(f.session.listenerCount("close")).toBe(0);
  });

  it.each([
    { name: "another directory", update: () => ({ cwd: other }) },
    {
      name: "extra writable roots",
      update: () => ({ sandboxPolicy: { ...confirmed().sandboxPolicy, writableRoots: [other] } }),
    },
    {
      name: "network access",
      update: () => ({ sandboxPolicy: { ...confirmed().sandboxPolicy, networkAccess: true } }),
    },
    {
      name: "environment temporary access",
      update: () => ({
        sandboxPolicy: { ...confirmed().sandboxPolicy, excludeTmpdirEnvVar: false },
      }),
    },
    {
      name: "system temporary access",
      update: () => ({ sandboxPolicy: { ...confirmed().sandboxPolicy, excludeSlashTmp: false } }),
    },
    { name: "a different reviewer", update: () => ({ approvalsReviewer: "auto_review" }) },
    { name: "a different tier", update: () => ({ serviceTier: "priority" }) },
    { name: "a different effort", update: () => ({ effort: "low" }) },
    {
      name: "a different mode",
      update: () => ({ collaborationMode: { ...confirmed().collaborationMode, mode: "default" } }),
    },
    {
      name: "contradictory effort aliases",
      update: () => ({
        collaborationMode: {
          ...confirmed().collaborationMode,
          settings: { ...confirmed().collaborationMode.settings, reasoningEffort: "low" },
        },
      }),
    },
  ])("will not confirm a notification with $name", async ({ update }) => {
    vi.useFakeTimers();
    const native = { ...confirmed(), ...update() };
    expect(codexHostQueueSettingsMatch(record(native), root)).toBe(false);
    const f = fixture();
    const failure = expect(f.ensure(record(native))).rejects.toThrow("native-policy-unconfirmed");
    f.notify(native);
    await vi.runAllTimersAsync();
    await failure;
  });
});
