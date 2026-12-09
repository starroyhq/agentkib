// @vitest-environment jsdom

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vitest";
import { initialMainWindowHash } from "../../../electron/main/ipc/validation";
import { appSearchSchema } from "./app-search-schema";

describe("appSearchSchema", () => {
  it.each(["library", "workspace", "discover"])(
    "accepts the Skills section %s without losing other search fields",
    (skillSection) => {
      const search = {
        assetSection: "skills",
        catalogTarget: "mcp-network",
        skillSection,
        workspaceAssetSection: "native",
        workspaceView: "storage",
        sessionId: "saved-session",
      };
      expect(appSearchSchema.parse(search)).toMatchObject(search);
    },
  );
  it("safely drops missing or invalid Skills sections", () => {
    expect(appSearchSchema.parse({}).skillSection).toBeUndefined();
    for (const skillSection of ["unknown", "Library", true, null, 1, ["library"], {}])
      expect(appSearchSchema.parse({ assetSection: "skills", skillSection })).toMatchObject({
        assetSection: "skills",
        skillSection: undefined,
      });
  });
  it("only accepts the supported MCP network destination", () => {
    expect(
      appSearchSchema.parse({ assetSection: "mcp", catalogTarget: "mcp-network" }),
    ).toMatchObject({
      assetSection: "mcp",
      catalogTarget: "mcp-network",
    });
    for (const catalogTarget of ["mcp", "unknown", true, null, 1]) {
      expect(appSearchSchema.parse({ catalogTarget }).catalogTarget).toBeUndefined();
    }
  });
  it("accepts the pre-compaction history choice only as true", () => {
    expect(appSearchSchema.parse({ handoffPreCompaction: true }).handoffPreCompaction).toBe(true);
    for (const value of [false, "true", 1, null])
      expect(appSearchSchema.parse({ handoffPreCompaction: value }).handoffPreCompaction).toBe(
        undefined,
      );
    expect(appSearchSchema.parse({}).handoffPreCompaction).toBeUndefined();
  });
  it.each(["sessions-messaging", "sessions-continuation"])(
    "preserves the new Sessions destination %s",
    (settingsTarget) => {
      const search = { settingsSection: "sessions", settingsTarget };
      expect(appSearchSchema.parse(search)).toMatchObject(search);
    },
  );
  it.each(["notifications-channels", "notifications-categories", "notifications-quiet-hours"])(
    "preserves the Notifications destination %s",
    (settingsTarget) => {
      const search = { settingsSection: "notifications", settingsTarget };
      expect(appSearchSchema.parse(search)).toMatchObject(search);
    },
  );
  it("keeps settings Agent selection distinct from a workspace Agent", () => {
    expect(
      appSearchSchema.parse({
        agent: "codex",
        settingsSection: "integrations",
        settingsTarget: "integrations-agents",
        settingsAgent: "claude-code",
        settingsAgentFilter: "available",
      }),
    ).toMatchObject({
      agent: "codex",
      settingsAgent: "claude-code",
      settingsAgentFilter: "available",
      settingsTarget: "integrations-agents",
    });
    expect(appSearchSchema.parse({ agent: "codex" }).settingsAgent).toBeUndefined();
  });
  it("drops malformed settings Agent and filter fields without changing other navigation", () => {
    for (const settingsAgent of ["not-an-agent", true, null, {}, ["codex"]])
      expect(
        appSearchSchema.parse({ settingsAgent, settingsSection: "integrations" }),
      ).toMatchObject({ settingsAgent: undefined, settingsSection: "integrations" });
    expect(
      appSearchSchema.parse({ settingsAgentFilter: "unknown" }).settingsAgentFilter,
    ).toBeUndefined();
  });

  it.each(["turn-9", "0001", "123", "true", "false", "null", "[1]", '{"a":1}', "1e3", '"quoted"'])(
    "round-trips recreated main-window hash turn_id %j through TanStack Router and appSearchSchema",
    async (turnId) => {
      const hash = initialMainWindowHash({
        page: "sessions",
        session_id: "123",
        turn_id: turnId,
        configure_popover: false,
      });
      expect(hash).toBeDefined();

      const url = new URL("app://local/index.html");
      url.hash = hash!;

      const rootRoute = createRootRoute({ validateSearch: appSearchSchema });
      const sessionsRoute = createRoute({
        getParentRoute: () => rootRoute,
        path: "/sessions",
      });
      const router = createRouter({
        routeTree: rootRoute.addChildren([sessionsRoute]),
        history: createMemoryHistory({ initialEntries: [url.hash.slice(1)] }),
      });
      await router.load();
      expect(router.state.location.pathname).toBe("/sessions");
      expect(router.state.location.search.sessionId).toBe("123");
      expect(router.state.location.search.turnId).toBe(turnId);
    },
  );
});
