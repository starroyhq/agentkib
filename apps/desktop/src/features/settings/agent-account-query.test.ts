// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationSessionSummary } from "@/core/types";
import { loginRefusalAgent } from "./agent-account-login-reasons";
import {
  hasDesktopAgentAccount,
  resolveAccountActionState,
  resolveUnavailableHintKey,
  runningWorkByAgent,
} from "./agent-account-query";

const here = dirname(fileURLToPath(import.meta.url));

function session(
  id: string,
  agent: ConversationSessionSummary["agent"],
  overrides: Partial<ConversationSessionSummary> = {},
): ConversationSessionSummary {
  return {
    id,
    agent,
    workspace_id: "ws-1",
    title: id,
    availability: "readable",
    created_at: "2026-12-13T00:00:00Z",
    updated_at: "2026-12-13T00:00:00Z",
    ...overrides,
  } as ConversationSessionSummary;
}

describe("agent-account-login-reasons", () => {
  it("maps login refusals to their local Agent provider", () => {
    expect(loginRefusalAgent("codex", "account_unavailable")).toBe("codex");
    expect(loginRefusalAgent("codex", "account-unavailable")).toBe("codex");
    expect(loginRefusalAgent("claude-code", "claude-auth-failed")).toBe("claude-code");
    expect(loginRefusalAgent("claude-code", "claude-auth-failed:401")).toBe("claude-code");
    expect(loginRefusalAgent("claude-code", "account_unavailable")).toBe("claude-code");
    expect(loginRefusalAgent("devin", "devin-login-required")).toBe("devin");
    expect(loginRefusalAgent("antigravity", "antigravity-login-required")).toBe("antigravity");
    expect(loginRefusalAgent("deepseek-harness", "account_unavailable")).toBe("deepseek-harness");
  });

  it("ignores non-login refusals and unsupported agents", () => {
    expect(loginRefusalAgent("devin", "devin-workspace-untrusted")).toBeUndefined();
    expect(loginRefusalAgent("codex", "codex-cli-unavailable")).toBeUndefined();
    expect(loginRefusalAgent("claude-code", "session-busy")).toBeUndefined();
    expect(loginRefusalAgent("cursor", "account_unavailable")).toBeUndefined();
    expect(loginRefusalAgent("codex", undefined)).toBeUndefined();
  });
});

describe("hasDesktopAgentAccount", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns false when the Electron home.agentAccount bridge is unavailable", () => {
    vi.stubGlobal("agentkibDesktop", undefined);
    expect(hasDesktopAgentAccount()).toBe(false);

    vi.stubGlobal("agentkibDesktop", { home: {} });
    expect(hasDesktopAgentAccount()).toBe(false);
  });

  it("returns true only when home.agentAccount is exposed as a function", () => {
    vi.stubGlobal("agentkibDesktop", { home: { agentAccount: vi.fn() } });
    expect(hasDesktopAgentAccount()).toBe(true);
  });
});

describe("runningWorkByAgent", () => {
  it("collects active managed turns, waiting approvals/inputs, background tasks, and external turns", () => {
    const work = runningWorkByAgent([
      session("c-run", "codex", { continuation: { status: "running" } }),
      session("c-wait", "codex", { continuation: { status: "awaiting-approval" } }),
      session("c-wait-dup", "codex", { continuation: { status: "waiting-input" } }),
      session("cl-bg", "claude-code", {
        continuation: { status: "idle", backgroundTasks: 1 },
      }),
      session("cl-ext", "claude-code", {
        continuation: { status: "idle" },
        externalTurn: { status: "running", startedAt: null },
      }),
      session("agy-start", "antigravity", { continuation: { status: "starting" } }),
      // Non-blocking sessions:
      session("c-idle", "codex", { continuation: { status: "idle" } }),
      session("c-archived", "codex", {
        archived: true,
        continuation: { status: "running" },
      }),
      session("c-remote", "codex", {
        remote: { host_id: "h1", host_name: "remote" } as ConversationSessionSummary["remote"],
        continuation: { status: "running" },
      }),
      session("d-done", "devin", { continuation: { status: "completed" } }),
      session("cur-run", "cursor", { continuation: { status: "running" } }),
    ]);

    expect(work.codex?.count).toBe(3);
    expect(work["claude-code"]?.count).toBe(2);
    expect(work.antigravity?.count).toBe(1);
    expect(work.devin).toBeUndefined();
    expect(work["deepseek-harness"]).toBeUndefined();
  });
});

