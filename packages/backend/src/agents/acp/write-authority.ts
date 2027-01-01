import { AsyncLocalStorage } from "node:async_hooks";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  combineEffectSources,
  includesEffectSource,
  type EffectSourceCheck,
} from "../../managed/effect-permission";

type Purpose = "send" | "stop" | "approve";
type Authority = { purpose: Purpose; source: EffectSourceCheck; finished: boolean };
const authority = new AsyncLocalStorage<Authority>();
const preparation = new Set([
  "session/load",
  "session/resume",
  "session/new",
  "session/set_config_option",
]);

/** A delegated business route cannot regain ordinary ACP authority by losing a forwarded check. */
export function runWithAcpWriteAuthority<T>(
  purpose: Purpose,
  source: EffectSourceCheck,
  run: () => Promise<T>,
): Promise<T> {
  const action = { purpose, source, finished: false };
  return authority.run(action, async () => {
    try {
      return await run();
    } finally {
      action.finished = true;
    }
  });
}

/** Narrow protocol housekeeping remains independent of the business action. */
export function acpWriteSource(
  frame: unknown,
  source?: EffectSourceCheck,
): EffectSourceCheck | undefined {
  const action = authority.getStore();
  if (!action || typeof frame !== "object" || !frame) return source;
  const { method, result } = frame as {
    method?: string;
    result?: { outcome?: { outcome?: string } };
  };
  const required =
    (action.purpose === "send" && method === "session/prompt") ||
    (action.purpose === "stop" && method === "session/cancel") ||
    (action.purpose === "approve" && result?.outcome?.outcome === "selected");
  if (!required && (action.purpose !== "send" || !method || !preparation.has(method)))
    return source;
  const original = () => {
    if (action.finished || (required && !source))
      throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
  };
  const bound = source && includesEffectSource(source, action.source);
  return combineEffectSources(bound ? undefined : action.source, original, source);
}
