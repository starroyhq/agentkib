import { parentPort, workerData } from "node:worker_threads";
import type {
  AntigravityHistoryRequest,
  AntigravityHistoryReply,
} from "./antigravity-history-worker";
import { AntigravityLocalHistory } from "./antigravity-local-history";

const environment = workerData as { HOME?: unknown; AGENTKIB_ENABLE_ANTIGRAVITY_ACP?: unknown };
if (!parentPort || typeof environment?.HOME !== "string") throw new Error("Invalid history worker");
const port = parentPort;
const history = new AntigravityLocalHistory({
  HOME: environment.HOME,
  ...(environment.AGENTKIB_ENABLE_ANTIGRAVITY_ACP === "1" && {
    AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
  }),
});
port.on("message", (input: AntigravityHistoryRequest) => {
  const send = (reply: AntigravityHistoryReply) => port.postMessage(reply);
  void (
    input.method === "records"
      ? history.records(...input.args)
      : input.method === "readEvents"
        ? history.readEvents(...input.args)
        : history.readDocument(...input.args)
  ).then(
    (value) => send({ value }),
    (error: unknown) =>
      send({ error: error instanceof Error ? error.message : "Antigravity history failed" }),
  );
});
