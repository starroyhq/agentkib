// @vitest-environment node
import { CONVERSATION_PROTOCOL_VERSION, RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationHub } from "../conversation-hub";
import { approveLegacyBrowser } from "./legacy-pairing-fixture";
import { WebAccessService } from "./service";

const preferenceRoute = "/settings/send-while-running";
type Preference = "queue" | "steer";
type PreferenceInput = { preference?: Preference; ifUnset?: boolean };

let directory: string;
let origin: string;
let service: WebAccessService;
let saved: Preference | null;
const hostPreference = vi.fn(async (input?: PreferenceInput) => {
  const previous = saved;
  if (input?.preference !== undefined && (!input.ifUnset || saved === null))
    saved = input.preference;
  return { preference: saved, changed: previous !== saved };
});

async function browser(access?: "full" | "read" | "scoped") {
  const base = `${origin}/api/web/v1`;
  const initial = await fetch(`${base}/access`);
  const cookie = initial.headers.get("set-cookie")!.split(";")[0]!;
  const { csrfToken } = await initial.json();
  const headers = { Cookie: cookie, Origin: origin, "X-AgentKib-Protocol": "2" };
  const request = async (path: string, body?: unknown, csrf = csrfToken) => {
    const response = await fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...headers, "X-CSRF-Token": csrf, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  if (access === "scoped") {
    await approveLegacyBrowser(service, cookie, { send: true, settings: true });
  } else if (access) {
    const code = (await service.request({ operation: "generate-code", access })).code!.value;
    expect(await request("/pair", { name: "Browser", code })).toMatchObject({
      status: 200,
      body: { status: "approved" },
    });
  }
  const stream = (signal: AbortSignal) =>
    fetch(`${base}/stream?protocolVersion=${CONVERSATION_PROTOCOL_VERSION}&catalogPatch=2`, {
      headers,
      signal,
    });
  return { request, stream };
}

const ok = (preference: Preference | null) => ({ status: 200, body: { preference } });

describe("host follow-up preference routes", () => {
  beforeEach(async () => {
    saved = null;
    hostPreference.mockClear();
    directory = await mkdtemp(join(tmpdir(), "ak-follow-up-http-"));
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const { port } = listener.address() as AddressInfo;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    origin = `http://127.0.0.1:${port}`;
    const options = {
      dataDir: directory,
      staticDir: directory,
      verifiedExperimental: true,
      sendWhileRunningPreference: hostPreference,
      runtimeRequest: async () => ({ sessions: [] }),
      workspaceRequest: async () => [],
      conversationHub: new ConversationHub(async (method) =>
        method === RUNTIME_METHODS.sessionsUnsubscribe
          ? { removed: true }
          : { subscriptionId: "directory-subscription", cursor: "directory-cursor", events: [] },
      ),
    };
    service = new WebAccessService(options);
    await service.initialize();
    await service.request({
      operation: "configure",
      enabled: true,
      port,
      externalOrigin: "",
      experimentalEnabled: true,
    });
  });

  afterEach(async () => {
    await service?.shutdown();
    await rm(directory, { recursive: true, force: true });
  });

  it("shares the host value across desktop and browser and preserves a saved choice over migration", async () => {
    const web = await browser("full");
    expect(await service.localRequest(preferenceRoute)).toEqual(ok(null));
    expect(await web.request(preferenceRoute)).toEqual(ok(null));
    expect(
      await service.localRequest(preferenceRoute, { preference: "steer", ifUnset: true }),
    ).toEqual(ok("steer"));
    expect(await web.request(preferenceRoute)).toEqual(ok("steer"));
    expect(await web.request(preferenceRoute, { preference: "queue" })).toEqual(ok("queue"));
    expect(await service.localRequest(preferenceRoute)).toEqual(ok("queue"));
    expect(await web.request(preferenceRoute, { preference: "steer", ifUnset: true })).toEqual(
      ok("queue"),
    );
    expect(await service.localRequest(preferenceRoute)).toEqual(ok("queue"));
  });

  it("requires a fully authorized pairing and a valid CSRF token for changes", async () => {
    const guest = await browser();
    expect((await guest.request(preferenceRoute)).status).toBe(401);
    expect((await guest.request(preferenceRoute, { preference: "steer" })).status).toBe(401);
    for (const access of ["read", "scoped"] as const) {
      const restricted = await browser(access);
      expect((await restricted.request(preferenceRoute)).status).toBe(403);
      expect((await restricted.request(preferenceRoute, { preference: "steer" })).status).toBe(403);
    }
    const web = await browser("full");
    expect((await web.request(preferenceRoute, { preference: "steer" }, "wrong")).status).toBe(403);
    expect((await web.request(preferenceRoute, { preference: "unexpected" })).status).toBe(400);
    expect(hostPreference).not.toHaveBeenCalled();
  });

  it("notifies an already-open paired directory when desktop changes the host value", async () => {
    const web = await browser("full");
    const response = await web.stream(AbortSignal.timeout(3000));
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let frames = "";
    async function readThrough(event: string) {
      while (!frames.includes(`event: ${event}\n`)) {
        const next = await reader.read();
        if (next.done) throw new Error(`missing ${event} frame`);
        frames += decoder.decode(next.value, { stream: true });
      }
    }
    try {
      await readThrough("session-ready");
      expect(await service.localRequest(preferenceRoute, { preference: "steer" })).toEqual(
        ok("steer"),
      );
      await readThrough("send-while-running-changed");
      expect(await web.request(preferenceRoute)).toEqual(ok("steer"));
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  });
});
