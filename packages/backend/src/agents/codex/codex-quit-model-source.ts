import { createHash } from "node:crypto";
import type {
  QuitWorkSource,
  QuitWorkSourceWitness,
} from "../../sessions/quit-work-source-witness";
import { stableJson } from "../../sessions/control-fingerprint";
import { observeReadDeliveryDirectory } from "../../sessions/read-delivery-source";
import { REMOTE_ERROR_CODES, type RemoteErrorCode } from "@agentkib/runtime-protocol";
import type { CodexAppServerSession } from "./codex-app-server";

export class CodexQuitEvidencePending extends Error {
  constructor(readonly reason: RemoteErrorCode = REMOTE_ERROR_CODES.modelUnverified) {
    super(reason);
  }
  static from(error: unknown) {
    return error instanceof CodexQuitEvidencePending ? error : new CodexQuitEvidencePending();
  }
}

export type CodexQuitModelOrigin = { scopedLogin: string; configuration: string };

export type CodexQuitModelContext = {
  requestId: string;
  turnId: string;
  settings: string;
  history: string;
  upgrade: boolean;
};

export type CodexQuitModelTarget = {
  id: string;
  home: string;
  cwd: string;
  workspace?: string;
  workspace_id?: string;
  native_id?: string | null;
  created_at?: string;
  model?: string | null;
  effort?: string | null;
  service_tier?: string | null;
  mode?: string | null;
};

export async function readCodexQuitBackend(session: CodexAppServerSession, cwd: string) {
  const result = await session.request(
    "config/read",
    { cwd, includeLayers: false },
    undefined,
    2_500,
  );
  const config = result && typeof result === "object" && "config" in result ? result.config : null;
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new CodexQuitEvidencePending();
  const fields = config as Record<string, unknown>;
  // Native account routing proves the OpenAI endpoint. A custom model backend
  // needs independent evidence about its identity and is outside this witness.
  if (fields.model_provider !== null && fields.model_provider !== "openai") return;
  if (fields.openai_base_url !== null) return;
  const chatgpt = fields.chatgpt_base_url;
  if (
    chatgpt !== "https://chatgpt.com/backend-api/" &&
    chatgpt !== "https://chatgpt.com/backend-api"
  )
    return;
  return createHash("sha256")
    .update(
      stableJson([
        "openai",
        fields.forced_chatgpt_workspace_id ?? null,
        fields.forced_login_method ?? null,
      ]),
    )
    .digest("hex");
}

export function codexQuitModelWitness(
  origin: CodexQuitModelOrigin,
  target: CodexQuitModelTarget,
  context: CodexQuitModelContext,
): QuitWorkSourceWitness | undefined {
  if (
    !target.workspace ||
    !target.workspace_id ||
    !target.native_id ||
    !target.created_at ||
    !target.model
  )
    return;
  const workspace = observeReadDeliveryDirectory("workspace", target.workspace);
  const home = observeReadDeliveryDirectory("home", target.home);
  if (workspace.state !== "directory" || home.state !== "directory") return;
  // The request ID separates otherwise identical observations across checkpoints.
  // No account ID, path, settings, auth data, or reusable account hash is written.
  const digest = createHash("sha256")
    .update(
      stableJson([
        "codex-quit-model-origin-v1",
        context.requestId,
        target.id,
        target.created_at,
        target.native_id,
        context.turnId,
        context.upgrade,
        target.workspace_id,
        workspace,
        home,
        target.cwd,
        context.settings,
        context.history,
        target.model,
        target.effort ?? null,
        target.service_tier ?? null,
        target.mode ?? "default",
        origin.scopedLogin,
        origin.configuration,
      ]),
    )
    .digest("hex");
  return { version: 1, digest };
}

export type CodexQuitModelSource = QuitWorkSource & {
  context: Omit<CodexQuitModelContext, "requestId">;
};
