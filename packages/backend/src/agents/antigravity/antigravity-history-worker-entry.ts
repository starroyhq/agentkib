import { parentPort, workerData } from "node:worker_threads";
import {
  executeAntigravityHistory,
  type AntigravityHistoryRequest,
  type AntigravityHistoryReply,
} from "./antigravity-history-worker";
import { AntigravityLocalHistory } from "./antigravity-local-history";

const environment = workerData as { HOME?: unknown };
if (!parentPort || typeof environment?.HOME !== "string") throw new Error("Invalid history worker");
const port = parentPort;
const history = new AntigravityLocalHistory({ HOME: environment.HOME });
port.on("message", (input: AntigravityHistoryRequest) => {
  const send = (reply: AntigravityHistoryReply) => port.postMessage(reply);
  void executeAntigravityHistory(history, input).then(
    (value) => send({ value }),
    (error: unknown) =>
      send({ error: error instanceof Error ? error.message : "Antigravity history failed" }),
  );
});
