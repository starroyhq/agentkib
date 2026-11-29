import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { HandoffWork } from "./handoff-work";
import type { McpCatalogReadInput } from "./mcp-read-worker-task";
import { RpcFault } from "./rpc";
import {
  BackendTaskError,
  BoundedTaskQueue,
  currentTask,
  TaskAdmissionError,
} from "./task-executor";

type HubStatus = NonNullable<McpCatalogReadInput["hub"]>;

/** One MCP worker, with enough waiters to admit the shared read lane's 12 requests. */
export class McpReadWork {
  #worker: HandoffWork;
  readonly #queue = new BoundedTaskQueue({
    name: "MCP catalog reads",
    capacity: 11,
    timeoutMs: 30_000,
  });

  constructor(readonly filename: string) {
    this.#worker = new HandoffWork({ filename });
  }

  async read(source: Omit<McpCatalogReadInput, "hub">, hub: () => HubStatus) {
    const task = currentTask();
    try {
      return await this.#queue.run(
        async (readTask) => {
          if (this.#worker.closed) this.#worker = new HandoffWork({ filename: this.filename });
          const connection =
            source.method === RUNTIME_METHODS.checkMcpConnections ? hub() : undefined;
          const result = await this.#worker.read(
            "mcp-catalog-read",
            { ...source, hub: connection },
            readTask,
          );
          if (result.fault)
            throw new RpcFault(result.fault.code, result.fault.message, result.fault.data);
          return result.value;
        },
        task?.signal,
        task?.deadlineAt,
      );
    } catch (error) {
      if (error instanceof BackendTaskError && error.reason === "queue-full")
        throw new TaskAdmissionError();
      throw error;
    }
  }

  async close() {
    await this.#queue.close();
    await this.#worker.close();
  }
}
