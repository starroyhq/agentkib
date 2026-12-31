import { fork } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, workerData } from "node:worker_threads";

if (isMainThread) {
  const [data, workspaceId, nativeId] = process.argv.slice(2);
  const { createServer } = await import("vite");
  const vite = await createServer({
    configFile: false,
    logLevel: "silent",
    cacheDir: join(data, "catalog-writer-vite"),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, watch: null },
    appType: "custom",
  });
  const { BackendStore } = await vite.ssrLoadModule(resolve("../../packages/backend/src/store.ts"));
  const store = new BackendStore(join(data, "agentkib.db"));
  store.sql.database.exec("PRAGMA busy_timeout = 0");
  process.once("disconnect", async () => {
    store.close();
    await vite.close();
  });
  process.on("message", (message) => {
    if (message === "close") return process.disconnect();
    try {
      store.sessions.sync(
        workspaceId,
        "claude-code",
        [
          {
            native_ref: nativeId,
            agent: "claude-code",
            title: "Independently moved Lead",
            created_at: null,
            updated_at: null,
            message_count: 1,
            git_branch: null,
            archived: false,
            sidechain: false,
            availability: "readable",
            origin: "interactive",
          },
        ],
        false,
      );
      const published = store.sessions.get(store.sessions.id("claude-code", nativeId));
      process.send(published?.workspace_id === workspaceId ? 1 : 3);
    } catch (error) {
      const busy = typeof error.errcode === "number" && [5, 6].includes(error.errcode & 0xff);
      process.send(busy ? 2 : 3);
    }
  });
  process.send("ready");
} else {
  // The broker can receive process IPC while the parent is in a synchronous SQLite commit.
  const { data, workspaceId, nativeId, completion } = workerData;
  const state = new Int32Array(completion);
  const child = fork(fileURLToPath(import.meta.url), [data, workspaceId, nativeId], {
    execArgv: [],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const complete = (result) => {
    Atomics.store(state, 0, result);
    Atomics.notify(state, 0);
  };
  parentPort.on("message", (message) => child.send(message));
  child.on("message", (message) => {
    if (message === "ready") parentPort.postMessage(message);
    else complete(message);
  });
  child.once("error", () => complete(3));
  child.once("exit", (code) => {
    complete(3);
    if (code !== 0) process.exitCode = 1;
    parentPort.close();
  });
}
