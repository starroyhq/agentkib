import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BackendStore } from "../../../packages/backend/src/store";
import { Commands } from "../../../packages/backend/src/commands";
import { QuotaOwner } from "../../../packages/backend/src/quota";
import { readCodexQuota } from "../../../packages/backend/src/agents/codex/codex-quota-reader";
import { CodexAppServerError } from "../../../packages/backend/src/agents/codex/codex-app-server";
import type { NativeQuotaReadResult } from "../../../packages/backend/src/native-quota";
import { readPreferences, writePreference } from "../../../packages/backend/src/preferences";
import { sanitizeHandoffExport } from "../../../packages/backend/src/session-handoff";
import quotaNative from "./fixtures/quota-native.json";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const sampledAt = Date.parse("2026-12-05T00:00:00Z");
const email = "tester@example.invalid";
const privateKey = "SYNTHETIC-ACCOUNT-KEY";
const privateOrg = "SYNTHETIC-ORGANIZATION";

it.each([false, true])(
  "reads Codex by the official account RPCs and checks the workspace again (%s)",
  async (switched) => {
    let accountReads = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "account/read")
        return { account: { type: "chatgpt", email, planType: "pro" } };
      if (method === "accountSession/list")
        return {
          activeSessionId: "active",
          sessions: [
            {
              sessionId: "active",
              selectedWorkspaceAccountId: switched && ++accountReads > 1 ? "other" : "workspace",
            },
          ],
        };
      if (method === "account/rateLimits/read")
        return {
          accountId: "workspace",
          rateLimits: {
            primary: { usedPercent: 0, resetsAt: 1_800_000_000, windowDurationMins: 300 },
            secondary: { usedPercent: 45, windowDurationMins: 10080 },
            credits: { balance: "12.50", unlimited: false },
          },
        };
      throw new Error(method);
    });
    const result = await readCodexQuota({ request }, new AbortController().signal);
    if (switched) expect(result).toEqual({ state: "unavailable", reason: "read-failed" });
    else
      expect(result).toMatchObject({
        state: "ready",
        sample: {
          identity: { accountEmail: email, plan: "pro" },
          windows: [
            { kind: "session", usedPercent: 0, resetAtMs: 1_800_000_000_000 },
            { kind: "weekly", usedPercent: 45, resetAtMs: null },
          ],
          credits: { remaining: 12.5, unlimited: false },
        },
      });
    expect(request.mock.calls.flat()).toEqual([
      "account/read",
      { refreshToken: false },
      "accountSession/list",
      {},
      "account/rateLimits/read",
      { excludeResetCreditDetails: true },
      "account/read",
      { refreshToken: false },
      "accountSession/list",
      {},
    ]);
  },
);

it("keeps older Codex app-servers usable and does not read limits for an API-key account", async () => {
  const request = vi.fn(async (method: string) => {
    if (method === "account/read") return { account: { type: "chatgpt", email } };
    if (method === "accountSession/list") throw new CodexAppServerError({ code: -32601 });
    return { rateLimits: { primary: null, secondary: null } };
  });
  expect(await readCodexQuota({ request }, new AbortController().signal)).toMatchObject({
    state: "ready",
    sample: { windows: [] },
  });
  request.mockClear().mockResolvedValueOnce({ account: { type: "apiKey" } });
  expect(await readCodexQuota({ request }, new AbortController().signal)).toEqual({
    state: "unavailable",
    reason: "unsupported",
  });
  expect(request).toHaveBeenCalledExactlyOnceWith("account/read", { refreshToken: false });
});