describe("resolveAccountActionState", () => {
  it("prioritizes policy disable, then running turns, then host lease/queue blocks", () => {
    expect(
      resolveAccountActionState({
        disabledByPolicy: true,
        runningCount: 2,
        status: { state: "signed-out", loginAvailable: true },
        loading: false,
      }),
    ).toEqual({ kind: "disabled-policy" });

    expect(
      resolveAccountActionState({
        disabledByPolicy: false,
        runningCount: 1,
        status: { state: "signed-out", loginAvailable: true },
        loading: false,
      }),
    ).toEqual({ kind: "blocked-running", reason: "running-turn", count: 1 });

    expect(
      resolveAccountActionState({
        disabledByPolicy: false,
        runningCount: 0,
        status: {
          state: "unsupported",
          loginAvailable: false,
          authRoot: { present: true, source: "default-gemini-dir", leaseState: "active" },
        },
        loading: false,
      }),
    ).toEqual({ kind: "blocked-running", reason: "active-lease", count: 0 });

    expect(
      resolveAccountActionState({
        disabledByPolicy: false,
        runningCount: 0,
        status: {
          state: "unsupported",
          loginAvailable: false,
          authRoot: { present: true, source: "default-gemini-dir", leaseState: "intent" },
        },
        loading: false,
      }),
    ).toEqual({ kind: "blocked-running", reason: "intent-unsettled", count: 0 });

    expect(
      resolveAccountActionState({
        disabledByPolicy: false,
        runningCount: 0,
        status: {
          state: "signed-out",
          loginAvailable: false,
          blocking: { reason: "codex-native-queue", count: 2 },
        },
        loading: false,
      }),
    ).toEqual({ kind: "blocked-running", reason: "codex-native-queue", count: 2 });
  });

  it("distinguishes loading, unavailable, and ready idle states", () => {
    expect(
      resolveAccountActionState({
        disabledByPolicy: false,
        runningCount: 0,
        status: undefined,
        loading: true,
      }),
    ).toEqual({ kind: "loading" });

    expect(
      resolveAccountActionState({
        disabledByPolicy: false,
        runningCount: 0,
        status: { state: "unknown", loginAvailable: false },
        loading: false,
      }),
    ).toEqual({ kind: "unavailable" });

    expect(
      resolveAccountActionState({
        disabledByPolicy: false,
        runningCount: 0,
        status: { state: "signed-out", loginAvailable: true },
        loading: false,
      }),
    ).toEqual({ kind: "ready" });
  });
});

describe("resolveUnavailableHintKey (F3)", () => {
  it("never claims CLI is missing when status proves CLI responded or installation evidence is absent", () => {
    // Queue recheck failure preserves signed-in and loginAvailable=false with no blocking field.
    expect(resolveUnavailableHintKey("codex", { state: "signed-in" }, true)).toBe(
      "settings.accounts.hint.loginUnavailable",
    );
    expect(resolveUnavailableHintKey("codex", { state: "signed-in" }, undefined)).toBe(
      "settings.accounts.hint.loginUnavailable",
    );
    expect(resolveUnavailableHintKey("codex", { state: "signed-in" }, false)).toBe(
      "settings.accounts.hint.loginUnavailable",
    );
    expect(resolveUnavailableHintKey("claude-code", { state: "unknown" }, undefined)).toBe(
      "settings.accounts.hint.loginUnavailable",
    );
    expect(resolveUnavailableHintKey("deepseek-harness", undefined, undefined)).toBe(
      "settings.accounts.hint.loginUnavailable",
    );
  });

  it("shows missing-installation hint only when explicit installation evidence reports not installed", () => {
    expect(resolveUnavailableHintKey("codex", { state: "unknown" }, false)).toBe(
      "settings.accounts.hint.cliUnavailable",
    );
    expect(resolveUnavailableHintKey("devin", { state: "unknown" }, false)).toBe(
      "settings.accounts.hint.cliUnavailable",
    );
    expect(resolveUnavailableHintKey("deepseek-harness", { state: "unsupported" }, false)).toBe(
      "settings.accounts.hint.appUnavailable",
    );
    expect(resolveUnavailableHintKey("antigravity", { state: "unsupported" }, true)).toBe(
      "settings.accounts.hint.antigravityUnavailable",
    );
  });
});

describe("settings.accounts four-locale copy hygiene (S3)", () => {
  it("keeps settings.accounts keys aligned across all 4 locales without trailing sentence periods", () => {
    const locales = ["zh-CN", "zh-Hant", "ja-JP", "en-US"] as const;
    const keySets: Record<string, string[]> = {};
    for (const locale of locales) {
      const json = JSON.parse(
        readFileSync(join(here, `../../locales/${locale}.json`), "utf8"),
      ) as Record<string, string>;
      const accountKeys = Object.keys(json)
        .filter((key) => key.startsWith("settings.accounts."))
        .sort();
      keySets[locale] = accountKeys;
      for (const key of accountKeys) {
        expect(json[key], `${locale} -> ${key}`).not.toMatch(/[。.!！]$/);
      }
    }
    for (const locale of locales.slice(1)) {
      expect(keySets[locale]).toEqual(keySets["zh-CN"]);
    }
  });
});
