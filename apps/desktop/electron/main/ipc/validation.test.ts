import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vitest";

import {
  initialMainWindowHash,
  optionalBoolean,
  requireAccentThemePreference,
  requireAgentKind,
  requireMainWindowRequest,
  requireSidebarWidthPreference,
} from "./validation";

describe("agent IPC validation", () => {
  it.each([
    "codex",
    "claude-code",
    "antigravity",
    "cursor",
    "opencode",
    "open-claw",
    "hermes",
    "grok-build",
    "deepseek-harness",
  ])("accepts the supported agent %s", (agent) => {
    expect(requireAgentKind(agent)).toBe(agent);
  });

  it.each(["unknown", "toString", "__proto__", "Codex"])(
    "rejects the unsupported agent %s",
    (agent) => {
      expect(() => requireAgentKind(agent)).toThrow(`Unsupported agent: ${agent}`);
    },
  );

  it.each([undefined, null, "", 1])("rejects the non-string agent %s", (agent) => {
    expect(() => requireAgentKind(agent)).toThrow("agent must be a non-empty string");
  });
});

describe("optional boolean IPC validation", () => {
  it.each([true, false])("accepts %s", (value) => {
    expect(optionalBoolean(value, "flag")).toBe(value);
  });
  it.each([undefined, null])("treats %s as absent", (value) => {
    expect(optionalBoolean(value, "flag")).toBeUndefined();
  });
  it.each(["true", 1, 0, {}, []])("rejects the non-boolean %s", (value) => {
    expect(() => optionalBoolean(value, "flag")).toThrow("flag must be a boolean");
  });
});
describe("sidebar width IPC validation", () => {
  it.each([240, 274, 325, 380])("accepts integer %s", (width) => {
    expect(requireSidebarWidthPreference(width)).toBe(width);
  });

  it.each([null, undefined, "300", 239, 381, 400, 401, 300.5, NaN, Infinity])(
    "rejects invalid width %s",
    (width) => {
      expect(() => requireSidebarWidthPreference(width)).toThrow(
        "sidebar width preference must be an integer between 240 and 380",
      );
    },
  );
});

describe("accent theme IPC validation", () => {
  it.each(["minimal-neutral", "vtron", "claude", "sakura", "ocean-breeze", "violet"])(
    "accepts the stable theme id %s",
    (theme) => {
      expect(requireAccentThemePreference(theme)).toBe(theme);
    },
  );

  it.each(["black", "sky", "iris", "emerald", "unknown", null])(
    "rejects the non-current theme id %s",
    (theme) => {
      expect(() => requireAccentThemePreference(theme)).toThrow(
        "accent theme preference is not supported",
      );
    },
  );
});

describe("main window requests from the menu bar popover", () => {
  it("passes the pages it opens and only their fields", () => {
    expect(requireMainWindowRequest({ page: "home", extra: "dropped" })).toEqual({
      page: "home",
      configure_popover: false,
    });
    expect(
      requireMainWindowRequest({ page: "sessions", session_id: "s1", draft: "Fix it" }),
    ).toEqual({ page: "sessions", session_id: "s1", draft: "Fix it", configure_popover: false });
    expect(
      requireMainWindowRequest({ page: "sessions", session_id: "s1", turn_id: "turn-9" }),
    ).toEqual({ page: "sessions", session_id: "s1", turn_id: "turn-9", configure_popover: false });
    expect(requireMainWindowRequest({ page: "quota", provider: "codex" })).toEqual({
      page: "quota",
      provider: "codex",
      configure_popover: false,
    });
    expect(requireMainWindowRequest({ page: "settings", settings_section: "remote" })).toEqual({
      page: "settings",
      settings_section: "remote",
      configure_popover: false,
    });
    expect(requireMainWindowRequest({ page: "settings", settings_section: "storage" })).toEqual({
      page: "settings",
      settings_section: "storage",
      configure_popover: false,
    });
  });

  it.each([
    [{ page: "workspaces" }],
    [{ page: "home", session_id: "s1" }],
    [{ page: "home", session_id: "s1", turn_id: "turn-9" }],
    [{ page: "sessions", draft: "text without a session" }],
    [{ page: "sessions", turn_id: "turn-only-without-session" }],
    [{ page: "sessions", session_id: "s1", turn_id: "" }],
    [{ page: "sessions", session_id: "s1", turn_id: 123 }],
    [{ page: "sessions", session_id: "s1", turn_id: "x".repeat(257) }],
    [{ page: "sessions", session_id: "x".repeat(257) }],
    [{ page: "sessions", session_id: "s1", draft: "x".repeat(100_001) }],
    [{ page: "settings", settings_section: "accounts" }],
    [{ page: "home", provider: "codex" }],
    ["sessions"],
  ])("refuses %j", (request) => {
    expect(() => requireMainWindowRequest(request)).toThrow();
  });

  it("preserves session_id and turn_id when building the initial hash for a recreated main window", () => {
    expect(
      initialMainWindowHash({
        page: "sessions",
        session_id: "s1",
        turn_id: "turn-9",
        configure_popover: false,
      }),
    ).toBe("/sessions?sessionId=s1&turnId=turn-9");
    expect(
      initialMainWindowHash({
        page: "sessions",
        session_id: "s1",
        configure_popover: false,
      }),
    ).toBe("/sessions?sessionId=s1");
    expect(
      initialMainWindowHash({
        page: "home",
        configure_popover: false,
      }),
    ).toBeUndefined();
    expect(initialMainWindowHash(undefined)).toBeUndefined();
  });

  it.each(["turn-9", "0001", "123", "true", "false", "null", "[1]", '{"a":1}', "1e3", '"quoted"'])(
    "round-trips opaque turn_id %j through the real TanStack Router search parser",
    async (turnId) => {
      const hash = initialMainWindowHash({
        page: "sessions",
        session_id: "123",
        turn_id: turnId,
        configure_popover: false,
      });
      expect(hash).toBeDefined();

      // Mirror Electron main's URL hash assignment before handing off to TanStack Router.
      const url = new URL("app://local/index.html");
      url.hash = hash!;
      const initialEntry = url.hash.slice(1);

      const rootRoute = createRootRoute({
        validateSearch: (search: Record<string, unknown>) => ({
          sessionId: typeof search.sessionId === "string" ? search.sessionId : undefined,
          turnId: typeof search.turnId === "string" ? search.turnId : undefined,
        }),
      });
      const sessionsRoute = createRoute({
        getParentRoute: () => rootRoute,
        path: "/sessions",
      });
      const router = createRouter({
        routeTree: rootRoute.addChildren([sessionsRoute]),
        history: createMemoryHistory({ initialEntries: [initialEntry] }),
      });
      await router.load();
      expect(router.state.location.pathname).toBe("/sessions");
      expect(router.state.location.search.sessionId).toBe("123");
      expect(router.state.location.search.turnId).toBe(turnId);
    },
  );
});
