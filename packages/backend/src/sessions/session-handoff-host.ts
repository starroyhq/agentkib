import {
  continueCursorNativeImport,
  CursorImportOutcomeUnknownError,
  reconcileCursorNativeImport,
} from "../cursor-native-import";
import type { DshHistoryImport } from "../agents/dsh/history-import";
import {
  continueNativeImport,
  reconcileNativeImport,
  NativeImportOutcomeUnknownError,
} from "../session-native-import-owner";
import { prepareSessionHandoff } from "../session-continuation";
import { planSessionHandoff } from "../session-handoff-plan";
import { applySessionHandoff } from "../session-handoff-apply";
import {
  launchDshHandoff,
  launchPreparedHandoff,
  prepareHandoffLaunch,
} from "../session-handoff-launch";
import { commitTask } from "../task-executor";
import { z } from "zod";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import type { BackendRoutingDependencies } from "./backend-routing-dependencies";

export class SessionHandoffHost {
  constructor(private readonly deps: BackendRoutingDependencies) {}

  async requestHandoff(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === RUNTIME_METHODS.prepareSessionHandoff)
      return prepareSessionHandoff(
        params,
        this.deps.sessions!,
        this.deps.store!.sessions,
        this.deps.store!,
        this.deps.handoffWork.commands,
        { ...process.env, ...this.deps.environment },
        this.deps.cursorBridge,
        this.deps.dshBridge,
      );
    if (method === RUNTIME_METHODS.planSessionHandoff)
      return planSessionHandoff(
        params,
        this.deps.sessions!,
        this.deps.store!.sessions,
        this.deps.store!,
        this.deps.dataDir!,
        { ...process.env, ...this.deps.environment },
        this.deps.handoffWork.commands,
        this.deps.cursorBridge,
        this.deps.dshBridge,
      );
    // DSH continues a handoff file as a new session in the running DSH, not in a terminal.
    if (
      method === RUNTIME_METHODS.launchSessionHandoff &&
      params.mode === "handoff-file" &&
      params.target_agent === "deepseek-harness"
    )
      return launchDshHandoff(params, this.deps.store!, this.deps.dshBridge);
    if (method === RUNTIME_METHODS.continueSessionHandoff)
      return this.#continueSessionHandoff(params);
    if (
      method === RUNTIME_METHODS.launchSessionHandoff &&
      params.mode === "native-import" &&
      params.target_agent === "deepseek-harness"
    )
      return this.#dshHistoryImport().launch(params);
    if (
      method === RUNTIME_METHODS.launchSessionHandoff &&
      params.mode === "native-import" &&
      params.target_agent === "cursor"
    )
      return reconcileCursorNativeImport(
        params,
        this.deps.sessions!,
        this.deps.store!.sessions,
        this.deps.store!,
        this.deps.dataDir!,
        this.deps.cursorBridge!,
        { ...process.env, ...this.deps.environment },
      );
    if (method === RUNTIME_METHODS.launchSessionHandoff && params.mode === "native-import")
      await reconcileNativeImport(
        this.deps.dataDir!,
        params,
        this.deps.handoffWork.commands,
        { ...process.env, ...this.deps.environment },
        this.deps.store!,
      );
    if (method === RUNTIME_METHODS.launchSessionHandoff)
      return prepareHandoffLaunch(
        params,
        this.deps.store!,
        this.deps.handoffWork.commands,
        {
          ...process.env,
          ...this.deps.environment,
        },
        this.deps.dataDir,
      ).then((prepared) =>
        launchPreparedHandoff(prepared, this.deps.dataDir!, {
          ...process.env,
          ...this.deps.environment,
        }),
      );
    throw new Error("Unknown session handoff method");
  }

  #dshHistoryImport(): DshHistoryImport {
    return new this.deps.DshHistoryImport(
      this.deps.dataDir!,
      this.deps.store!,
      this.deps.sessions!,
      this.deps.dshBridge,
      {
        ...process.env,
        ...this.deps.environment,
      },
    );
  }

  async #continueSessionHandoff(value: unknown): Promise<unknown> {
    const environment = { ...process.env, ...this.deps.environment };
    const request = z.object({ launchRequest: z.unknown() }).passthrough().parse(value);
    const launchRequest = request.launchRequest as { mode?: unknown; target_agent?: unknown };
    if (launchRequest?.mode === "native-import") {
      if (launchRequest.target_agent === "cursor") {
        try {
          return await continueCursorNativeImport(
            value,
            this.deps.sessions!,
            this.deps.store!.sessions,
            this.deps.store!,
            this.deps.dataDir!,
            this.deps.cursorBridge!,
            environment,
          );
        } catch (error) {
          if (!(error instanceof CursorImportOutcomeUnknownError)) throw error;
          return {
            status: "import-outcome-unknown",
            error: {
              key: "errors.handoff.importOutcomeUnknown",
              params: {},
              detail: error instanceof Error ? error.message : String(error),
            },
          };
        }
      }
      try {
        if (launchRequest.target_agent === "deepseek-harness") {
          const receipt = await this.#dshHistoryImport().continue(value);
          return { status: "launched", receipt };
        }
        await continueNativeImport(
          value,
          this.deps.sessions!,
          this.deps.store!.sessions,
          this.deps.store!,
          this.deps.dataDir!,
          environment,
          this.deps.handoffWork.commands,
        );
      } catch (error) {
        if (!(error instanceof NativeImportOutcomeUnknownError)) throw error;
        return {
          status: "import-outcome-unknown",
          error: {
            key: "errors.handoff.importOutcomeUnknown",
            params: {},
            detail: error instanceof Error ? error.message : String(error),
          },
        };
      }
      try {
        const prepared = await prepareHandoffLaunch(
          request.launchRequest,
          this.deps.store!,
          this.deps.handoffWork.commands,
          environment,
          this.deps.dataDir,
        );
        const receipt = await launchPreparedHandoff(prepared, this.deps.dataDir!, environment);
        return { status: "launched", receipt };
      } catch (error) {
        return {
          status: "applied-launch-failed",
          error: {
            key: "errors.handoff.launchAfterApplyFailed",
            params: {},
            detail: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }
    const dsh =
      launchRequest?.mode === "handoff-file" &&
      (launchRequest as { target_agent?: unknown }).target_agent === "deepseek-harness";
    const prepared = dsh
      ? null
      : await prepareHandoffLaunch(
          request.launchRequest,
          this.deps.store!,
          this.deps.handoffWork.commands,
          environment,
          this.deps.dataDir,
        );
    await commitTask(() =>
      applySessionHandoff(value, this.deps.store!, this.deps.dataDir!, environment),
    );
    try {
      const receipt = prepared
        ? await launchPreparedHandoff(prepared, this.deps.dataDir!, environment)
        : await launchDshHandoff(request.launchRequest, this.deps.store!, this.deps.dshBridge);
      return { status: "launched", receipt };
    } catch (error) {
      return {
        status: "applied-launch-failed",
        error: {
          key: "errors.handoff.launchAfterApplyFailed",
          params: {},
          detail: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
}
