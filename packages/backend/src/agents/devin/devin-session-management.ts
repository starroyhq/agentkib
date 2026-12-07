import { AntigravityAcp, initializeAcpProbe } from "../antigravity/antigravity-acp";
import {
  registerDevinAcpProcess,
  shutdownDevinAcp,
  type DevinProcess,
} from "./devin-acp-processes";
import { devinExecutable } from "./devin-executable";
import { devinChildEnvironment, DevinRoleLogin } from "./devin-role-login";
import { devinSessionLock } from "./devin-session-lock";
import { devinUsesSqliteStore } from "./devin-session-store";

export type DevinManagementOperation = "rename" | "delete";
type Target = { workspace: string; nativeId: string };
type Launch = Extract<
  Awaited<ReturnType<DevinRoleLogin["readiness"]>>,
  { launch: unknown }
>["launch"];
const operationMs = 5_000;
const probeCacheMs = 30_000;

export class DevinManagementRefusal extends Error {}
export class DevinManagementUncertain extends Error {}

function supportsRename(version: string | undefined): boolean {
  const [major, minor, patch] = version?.split(".").map(Number) ?? [];
  return major > 3000 || (major === 3000 && (minor > 16 || (minor === 16 && patch >= 11)));
}

function nativeRefusal(error: { code: bigint; message: string }): string | undefined {
  if (error.code === -32601n) return "unsupported-operation";
  if (
    /already open|open in another client|session[^\n]{0,40}(?:locked|in use)/i.test(error.message)
  )
    return "session-open-elsewhere";
  if (error.code === -32602n) return "devin-run-failed";
}

export class DevinSessionManagement {
  #login = new DevinRoleLogin();
  #binding?: {
    identity: string;
    unsupported: Set<DevinManagementOperation>;
    probe?: { expires: number; canDelete: Promise<boolean> };
  };

  constructor(
    private readonly environment: NodeJS.ProcessEnv,
    private readonly launchRevision?: () => number | undefined,
  ) {}

  async features(target: Target) {
    const readiness = await this.#ready(target, false);
    const { launch, canRename, environment, binding } = readiness;
    const rename = canRename && !binding.unsupported.has("rename");
    if (!binding.probe || binding.probe.expires <= Date.now()) {
      const canDelete = this.#withClient(
        launch,
        target.workspace,
        environment,
        async (client) => client.compatibility?.deleteSession === true,
      ).catch(() => {
        if (binding.probe?.canDelete === canDelete) binding.probe = undefined;
        throw new DevinManagementRefusal("devin-run-failed");
      });
      binding.probe = { expires: Date.now() + probeCacheMs, canDelete };
    }
    const canDelete = await binding.probe.canDelete;
    await this.#assertSqliteStore(environment);
    return {
      rename,
      delete: canDelete && !binding.unsupported.has("delete"),
    };
  }

  async execute(
    target: Target,
    operation: DevinManagementOperation,
    title: string | undefined,
    verifySource: () => Promise<void>,
    beforeDispatch: (writer: DevinProcess) => void,
  ) {
    const { launch, canRename, environment, binding } = await this.#ready(target, true);
    if (binding.unsupported.has(operation) || (operation === "rename" && !canRename))
      throw new DevinManagementRefusal("unsupported-operation");
    await this.#withClient(launch, target.workspace, environment, async (client, writer) => {
      await this.#checkLock(target, environment);
      if (operation === "delete" && !client.compatibility?.deleteSession)
        throw new DevinManagementRefusal("unsupported-operation");
      await verifySource();
      await this.#assertSqliteStore(environment);
      if (!writer) throw new DevinManagementRefusal("session-unavailable");
      const dispatch = () => beforeDispatch(writer);
      const request = await (operation === "delete"
        ? client.deleteSession(target.nativeId, dispatch)
        : client.extRequest(
            "_cognition.ai/session/rename",
            { sessionId: target.nativeId, title },
            dispatch,
          ));
      const deadline = performance.now() + operationMs;
      while (performance.now() < deadline) {
        const event = await client.nextEvent(Math.max(0, deadline - performance.now()));
        if (!event) break;
        if (event.type !== "response" || event.id !== request) continue;
        if (!event.error) return;
        if (event.error.code === -32601n) binding.unsupported.add(operation);
        const reason = nativeRefusal(event.error);
        if (reason) throw new DevinManagementRefusal(reason);
        // Devin can fail to wrap the response after the store transaction commits.
        throw new DevinManagementUncertain("devin-run-failed");
      }
      throw new Error("control-outcome-unconfirmed");
    });
  }

  async #ready(target: Target, fresh: boolean) {
    const environment = devinChildEnvironment({ ...process.env, ...this.environment });
    await this.#assertSqliteStore(environment);
    await this.#checkLock(target, environment);
    const executable = devinExecutable(environment);
    const ready = await this.#login.readiness(executable, environment, this.launchRevision, fresh);
    if (ready.reason) throw new DevinManagementRefusal(ready.reason);
    const { launch } = ready;
    const binding =
      this.#binding?.identity === launch.binding.identity
        ? this.#binding
        : (this.#binding = { identity: launch.binding.identity, unsupported: new Set() });
    return {
      launch,
      environment,
      binding,
      canRename: !!executable && supportsRename(this.#login.observedCliVersion(executable)),
    };
  }

  async #assertSqliteStore(environment: NodeJS.ProcessEnv) {
    if (!(await devinUsesSqliteStore(environment)))
      throw new DevinManagementRefusal("session-unavailable");
  }

  async #checkLock(target: Target, environment: NodeJS.ProcessEnv) {
    const lock = await devinSessionLock(environment, target.nativeId);
    if (lock === "free") return;
    throw new DevinManagementRefusal(
      lock === "external"
        ? "session-open-elsewhere"
        : lock === "owned"
          ? "session-busy"
          : "session-unavailable",
    );
  }

  async #withClient<T>(
    launch: Launch,
    workspace: string,
    environment: NodeJS.ProcessEnv,
    run: (client: AntigravityAcp, writer: DevinProcess | undefined) => Promise<T>,
  ): Promise<T> {
    let writer: DevinProcess | undefined;
    const client = AntigravityAcp.spawn(
      launch.binding.ticket(),
      launch.args,
      workspace,
      // Keep the verified selection for this child even if its config changes during startup.
      { ...environment, DEVIN_SESSION_STORE: "sqlite" },
      {
        timeout: operationMs,
        onSpawn: (acp, child) => {
          writer = registerDevinAcpProcess(acp, child);
        },
      },
    );
    try {
      await initializeAcpProbe(client, operationMs);
      return await run(client, writer);
    } finally {
      await shutdownDevinAcp(client);
    }
  }
}
