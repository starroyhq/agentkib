import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { LOCAL_RUNTIME_AGENT_ACCOUNT } from "@agentkib/backend/local-runtime-ipc";
import { DesktopRuntimeHost } from "../electron/main/runtime-host";
import { RuntimeRouter } from "../electron/main/runtime-router";
import { createStdioTransport } from "../electron/main/runtime-transport";

const { createIsolatedWorkerEnvironment } = createRequire(import.meta.url)(
  "../scripts/backend-worker-smoke-environment.cjs",
) as { createIsolatedWorkerEnvironment(root: string): NodeJS.ProcessEnv };

it("serves desktop account requests on the attached backend using only validated inputs", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "attached-account-")));
  const dataDir = path.join(root, "data");
  for (const dir of [dataDir, path.join(root, "tmp")]) mkdirSync(dir);
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const { port } = listener.address() as AddressInfo;
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  writeFileSync(
    path.join(dataDir, "preferences.json"),
    JSON.stringify({
      session_index_enabled: false,
      session_content_search_enabled: false,
      mcp_network: { port, lan_enabled: false, lan_risk_accepted: false },
    }),
  );
  const environment = {
    ...createIsolatedWorkerEnvironment(root),
    PATH: root,
    CODEX_HOME: "relative",
  };
  const host = new DesktopRuntimeHost({
    executablePath: process.execPath,
    args: [path.resolve("dist-electron/backend.cjs")],
    clientVersion: "test",
    maxRestarts: 0,
    createTransport: (options) => createStdioTransport({ ...options, environment }),
  });
  const router = new RuntimeRouter(host, dataDir);
  onTestFinished(async () => {
    await router.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await router.start();
  const request = (input: unknown) => router.request(LOCAL_RUNTIME_AGENT_ACCOUNT, input);
  await expect(
    request({ agent: "codex", action: "login", executable: "/untrusted" }),
  ).rejects.toMatchObject({ code: -32602, message: "invalid_agent_account_request" });
  await expect(request({ agent: "codex", action: "login" })).rejects.toMatchObject({
    code: -32001,
    message: "account_unavailable",
  });
  await expect(request({ agent: "codex", action: "status" })).resolves.toEqual({
    state: "unknown",
    loginAvailable: false,
  });
});
