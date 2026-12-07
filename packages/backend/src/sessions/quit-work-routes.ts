import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { z } from "zod";
import { parameters } from "../rpc";
import { quitWorkPrepareSchema, type QuitWork } from "./quit-work";

const { quitWorkPrepare, quitWorkList, quitWorkResume } = RUNTIME_METHODS;

export function isQuitWorkRoute(method: string) {
  return method === quitWorkPrepare || method === quitWorkList || method === quitWorkResume;
}

interface QuitWorkAdmission {
  admitQuit(ticket?: string, reserve?: boolean, allowUnconfirmed?: boolean): Promise<boolean>;
  cancelQuitAdmission(): null;
}

export function handleQuitWorkRoute(
  method: typeof quitWorkPrepare | typeof quitWorkList | typeof quitWorkResume,
  params: Record<string, unknown>,
  work: QuitWork,
  host: QuitWorkAdmission,
) {
  if (method === quitWorkPrepare) {
    const { admission, cancelAdmission } = parameters(quitWorkPrepareSchema, params);
    if (cancelAdmission) return host.cancelQuitAdmission();
    if (admission) {
      const { ticket, reserve, allowUnconfirmed } = admission;
      return host.admitQuit(ticket, reserve, allowUnconfirmed).then((allowed) => ({ allowed }));
    }
    return work.prepare();
  }
  if (method === quitWorkList) {
    const { includeTerminalResults } = parameters(
      z.object({ includeTerminalResults: z.boolean().optional() }).strict(),
      params,
    );
    return work.list(includeTerminalResults);
  }
  const { id } = parameters(z.object({ id: z.uuid() }).strict(), params);
  return work.resume(id);
}
