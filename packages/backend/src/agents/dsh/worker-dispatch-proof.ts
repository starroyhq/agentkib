import {
  workerDispatchOutputProof,
  type WorkerDispatchAdapter,
} from "../../orchestration/worker-dispatch-proof";

export const dshWorkerDispatchProof: WorkerDispatchAdapter = ({ id, tool_name, content }) => {
  if (
    typeof id === "string" &&
    id.startsWith("dsh-tool:") &&
    tool_name === "worker_send" &&
    typeof content === "string"
  )
    return workerDispatchOutputProof(content);
};
