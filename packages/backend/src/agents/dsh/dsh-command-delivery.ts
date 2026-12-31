import type { ServerResponse } from "node:http";
import { REMOTE_ERROR_CODES, type DshBridgeCommand } from "@agentkib/runtime-protocol";
import {
  assertEffectSources,
  mapEffectRejection,
  type EffectSourceCheck,
} from "../../managed/effect-permission";
import type { DshIdleAdmission } from "./dsh-idle-admission";
import { dshUndelivered } from "./dsh-send-admission";

export type DshCommandWaiter = {
  command: DshBridgeCommand;
  delivered: boolean;
  settle(result: { ok: boolean; value?: unknown; error?: string; outcome?: "timeout" }): void;
  timer: ReturnType<typeof setTimeout>;
  beforeOffer?: () => void;
  source?: EffectSourceCheck;
  idle?: DshIdleAdmission;
};

class DshOfferRejected extends Error {
  constructor(
    readonly waiter: DshCommandWaiter,
    readonly cause: unknown,
  ) {
    super("DSH command offer refused");
  }
}

export function offerDshCommands(
  runtime: { queue: DshBridgeCommand[]; commands: Map<string, DshCommandWaiter> },
  response: ServerResponse,
  readLeads: () => object,
  current: () => boolean,
): void {
  const refuse = (waiter: DshCommandWaiter, error: unknown) => {
    clearTimeout(waiter.timer);
    waiter.settle(
      error instanceof Error && error.message === REMOTE_ERROR_CODES.controlOutcomeUnconfirmed
        ? { ok: false, error: "unknown" }
        : dshUndelivered(waiter.command.type, error),
    );
  };
  let offered = runtime.queue.splice(0).flatMap((command) => {
    const waiter = runtime.commands.get(command.commandId);
    if (!waiter) return [];
    try {
      waiter.beforeOffer?.();
      return [waiter];
    } catch (error) {
      refuse(waiter, error);
      return [];
    }
  });
  const leads = readLeads();
  response.statusCode = 200;
  response.setHeader("content-type", "application/json");
  response.setHeader("cache-control", "no-store");
  const pollEnded = new Error("DSH poll ended");
  const assertPoll = () => {
    if (response.destroyed || response.writableEnded || !current()) throw pollEnded;
  };
  for (;;) {
    const body = JSON.stringify({ commands: offered.map(({ command }) => command), ...leads });
    try {
      assertEffectSources([
        ...offered.flatMap((waiter) =>
          waiter.source
            ? [mapEffectRejection(waiter.source, (error) => new DshOfferRejected(waiter, error))]
            : [],
        ),
        assertPoll,
      ]);
    } catch (error) {
      if (error === pollEnded) {
        for (const waiter of offered) refuse(waiter, undefined);
        return;
      }
      if (!(error instanceof DshOfferRejected)) throw error;
      refuse(error.waiter, error.cause);
      offered = offered.filter((waiter) => waiter !== error.waiter);
      continue;
    }
    try {
      response.end(body);
    } finally {
      for (const waiter of offered) waiter.delivered = true;
    }
    return;
  }
}