const ready = (accountEmail = email): NativeQuotaReadResult => ({
  state: "ready",
  sample: {
    sampledAtMs: sampledAt,
    identity: { accountEmail, plan: "max", ...{ organizationId: privateOrg } },
    accountKey: privateKey,
    windows: [{ kind: "session", usedPercent: 112, resetAtMs: null }],
    extraUsage: { spent: 500, limit: null, currency: "USD" },
  },
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-quota-"));
  const store = new BackendStore(path.join(root, "agentkib.db"));
  const commands = new Commands();
  const run = vi.spyOn(commands, "run");
  const codex = vi.fn(async (): Promise<NativeQuotaReadResult> => ({
    state: "unavailable",
    reason: "unsupported",
  }));
  const claude = vi.fn(async (_signal: AbortSignal) => ready());
  const notify = vi.fn();
  const owner = new QuotaOwner(
    store,
    commands,
    root,
    { CODEXBAR_CONFIG: path.join(root, "external.json") },
    notify,
    { codex, claude },
  );
  cleanups.push(() => {
    owner.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, owner, store, run, codex, claude, notify };
}

it("keeps a failed sample byte-for-byte until expiry and logs only a backoff status", async () => {
  const f = fixture();
  let now = sampledAt;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  await f.owner.refresh("claude");
  const row = () =>
    f.store.sql.one("SELECT snapshot_json FROM quota_snapshot WHERE id=1")?.snapshot_json;
  const before = row();
  const snapshot = f.owner.snapshot();
  const known = f.store.quotaProviderStatus("claude");
  f.claude.mockRejectedValueOnce(new Error([email, privateOrg, privateKey].join(" ")));
  now += 60_000;
  await expect(f.owner.refresh("claude")).rejects.toThrow("Native quota read failed");
  expect(row()).toBe(before);
  expect(f.owner.snapshot()).toEqual(snapshot);
  expect(f.store.quotaProviderStatus("claude")).toMatchObject({
    last_success_at: known.last_success_at,
    state: "failed",
    failures: 1,
  });
  expect(await f.owner.refresh("claude")).toMatchObject({ disposition: "backoff" });
  expect(f.claude).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(await f.owner.status())).not.toContain(email);
  now += 16 * 60_000;
  expect(f.owner.snapshot()).toMatchObject({ freshness: "stale" });
  await f.owner.refresh("claude");
  expect(f.claude).toHaveBeenCalledTimes(3);
});

it.each(["not-signed-in", "unsupported", "not-installed"] as const)(
  "replaces an old account with an empty %s status",
  async (reason) => {
    const f = fixture();
    await f.owner.refresh("claude");
    expect(f.owner.snapshot()).toMatchObject({
      providers: [quotaNative.claudeReady],
    });
    expect(JSON.stringify(f.notify.mock.calls)).not.toContain(privateKey);
    expect(JSON.stringify(f.notify.mock.calls)).not.toContain(privateOrg);
    expect(JSON.stringify(f.store.quotaSnapshot())).not.toContain(privateKey);
    expect(JSON.stringify(f.store.quotaSnapshot())).not.toContain(privateOrg);
    f.claude.mockResolvedValueOnce({ state: "unavailable", reason });
    await f.owner.refresh("claude");
    expect(f.owner.snapshot()).toMatchObject({
      providers: [{ ...quotaNative.unavailable, native_state: reason }],
    });
    expect(JSON.stringify(f.owner.snapshot())).not.toContain(email);
    expect(JSON.stringify(f.store.quotaSnapshot())).not.toContain(email);
  },
);

it("replaces a successful provider in full and shares one read among concurrent refreshes", async () => {
  const f = fixture();
  await f.owner.refresh("claude");
  const pending = Promise.withResolvers<NativeQuotaReadResult>();
  f.claude.mockReturnValueOnce(pending.promise);
  const first = f.owner.refresh("claude");
  const second = f.owner.refresh("claude");
  const replacement = ready("new@example.invalid");
  if (replacement.state !== "ready") throw new Error("fixture sample");
  replacement.sample.windows = [{ kind: "weekly", usedPercent: 20, resetAtMs: sampledAt + 60_000 }];
  delete replacement.sample.extraUsage;
  pending.resolve(replacement);
  await Promise.all([first, second]);
  expect(f.claude).toHaveBeenCalledTimes(2);
  expect(f.owner.snapshot()).toMatchObject({
    providers: [
      {
        identity: { account_email: "new@example.invalid" },
        windows: [{ kind: "weekly", used_percent: 20 }],
      },
    ],
  });
  expect(JSON.stringify(f.owner.snapshot())).not.toMatch(/extra_usage|tester@/);
});

it("keeps old selector keys and copies only selectors with a matching source", async () => {
  const f = fixture();
  const active = {
    provider_id: "claude",
    account_id: "old-account",
    kind: "session",
    label: "5 hours",
  };
  const other = { provider_id: "claude", account_id: "foreign", kind: "session", label: "Session" };
  const cursor = { provider_id: "cursor", kind: "session", label: "Session" };
  writePreference(f.root, "quota_popover", {
    hidden_providers: [],
    hidden_windows: [active, other, cursor],
  });
  f.store.saveQuotaSnapshot({
    backend: "codex-bar-cli",
    generated_at: new Date(sampledAt).toISOString(),
    fetched_at: new Date(sampledAt).toISOString(),
    stale_after_seconds: 180,
    providers: [
      {
        id: "claude",
        accounts: [
          { id: active.account_id, identity: { account_email: email.toUpperCase() } },
          { id: other.account_id, identity: { account_email: "other@example.invalid" } },
        ],
      },
      { id: "cursor", windows: [{ kind: "session" }] },
    ],
  });
  expect(f.owner.snapshot()).toBeUndefined();
  await f.owner.refresh();
  expect(f.owner.snapshot()).toMatchObject({
    providers: [
      { id: "codex", native_state: "unsupported" },
      { id: "claude", native_state: "ready" },
    ],
  });
  const alias = { provider_id: "claude", kind: "session", label: "Session" };
  const prefs = readPreferences(f.root).quota_popover;
  expect(prefs).toMatchObject({
    hidden_windows: expect.arrayContaining([active, other, cursor, alias]),
  });
  // If the user shows the new window again, a later refresh must not restore the migrated hiding.
  writePreference(f.root, "quota_popover", {
    hidden_providers: [],
    hidden_windows: [active, other, cursor],
  });
  await f.owner.refresh("claude");
  expect(readPreferences(f.root).quota_popover).toMatchObject({
    hidden_windows: [active, other, cursor],
  });
  await expect(f.owner.refresh("cursor")).rejects.toThrow("invalid quota provider");
  expect(f.run).not.toHaveBeenCalled();
});

it.each(["json", "markdown"] as const)(
  "shares passphrase protection with %s handoff exports",
  (format) => {
    const input =
      format === "json"
        ? JSON.stringify({ status: "unavailable", auth: { passphrase: "SYNTHETIC-VALUE" } })
        : "status: unavailable\npassphrase: SYNTHETIC-VALUE\n";
    const output = sanitizeHandoffExport(input, format);
    expect(output).not.toContain("SYNTHETIC-VALUE");
    expect(output).toContain("unavailable");
  },
);
