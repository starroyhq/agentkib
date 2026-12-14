import { createHash } from "node:crypto";
import { z } from "zod";
import { isPendingNativeReceipt, readControlReceipt } from "../../control-receipt";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  managedSessionHasUnknownCommands,
  notifyManagedCommandResolution,
  replayManagedCommand,
} from "../../managed-ledger";
import { hasUnfinishedQueuedUpload } from "../../sessions/queued-acp-uploads";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import { conversationReadKey, ReadStateLedger } from "../../read-state-ledger";
import type { SessionReaders } from "../../session-readers";
import { stableJson } from "../../sessions/control-admission";
import type { BackendStore } from "../../store";
import { runOutsideTask } from "../../task-executor";
import { DEVIN_EXECUTION_MODE } from "./devin-managed-runner";
import type { DevinProcess } from "./devin-acp-processes";
import { retirePreviousDevinCommands, settleDevinManagement } from "./devin-management-receipts";
import { devinResumeCommand } from "./devin-resume-command";
import {
  DevinManagementRefusal,
  DevinManagementUncertain,
  DevinSessionManagement,
  type DevinManagementOperation,
} from "./devin-session-management";
import { devinSessionHome } from "./devin-sessions";
import type { NativeSession } from "../../session-store";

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
  runOperation<T>(run: () => Promise<T>): Promise<T>;
  queueHasWork(sessionId: string): boolean;
  forgetSession(sessionId: string): void;
  sessionGone?(sessionId: string): Promise<void>;
  catalogChanged?(): void;
};
type RunnerState = { busy: boolean; revision: unknown };
type ManagementProof = {
  requestId: string;
  sessionId: string;
  deviceId: string | undefined;
  operation: DevinManagementOperation;
  title: string | undefined;
  workspaceId: string;
  workspace: string;
  nativeId: string;
  native: NativeSession;
  source: string;
  writer: DevinProcess;
};
const unavailable = (reason: string) => ({ available: false, reason });
const available = (supported: boolean) =>
  supported ? { available: true } : unavailable("unsupported-operation");
const refusal = (reason: string) => new DevinManagementRefusal(reason);

export class DevinManagementControls {
  #managing = new Set<string>();
  #sending = new Map<string, number>();
  // The ledger binds the request; this boot alone observed its store before dispatch.
  #proofs = new Map<string, ManagementProof>();
  #client: DevinSessionManagement;

  constructor(
    private readonly host: Host,
    private readonly runner: (id: string) => RunnerState | undefined,
    private readonly removed: (id: string) => void,
    private readonly renamed: (id: string) => void,
  ) {
    this.#client = new DevinSessionManagement(host.environment, host.launchRevision);
    retirePreviousDevinCommands(host.dataDir, host.runtimeBootId);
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
    const { dataDir, runtimeBootId } = this.host;
    if (
      !isPendingNativeReceipt(value) ||
      value.executionMode !== DEVIN_EXECUTION_MODE ||
      value.runtimeBootId !== runtimeBootId
    )
      return value;
    const { requestId, sessionId, workspaceId } = value;
    const proof = this.#proofs.get(sessionId);
    if (
      proof?.deviceId !== deviceId ||
      proof.requestId !== requestId ||
      proof.workspaceId !== workspaceId ||
      proof.operation !== value.operation
    )
      return value;
    await this.reconcile(sessionId);
    return readControlReceipt(dataDir, { requestId, deviceId });
  }

