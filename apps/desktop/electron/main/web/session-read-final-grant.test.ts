// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WebAccessService, type HostSessionRequest } from "./service";

const afterLegacyRead = vi.hoisted(() => vi.fn<() => void>());
vi.mock("./session-read-routes", async (importActual) => {
  const routes = await importActual<typeof import("./session-read-routes")>();
  return {
    ...routes,
    async legacyReadState(...args: Parameters<typeof routes.legacyReadState>) {
      const reply = await routes.legacyReadState(...args);
      afterLegacyRead();
      return reply;
    },
    async legacySessionImage(...args: Parameters<typeof routes.legacySessionImage>) {
      const reply = await routes.legacySessionImage(...args);
      afterLegacyRead();
      return reply;
    },
  };
});

it.each([
  {
    path: "/session-images?sessionId=s&imageId=opaque",
    operation: "session-image",
    result: { mimeType: "image/png", base64: "YWJj" },
  },
  {
    path: "/read-state?sessionId=s",
    operation: "read-state",
    result: { readState: { status: "unread", version: "native:one" } },
  },
])(
  "rechecks the authorized reader at the $operation response",
  async ({ path, operation, result }) => {
    const dir = await mkdtemp(join(tmpdir(), "agentkib-session-read-exit-"));
    let account = "first";
    const sessionRequest = vi.fn(async ({ host: { request, scope } }: HostSessionRequest) => {
      expect(scope).toBeUndefined();
      if (request.operation === "catalog-scope")
        return {
          handled: true,
          session: { id: "s", agent: "codex", workspace_id: "w", workspaceRegistered: true },
        };
      expect(request.operation).toBe(operation);
      return result;
    });
    const service = new WebAccessService({
      dataDir: dir,
      staticDir: dir,
      supportsCatalogScope: true,
      account: {
        signedIn: () => true,
        accountId: () => account,
        ensureDeviceOwner: vi.fn(async () => undefined),
        registerDevice: vi.fn(async () => ({})),
      },
      sessionRequest,
      conversationHub: {} as ConstructorParameters<typeof WebAccessService>[0]["conversationHub"],
    });
    try {
      await service.initialize();
      expect(await service.localRequest(path)).toEqual({ status: 200, body: result });
      // Move the grant after the helper's async check, before the route receives its result.
      afterLegacyRead.mockImplementationOnce(() => {
        account = "second";
      });
      sessionRequest.mockClear();
      expect(await service.localRequest(path)).toEqual({
        status: 409,
        body: { error: "access_changed" },
      });
      expect(sessionRequest.mock.calls.map(([call]) => call.host.request.operation)).toEqual([
        "catalog-scope",
        operation,
        "catalog-scope",
      ]);
    } finally {
      await service.shutdown();
      await rm(dir, { recursive: true, force: true });
      afterLegacyRead.mockReset();
    }
  },
);
