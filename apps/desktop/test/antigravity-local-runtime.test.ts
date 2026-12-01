import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  AntigravityHistory,
  antigravityLocalRef,
} from "../../../packages/backend/src/agents/antigravity/antigravity-history";
import {
  AntigravityLocalRuntime,
  antigravityNativePage,
} from "../../../packages/backend/src/agents/antigravity/antigravity-local-runtime";
import type { AntigravityLocalRecord } from "../../../packages/backend/src/agents/antigravity/antigravity-local-store";

const id = "11111111-2222-3333-4444-555555555555";
const dispose: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of dispose.splice(0).reverse()) await close();
});
const record: AntigravityLocalRecord = {
  surface: "app",
  id,
  workspace: "/fixture",
  title: "History",
  created_at: null,
  updated_at: null,
  message_count: 2,
  availability: "readable",
};
const steps = [
  {
    type: "CORTEX_STEP_TYPE_USER_INPUT",
    userInput: { userResponse: "hello 🌍" },
    metadata: { createdAt: "2026-11-10T00:00:00Z" },
  },
  {
    type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
    plannerResponse: {
      response: "draft",
      modifiedResponse: "visible answer",
      thinking: "PRIVATE THINKING",
    },
  },
  { type: "CORTEX_STEP_TYPE_RUN_COMMAND", runCommand: { commandLine: "DO NOT EXECUTE" } },
];
async function fixture(handler: http.RequestListener) {
  const home = mkdtempSync(path.join(os.tmpdir(), "antigravity-readonly-"));
  dispose.push(() => rmSync(home, { recursive: true, force: true }));
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  dispose.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((e) => (e ? reject(e) : resolve()));
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  const daemon = path.join(home, ".gemini/antigravity/daemon");
  mkdirSync(daemon, { recursive: true });
  const file = path.join(daemon, "ls_fixture.json");
  writeFileSync(
    file,
    JSON.stringify({ pid: process.pid, httpPort: address.port, csrfToken: "synthetic-test-token" }),
  );
  return {
    home,
    file,
    server,
    port: address.port,
    runtime: new AntigravityLocalRuntime({ HOME: home }),
  };
}
const setGlobalProxyFromEnv = (
  http as typeof http & {
    setGlobalProxyFromEnv?: (env: NodeJS.ProcessEnv) => () => void;
  }
).setGlobalProxyFromEnv;
describe("Antigravity native read-only history", () => {
  it("reads the verified visible fields and excludes reasoning and commands", () => {
    const result = antigravityNativePage({ steps }, id, null, 10);
    expect(result.events.map((x) => [x.kind, x.content])).toEqual([
      ["user-message", "hello 🌍"],
      ["agent-message", "visible answer"],
    ]);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE THINKING|DO NOT EXECUTE/);
    expect(result.warnings).toContain("history.warning.partial");
  });
  it("pages in order and rejects cursors from a changed history", () => {
    const latest = antigravityNativePage({ steps }, id, null, 1);
    expect(latest.events[0]?.content).toBe("visible answer");
    expect(antigravityNativePage({ steps }, id, latest.next_cursor, 1).events[0]?.content).toBe(
      "hello 🌍",
    );
    expect(() =>
      antigravityNativePage({ steps: steps.slice(0, 1) }, id, latest.next_cursor, 1),
    ).toThrow(/cursor/);
    expect(() => antigravityNativePage({ steps }, "another-id", latest.next_cursor, 1)).toThrow(
      /cursor/,
    );
  });
  it("binds native cursors to the source and workspace even for migration copies", () => {
    const page = antigravityNativePage({ steps }, id, null, 1, "app:/workspace-a");
    for (const scope of ["ide:/workspace-a", "app:/workspace-b"])
      expect(() => antigravityNativePage({ steps }, id, page.next_cursor, 1, scope)).toThrow(
        /cursor/,
      );
  });
  it("uses only the authenticated loopback read route with PROD_UI verbosity", async () => {
    const requests: unknown[] = [];
    const f = await fixture((req, res) => {
      let body = "";
      req.on("data", (x) => (body += x));
      req.on("end", () => {
        requests.push({
          url: req.url,
          method: req.method,
          token: req.headers["x-codeium-csrf-token"],
          body: JSON.parse(body),
        });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(req.url?.endsWith("GetAllCascadeTrajectories") ? {} : { steps }));
      });
    });
    expect(f.runtime.available("app")).toBe(true);
    expect((await f.runtime.events(record, null, 5))?.events).toHaveLength(2);
    expect(requests).toEqual([
      {
        url: "/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories",
        method: "POST",
        token: "synthetic-test-token",
        body: {},
      },
      {
        url: "/exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps",
        method: "POST",
        token: "synthetic-test-token",
        body: { cascadeId: id, stepOffset: 0, trajectoryVerbosity: 2 },
      },
      {
        url: "/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories",
        method: "POST",
        token: "synthetic-test-token",
        body: {},
      },
    ]);
  });
  it("does not start a daemon when the application is closed", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "antigravity-offline-"));
    dispose.push(() => rmSync(home, { recursive: true, force: true }));
    expect(new AntigravityLocalRuntime({ HOME: home }).available("app")).toBe(false);
  });
  /** An App history on disk for [workspace]; a body makes it readable, otherwise title only. */
  function localApp(home: string, workspace: string, body?: string) {
    const root = path.join(home, ".gemini/antigravity");
    mkdirSync(path.join(root, "conversations"), { recursive: true });
    writeFileSync(path.join(root, `conversations/${id}.pb`), Buffer.from([10, 255, 14]));
    const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
    try {
      db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT,workspace_uris TEXT,last_modified_time TEXT,raw_summary BLOB);
 CREATE TABLE conversations_fts(conversation_id TEXT,chunk_index INTEGER,chunk_first_step INTEGER,chunk_last_step INTEGER,user_body TEXT,agent_body TEXT,user_step_byte_offsets BLOB,agent_step_byte_offsets BLOB);`);
      db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,NULL)").run(
        id,
        "Local title",
        JSON.stringify([pathToFileURL(workspace).href]),
        "2026-11-10T00:00:00Z",
      );
      if (body)
        db.prepare("INSERT INTO conversations_fts VALUES(?,0,0,1,?,?,?,?)").run(
          id,
          body,
          "Local reply",
          Buffer.from(JSON.stringify([[0, 0]])),
          Buffer.from(JSON.stringify([[1, 0]])),
        );
    } finally {
      db.close();
    }
  }
  async function packedHistory(env: NodeJS.ProcessEnv, body?: string) {
    let requests = 0;
    const f = await fixture((req, res) => {
      requests++;
      res.end(
        JSON.stringify(
          req.url?.endsWith("GetAllCascadeTrajectories") ? { trajectorySummaries: {} } : { steps },
        ),
      );
    });
    const workspace = path.join(f.home, "workspace");
    mkdirSync(workspace);
    localApp(f.home, workspace, body);
    const history = new AntigravityHistory(
      { HOME: f.home, ...env },
      { workerFilename: path.resolve("dist-electron/backend-antigravity-history.cjs") },
    );
    dispose.push(() => history.close());
    return { history, workspace, requests: () => requests };
  }
  const source = {
    workspace_id: "fixture",
    agent: "antigravity",
    title: "Fixture",
    created_at: null,
    updated_at: null,
    git_branch: null,
  };

  it("browses and reads local history through the packaged worker with no request to the App's local service (U150)", async () => {
    const { history, workspace, requests } = await packedHistory({}, "Local question");
    const ref = antigravityLocalRef("app", id);
    expect((await history.list(workspace)).sessions).toMatchObject([
      { native_ref: ref, title: "Local title", availability: "readable" },
    ]);
    const document = await history.readDocument(ref, source, workspace);
    expect(JSON.stringify(document)).toContain("Local question");
    expect(requests()).toBe(0);
  });
  it("reads a title-only local session as an empty page through the packaged worker without any request", async () => {
    const { history, workspace, requests } = await packedHistory({});
    const ref = antigravityLocalRef("app", id);
    expect((await history.list(workspace)).sessions).toMatchObject([
      { native_ref: ref, title: "Local title", availability: "metadata-only" },
    ]);
    await expect(history.readEvents(ref, null, 20, workspace)).resolves.toMatchObject({
      events: [],
      next_cursor: null,
    });
    expect(requests()).toBe(0);
  });
  it("still asks the App's local service through the packaged worker once the internal switch is on", async () => {
    const { history, workspace, requests } = await packedHistory(
      { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" },
      "Local question",
    );
    await history.list(workspace);
    expect(requests()).toBeGreaterThan(0);
  });
  it.skipIf(!setGlobalProxyFromEnv)(
    "connects directly to the native daemon even when Node has an HTTP proxy",
    async () => {
      const origin = await fixture((req, res) => {
        res.end(JSON.stringify(req.url?.endsWith("GetAllCascadeTrajectories") ? {} : { steps }));
      });
      const proxiedHeaders: unknown[] = [];
      const proxy = await fixture((req, res) => {
        proxiedHeaders.push(req.headers["x-codeium-csrf-token"]);
        res.setHeader("Connection", "close");
        res.end("{}");
      });
      // Node 24 tunnels fetch through CONNECT. Keep the tunnel inside this fixture
      // so the same request handler records any headers sent through the proxy.
      proxy.server.on("connect", (req, socket, head) => {
        if (req.url !== "127.0.0.1:" + origin.port) {
          socket.destroy();
          return;
        }
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        proxy.server.emit("connection", socket);
        if (head.length) socket.unshift(head);
        socket.resume();
      });
      const restoreProxy = setGlobalProxyFromEnv!({
        HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
        NO_PROXY: "",
      });
      try {
        // Verify this Node process actually routes ordinary fetch calls through the proxy.
        const probe = await fetch(`http://127.0.0.1:${origin.port}/probe`, {
          signal: AbortSignal.timeout(2_500),
        });
        await probe.text();
        expect(proxiedHeaders).toEqual([undefined]);
        const page = await origin.runtime.events(record, null, 5);
        expect(proxiedHeaders).toEqual([undefined]);
        expect(page?.events).toHaveLength(2);
      } finally {
        restoreProxy();
      }
    },
  );
  it("never follows redirects or leaks native errors/credentials", async () => {
    const f = await fixture((_req, res) => {
      res.writeHead(302, { location: "http://example.invalid/" });
      res.end();
    });
    await expect(f.runtime.events(record, null, 5)).rejects.toThrow(
      "Antigravity native history could not be read",
    );
  });
  it("refuses invalid ports and malformed daemon metadata", async () => {
    const f = await fixture((_req, res) => res.end('{"steps":[] }'));
    writeFileSync(
      f.file,
      JSON.stringify({ pid: process.pid, httpPort: 70000, csrfToken: "token" }),
    );
    expect(f.runtime.available("app")).toBe(false);
    writeFileSync(f.file, "malformed private native metadata");
    expect(() => f.runtime.available("app")).toThrow("Antigravity runtime metadata is invalid");
  });
  it.skipIf(process.platform === "win32")(
    "rejects symlinked native metadata directories",
    async () => {
      const f = await fixture((_req, res) => res.end("{}"));
      const daemon = path.dirname(f.file),
        elsewhere = path.join(f.home, "elsewhere");
      mkdirSync(elsewhere);
      rmSync(daemon, { recursive: true });
      symlinkSync(elsewhere, daemon);
      expect(f.runtime.available("app")).toBe(false);
    },
  );
});
