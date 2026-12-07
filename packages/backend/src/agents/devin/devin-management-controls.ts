import { createHash } from "node:crypto";
import { z } from "zod";
import { completeNativeDeleteReceipt, isPendingNativeReceipt } from "../../control-receipt";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  managedSessionHasUnknownCommands,
  replayManagedCommand,
} from "../../managed-ledger";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import { conversationReadKey, ReadStateLedger } from "../../read-state-ledger";
import type { SessionReaders } from "../../session-readers";
import { stableJson } from "../../sessions/control-admission";
import type { BackendStore } from "../../store";
import { DEVIN_EXECUTION_MODE } from "./devin-managed-runner";
import { devinResumeCommand } from "./devin-resume-command";
import {
  DevinManagementRefusal,
  DevinManagementUncertain,
  DevinSessionManagement,
  type DevinManagementOperation,
} from "./devin-session-management";
import { devinSessionHome } from "./devin-sessions";

const deleteSchema = z
  .object({
    operation: z.literal("delete"),
    requestId: z.string().uuid(),
    deviceId: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[A-Za-z0-9_:-]+$/),
    sessionId: z.string().min(1).max(256),
    runtimeBootId: z.string().min(1).max(256),
    expectedRevision: z.number().int().nonnegative(),
    experimentalEnabled: z.boolean(),
  })
  .strict();

type Request = Omit<z.infer<typeof deleteSchema>, "operation" | "deviceId"> & {
  operation: DevinManagementOperation;
  deviceId?: string;
  name?: string;
};
type Host = {
  dataDir: string;
  environment: NodeJS.ProcessEnv;
  runtimeBootId: string;
  store: BackendStore;
  sessions: SessionReaders;
  launchRevision?(): number | undefined;
  isShuttingDown(): boolean;
  queueHasWork(sessionId: string): boolean;
  forgetSession(sessionId: string): void;
  sessionGone?(sessionId: string): Promise<void>;
  catalogChanged?(): void;
};
type RunnerState = { busy: boolean; revision: unknown };
type DeleteProof = {
  sessionId: string;
  deviceId: string;
  workspaceId: string;
  workspace: string;
  nativeId: string;
  source: string;
};
const unavailable = (reason: string) => ({ available: false, reason });
const available = (supported: boolean) =>
  supported ? { available: true } : unavailable("unsupported-operation");
const refusal = (reason: string) => new DevinManagementRefusal(reason);

export class DevinManagementControls {
  #managing = new Set<string>();
  #sending = new Map<string, number>();
  // The ledger binds the request; this boot alone observed its store before dispatch.
  #deleteProofs = new Map<string, DeleteProof>();
  #client: DevinSessionManagement;

  constructor(
    private readonly host: Host,
    private readonly runner: (id: string) => RunnerState | undefined,
    private readonly removed: (id: string) => void,
    private readonly renamed: (id: string) => void,
  ) {
    this.#client = new DevinSessionManagement(host.environment, host.launchRevision);
  }

  isManaging(id: string) {
    return this.#managing.has(id);
  }

