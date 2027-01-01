import {
  bindAcpRestart,
  type AcpWriteRoute,
  type DelegatedAcpRestart,
} from "../../managed/effect-handoff";
import { combineEffectSources, type EffectSourceCheck } from "../../managed/effect-permission";
import { AcpUndispatchedError } from "../acp/prompt-dispatch";
import type { AcpId } from "./antigravity-frame-value";

type RestartTransport = {
  grant: DelegatedAcpRestart;
  port: object;
  sessionId: string;
  settings: readonly (readonly [string, string])[];
  originalTarget: EffectSourceCheck;
  generation(): number;
  close(route: AcpWriteRoute, prepare: (deadline: () => void) => void): Promise<AcpId>;
  resume(route: AcpWriteRoute, prepare: () => void): Promise<AcpId>;
  configure(route: AcpWriteRoute, id: string, value: string, prepare: () => void): Promise<AcpId>;
};

export function bindSharedRestartActions(target: RestartTransport) {
  let generation = target.generation();
  const binding = bindAcpRestart(
    target.grant,
    target.port,
    "antigravity",
    target.sessionId,
    combineEffectSources(target.originalTarget, () => {
      if (target.generation() !== generation) throw new AcpUndispatchedError("session-unavailable");
    }),
    target.settings,
  );
  return Object.freeze({
    close: (prepare: (deadline: () => void) => void) =>
      target.close(
        {
          binding,
          step: "agy-close",
          entered: () => {
            generation = target.generation();
          },
        },
        prepare,
      ),
    resume: (prepare: () => void) => target.resume({ binding, step: "agy-resume" }, prepare),
    configure: (id: string, value: string, prepare: () => void) =>
      target.configure({ binding, step: "agy-restore" }, id, value, prepare),
  });
}