  async reconcile(sessionId: string) {
    const proof = this.#proofs.get(sessionId);
    if (!proof || proof.writer.isAlive() || this.isManaging(sessionId)) return;
    this.#managing.add(sessionId);
    let resolved = false;
    try {
      if (await proof.writer.waitForExit(0)) resolved = !!(await this.#observe(proof, true));
    } finally {
      this.#managing.delete(sessionId);
      if (resolved) notifyManagedCommandResolution(this.host.dataDir, proof.requestId);
    }
  }

  async #observe(proof: ManagementProof, late: boolean) {
    const { dataDir, runtimeBootId, sessions, store } = this.host;
    const { sessionId, workspaceId, operation } = proof;
    try {
      const snapshot = await sessions.devinManagementSnapshot(proof.nativeId, proof.workspace);
      if (!snapshot || snapshot.source !== proof.source) return;
      const current = store.sessions.get(sessionId);
      if (
        (current && (current.agent !== "devin" || current.workspace_id !== workspaceId)) ||
        lexicalPathIdentity(canonicalize(store.workspacePath(workspaceId))) !==
          lexicalPathIdentity(proof.workspace)
      )
        return;
      let accepted: boolean;
      if (operation === "delete") {
        accepted = snapshot.state === "absent";
        if (accepted) {
          this.#cleanDeletedSession(sessionId, proof.nativeId);
          // The synchronous RPC already hands successful deletions to orchestration.
          if (late) await this.host.sessionGone?.(sessionId);
        }
      } else {
        if (snapshot.state !== "readable") return;
        accepted = snapshot.title === proof.title;
        if (
          current &&
          !current.archived &&
          snapshot.title !== null &&
          snapshot.title !== current.title
        ) {
          store.sessions.sync(
            workspaceId,
            "devin",
            [{ ...proof.native, title: snapshot.title }],
            false,
          );
        }
        if (accepted) this.renamed(sessionId);
      }
      const settled = settleDevinManagement(dataDir, runtimeBootId, proof, accepted);
      if (!settled) return;
      this.#proofs.delete(sessionId);
      if (operation === "rename" || accepted) this.host.catalogChanged?.();
      return settled;
    } catch {
      // Keep the original evidence so a later control or receipt read can try again.
      return;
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
    if (
      managedSessionHasUnknownCommands(this.host.dataDir, id) ||
      hasUnfinishedQueuedUpload(this.host.dataDir, id, DEVIN_EXECUTION_MODE)
    )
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
    await this.reconcile(sessionId);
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
    const finish = (outcome: "not-dispatched" | "unknown", reason: string) => {
      const result = {
        sessionId,
        requestId,
        runtimeBootId,
        accepted: false,
        completed: false,
        controlOutcome: outcome,
        reason,
      };
      if (outcome !== "unknown") finishManagedCommand(dataDir, requestId, result);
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
    let resolved = false;
    let waitingFor: DevinProcess | undefined;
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
          (writer) => {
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
            this.#proofs.set(sessionId, {
              ...target,
              requestId,
              sessionId,
              deviceId: request.deviceId,
              operation,
              title,
              source: before.source,
              writer,
            });
          },
        );
      } catch (error) {
        if (!dispatched || error instanceof DevinManagementRefusal) throw error;
        if (error instanceof DevinManagementUncertain) uncertainReason = error.message;
      }
      const proof = this.#proofs.get(sessionId);
      if (!dispatched || !proof) return finish("not-dispatched", "session-unavailable");
      if (!(await proof.writer.waitForExit(0))) waitingFor = proof.writer;
      const observed = waitingFor ? undefined : await this.#observe(proof, false);
      resolved = !!observed;
      return observed ?? finish("unknown", uncertainReason);
    } catch (error) {
      if (error instanceof DevinManagementRefusal) {
        if (dispatched) this.#proofs.delete(sessionId);
        return finish("not-dispatched", error.message);
      }
      return dispatched
        ? finish("unknown", "control-outcome-unconfirmed")
        : finish("not-dispatched", "session-unavailable");
    } finally {
      this.#managing.delete(sessionId);
      if (resolved) notifyManagedCommandResolution(dataDir, requestId);
      waitingFor?.onExit(() => {
        void runOutsideTask(() => this.host.runOperation(() => this.reconcile(sessionId))).catch(
          () => undefined,
        );
      });
    }
  }
}