  async sending(
    request: Pick<Request, "sessionId" | "requestId" | "deviceId" | "expectedRevision">,
    fingerprint: string,
    run: () => Promise<unknown>,
  ) {
    const { sessionId: id, requestId } = request;
    if (this.isManaging(id)) {
      const { dataDir, runtimeBootId } = this.host;
      const prior = claimManagedCommand(
        dataDir,
        requestId,
        id,
        fingerprint,
        request.deviceId ?? null,
        {
          operation: "send",
          runtimeBootId,
          expectedRevision: request.expectedRevision,
          workspaceId: this.host.store.sessions.get(id)?.workspace_id ?? null,
          executionMode: DEVIN_EXECUTION_MODE,
        },
      );
      if (prior) return prior;
      const result = {
        sessionId: id,
        requestId,
        runtimeBootId,
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        reason: "session-busy",
      };
      finishManagedCommand(dataDir, requestId, result);
      return result;
    }
    this.#sending.set(id, (this.#sending.get(id) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const remaining = (this.#sending.get(id) ?? 1) - 1;
      if (remaining) this.#sending.set(id, remaining);
      else this.#sending.delete(id);
    }
  }

  async delete(value: unknown) {
    const request = deleteSchema.parse(value);
    const fingerprint = createHash("sha256").update(stableJson(value)).digest("hex");
    return (
      replayManagedCommand(this.host.dataDir, request.requestId, fingerprint) ??
      this.execute(request, fingerprint)
    );
  }

  async receipt(value: unknown, deviceId: string): Promise<unknown> {
    const { dataDir, runtimeBootId, sessions, store } = this.host;
    if (
      !isPendingNativeReceipt(value) ||
      value.operation !== "delete" ||
      value.executionMode !== DEVIN_EXECUTION_MODE ||
      value.runtimeBootId !== runtimeBootId
    )
      return value;
    const { requestId, sessionId, workspaceId } = value;
    const proof = this.#deleteProofs.get(requestId);
    if (
      proof?.deviceId !== deviceId ||
      proof.sessionId !== sessionId ||
      proof.workspaceId !== workspaceId ||
      this.isManaging(sessionId)
    )
      return value;
    this.#managing.add(sessionId);
    try {
      const snapshot = await sessions.devinManagementSnapshot(proof.nativeId, proof.workspace);
      if (snapshot?.state !== "absent" || snapshot.source !== proof.source) return value;
      const current = store.sessions.get(sessionId);
      if (
        (current && (current.agent !== "devin" || current.workspace_id !== workspaceId)) ||
        lexicalPathIdentity(canonicalize(store.workspacePath(workspaceId))) !==
          lexicalPathIdentity(proof.workspace)
      )
        return value;
      this.#cleanDeletedSession(sessionId, proof.nativeId);
      await this.host.sessionGone?.(sessionId);
      const settled = completeNativeDeleteReceipt(dataDir, deviceId, value);
      if (!isPendingNativeReceipt(settled)) {
        this.#deleteProofs.delete(requestId);
        this.host.catalogChanged?.();
      }
      return settled;
    } catch {
      // Keep the original proof for the next receipt check if reads or cleanup fail.
      return value;
    } finally {
      this.#managing.delete(sessionId);
    }
  }

  #cleanDeletedSession(sessionId: string, nativeId: string) {
    this.removed(sessionId);
    this.host.store.sql.run("DELETE FROM conversation_pins WHERE session_id=?", sessionId);
    new ReadStateLedger(this.host.dataDir).forget(
      conversationReadKey("devin", devinSessionHome(this.host.environment), nativeId),
    );
    this.host.forgetSession(sessionId);
  }

  async resumeCommand(id: string) {
    const target = await this.#target(id);
    return devinResumeCommand(target.workspace, target.nativeId, {
      ...process.env,
      ...this.host.environment,
    });
  }

  async #target(id: string) {
    const resolved = await this.host.sessions.resolve(id).catch(() => null);
    if (resolved?.native.agent !== "devin" || resolved.summary.archived)
      throw refusal("session-unavailable");
    const { workspace_id: workspaceId } = resolved.summary;
    const workspace = canonicalize(this.host.store.workspacePath(workspaceId));
    if (lexicalPathIdentity(workspace) !== lexicalPathIdentity(resolved.workspace))
      throw refusal("session-workspace-mismatch");
    return {
      workspace,
      workspaceId,
      nativeId: resolved.native.native_ref,
      native: resolved.native,
    };
  }

  #assertIdle(id: string) {
    if (this.#sending.has(id) || this.runner(id)?.busy || this.host.queueHasWork(id))
      throw refusal("session-busy");
    if (managedSessionHasUnknownCommands(this.host.dataDir, id))
      throw refusal("control-outcome-unconfirmed");
  }

  async features(id: string, experimental: boolean) {
    const assertIdle = () => {
      if (this.isManaging(id)) throw refusal("session-busy");
      this.#assertIdle(id);
    };
    try {
      if (!experimental) throw refusal("control-disabled");
      assertIdle();
      const target = await this.#target(id);
      const native = await this.host.sessions.devinManagementSnapshot(
        target.nativeId,
        target.workspace,
      );
      if (native?.state !== "readable") throw refusal("session-unavailable");
      const features = await this.#client.features(target);
      assertIdle();
      return { rename: available(features.rename), delete: available(features.delete) };
    } catch (error) {
      const feature = unavailable(
        error instanceof DevinManagementRefusal ? error.message : "session-unavailable",
      );
      return { rename: feature, delete: feature };
    }
  }

  async execute(request: Request, fingerprint: string, beforeNativeDispatch?: () => void) {
    const { sessionId, requestId, operation } = request;
    const { runtimeBootId, dataDir } = this.host;
    const workspaceAtClaim = this.host.store.sessions.get(sessionId)?.workspace_id ?? null;
    const prior = claimManagedCommand(
      dataDir,
      requestId,
      sessionId,
      fingerprint,
      request.deviceId ?? null,
      {
        operation,
        workspaceId: workspaceAtClaim,
        runtimeBootId,
        expectedRevision: request.expectedRevision,
        executionMode: DEVIN_EXECUTION_MODE,
      },
    );
    if (prior) return prior;
    const finish = (outcome: "accepted" | "not-dispatched" | "unknown", reason?: string) => {
      const accepted = outcome === "accepted";
      const result = {
        sessionId,
        requestId,
        runtimeBootId,
        accepted,
        completed: accepted,
        controlOutcome: outcome,
        ...(reason && { reason }),
        ...(accepted && operation === "delete" && { deleted: true }),
      };
      if (outcome !== "unknown") {
        finishManagedCommand(dataDir, requestId, result);
        this.#deleteProofs.delete(requestId);
      }
      return result;
    };
    const assertCurrent = () => {
      if (this.host.isShuttingDown()) throw refusal("session-unavailable");
      if (
        !request.experimentalEnabled ||
        request.runtimeBootId !== runtimeBootId ||
        request.expectedRevision !== (this.runner(sessionId)?.revision ?? 0)
      )
        throw refusal("stale-or-disabled-control");
      this.#assertIdle(sessionId);
    };
    if (this.isManaging(sessionId)) return finish("not-dispatched", "session-busy");
    this.#managing.add(sessionId);
    let dispatched = false;
    try {
      assertCurrent();
      const title = request.name?.trim();
      if (operation === "rename" && !title) return finish("not-dispatched", "invalid-request");
      const target = await this.#target(sessionId);
      if (target.workspaceId !== workspaceAtClaim) throw refusal("session-workspace-mismatch");
      const read = () =>
        this.host.sessions.devinManagementSnapshot(target.nativeId, target.workspace);
      const before = await read();
      if (before?.state !== "readable") return finish("not-dispatched", "session-unavailable");
      let uncertainReason = "control-outcome-unconfirmed";
      try {
        await this.#client.execute(
          target,
          operation,
          title,
          async () => {
            const current = await read();
            if (current?.state !== "readable" || current.source !== before.source)
              throw refusal("session-unavailable");
          },
          () => {
            assertCurrent();
            const current = this.host.store.sessions.get(sessionId);
            if (
              current?.agent !== "devin" ||
              current.archived ||
              current.workspace_id !== target.workspaceId ||
              lexicalPathIdentity(
                canonicalize(this.host.store.workspacePath(current.workspace_id)),
              ) !== lexicalPathIdentity(target.workspace)
            )
              throw refusal("session-workspace-mismatch");
            beforeNativeDispatch?.();
            dispatchManagedCommand(dataDir, requestId);
            dispatched = true;
            if (operation === "delete" && request.deviceId) {
              this.#deleteProofs.set(requestId, {
                sessionId,
                deviceId: request.deviceId,
                workspaceId: target.workspaceId,
                workspace: target.workspace,
                nativeId: target.nativeId,
                source: before.source,
              });
            }
          },
        );
      } catch (error) {
        if (!dispatched || error instanceof DevinManagementRefusal) throw error;
        if (error instanceof DevinManagementUncertain) uncertainReason = error.message;
      }
      const after = await read();
      const confirmed =
        after?.source === before.source &&
        (operation === "delete"
          ? after.state === "absent"
          : after.state === "readable" && after.title === title);
      if (!confirmed) return finish("unknown", uncertainReason);
      if (operation === "delete") {
        this.#cleanDeletedSession(sessionId, target.nativeId);
      } else {
        this.host.store.sessions.sync(
          target.workspaceId,
          "devin",
          [{ ...target.native, title: title! }],
          false,
        );
        this.renamed(sessionId);
      }
      this.host.catalogChanged?.();
      return finish("accepted");
    } catch (error) {
      if (error instanceof DevinManagementRefusal) return finish("not-dispatched", error.message);
      return dispatched
        ? finish("unknown", "control-outcome-unconfirmed")
        : finish("not-dispatched", "session-unavailable");
    } finally {
      this.#managing.delete(sessionId);
    }
  }
}
