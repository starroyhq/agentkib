import { setTimeout as delay } from "node:timers/promises";
import { parseRemoteErrorCode, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { object } from "./claude-managed-io";
import type { ClaudeObservedPermissionMode } from "./claude-managed-runner";
import { shortString } from "./claude-runner-options";

const codes = REMOTE_ERROR_CODES;

export async function claudeHandoverAutoRefusal(
  prepare: () => Promise<unknown>,
  permission: () => ClaudeObservedPermissionMode | null,
  read: (timeoutMs: number) => Promise<unknown>,
  confirm: (applied: unknown) => boolean,
): Promise<string | null> {
  try {
    await prepare();
  } catch (error) {
    return (
      (error instanceof Error && parseRemoteErrorCode(error.message)) ||
      codes.claudeHandoverInitializeUnconfirmed
    );
  }

  const waitForStatus = permission() === null;
  // Initialize may be followed by a status frame carrying the missing evidence.
  if (waitForStatus) await delay(120);
  if (permission() !== "auto") return codes.claudeTerminalHandoverPermissionUnconfirmed;

  const hasModel = (applied: unknown) => object(applied) && shortString(applied.model, 256);
  try {
    let applied = await read(4_000);
    // Repeat only a completed read with missing evidence, keeping just one recheck in total.
    if (!hasModel(applied) && !waitForStatus && permission() === "auto") applied = await read(350);
    if (permission() !== "auto") return codes.claudeTerminalHandoverPermissionUnconfirmed;
    if (!hasModel(applied)) return codes.claudeHandoverSettingsUnconfirmed;
    return confirm(applied) ? null : codes.claudeTerminalHandoverModelUnconfirmed;
  } catch {
    return codes.claudeHandoverSettingsUnconfirmed;
  }
}
