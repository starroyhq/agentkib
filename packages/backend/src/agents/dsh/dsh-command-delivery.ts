import type { ServerResponse } from "node:http";
import { REMOTE_ERROR_CODES, type DshBridgeCommand } from "@agentkib/runtime-protocol";
import {
  combineEffectSources,
  mapEffectRejection,
  type EffectSourceCheck,
} from "../../managed/effect-permission";
import { createEffectPort, EffectNotEntered } from "../../managed/effect-port";
import type { DshIdleAdmission } from "./dsh-idle-admission";
import { dshUndelivered } from "./dsh-send-admission";

export type DshCommandResult = {
  ok: boolean;
  value?: unknown;
  error?: string;
  outcome?: "timeout";
  beforeHandoff?: true;
};

export type DshCommandWaiter = {
  readonly command: DshBridgeCommand;
  readonly delivered: boolean;
  settle(result: DshCommandResult): void;
  timer: ReturnType<typeof setTimeout>;
  idle?: DshIdleAdmission;
};

type RuntimeCommands = {
  queue: DshBridgeCommand[];
  commands: Map<string, DshCommandWaiter>;
};

export type DshCommandAdmission =
  | { readonly kind: "direct"; readonly beforeOffer?: () => void }
  | {
      readonly kind: "bound";
      readonly source: EffectSourceCheck;
      readonly beforeOffer?: () => void;
      readonly idle?: DshIdleAdmission;
    };

type Offer = {
  readonly runtime: RuntimeCommands;
  readonly wireCommand: DshBridgeCommand;
  readonly source: EffectSourceCheck;
  readonly prepare?: () => void;
  entered: boolean;
};

const offers = new WeakMap<DshCommandWaiter, Offer>();

function pending(runtime: RuntimeCommands, waiter: DshCommandWaiter) {
  const offer = offers.get(waiter);
  return (
    offer?.runtime === runtime &&
    !offer.entered &&
    runtime.commands.get(offer.wireCommand.commandId) === waiter
  );
}

/** Assign command identity and wire value while admitting the original request. */
export function waitForDshCommand(
  runtime: RuntimeCommands,
  command: DshBridgeCommand,
  timeoutMs: number,
  admission: DshCommandAdmission,
): Promise<DshCommandResult> {
  if (
    !admission ||
    (admission.kind !== "direct" &&
      (admission.kind !== "bound" || typeof admission.source !== "function")) ||
    runtime.commands.has(command.commandId)
  )
    return Promise.resolve({ ok: false, error: "not-dispatched" });
  return new Promise((resolve) => {
    const assertPending = () => {
      if (!pending(runtime, waiter)) throw new Error("not-dispatched");
    };
    const offer: Offer = {
      runtime,
      wireCommand: structuredClone(command),
      source:
        admission.kind === "bound"
          ? combineEffectSources(assertPending, admission.source)
          : assertPending,
      prepare: admission.beforeOffer,
      entered: false,
    };
    const waiter: DshCommandWaiter = {
      command,
      get delivered() {
        return offer.entered;
      },
      idle: admission.kind === "bound" ? admission.idle : undefined,
      settle: (result) => {
        const id = offer.wireCommand.commandId;
        if (runtime.commands.get(id) === waiter) runtime.commands.delete(id);
        resolve(result);
      },
      timer: setTimeout(() => {
        const index = runtime.queue.indexOf(command);
        if (index >= 0) runtime.queue.splice(index, 1);
        waiter.settle({
          ok: false,
          error: (waiter.idle?.issued ?? waiter.delivered) ? "unknown" : "not-dispatched",
          outcome: "timeout",
        });
      }, timeoutMs),
    };
    waiter.timer.unref();
    offers.set(waiter, offer);
    runtime.commands.set(command.commandId, waiter);
    runtime.queue.push(command);
  });
}

class DshOfferRejected extends Error {
  constructor(
    readonly waiter: DshCommandWaiter,
    readonly cause: unknown,
  ) {
    super("DSH command offer refused");
  }
}

export function offerDshCommands(
  runtime: RuntimeCommands,
  response: ServerResponse,
  readLeads: () => object,
  current: () => boolean,
): void {
  const refuse = (waiter: DshCommandWaiter, error: unknown) => {
    if (!pending(runtime, waiter)) return;
    clearTimeout(waiter.timer);
    waiter.settle(
      error instanceof Error && error.message === REMOTE_ERROR_CODES.controlOutcomeUnconfirmed
        ? { ok: false, error: "unknown" }
        : dshUndelivered(waiter.command.type, error),
    );
  };
  let offered = runtime.queue.splice(0).flatMap((command) => {
    const waiter = runtime.commands.get(command.commandId);
    if (!waiter || waiter.command !== command || !pending(runtime, waiter)) return [];
    try {
      offers.get(waiter)!.prepare?.();
      return [waiter];
    } catch (error) {
      refuse(waiter, error);
      return [];
    }
  });
  response.statusCode = 200;
  response.setHeader("content-type", "application/json");
  response.setHeader("cache-control", "no-store");
  const pollEnded = new Error("DSH poll ended");
  const assertPoll = () => {
    if (response.destroyed || response.writableEnded || !current()) throw pollEnded;
  };
  const port = createEffectPort(
    (batch: { readonly body: string; readonly offers: readonly Offer[] }) => ({
      body: batch.body,
      offers: [...batch.offers],
    }),
    ({ body, offers }) => {
      for (const offer of offers) offer.entered = true;
      response.end(body);
    },
  );
  for (;;) {
    const batch = offered.map((waiter) => offers.get(waiter)!);
    const body = JSON.stringify({
      ...readLeads(),
      commands: batch.map(({ wireCommand }) => wireCommand),
    });
    const checks = offered.map((waiter, index) =>
      mapEffectRejection(batch[index]!.source, (error) => new DshOfferRejected(waiter, error)),
    );
    const assertWaiters = () => {
      assertPoll();
      for (const waiter of offered)
        if (!pending(runtime, waiter))
          throw new DshOfferRejected(waiter, new Error("not-dispatched"));
    };
    try {
      port.enter(port.seal({ body, offers: batch }, [assertPoll, ...checks, assertWaiters]));
      return;
    } catch (error) {
      if (!(error instanceof EffectNotEntered)) throw error;
      const failure = error.failure;
      if (failure === pollEnded) {
        for (const waiter of offered) refuse(waiter, undefined);
        return;
      }
      if (!(failure instanceof DshOfferRejected)) throw failure;
      refuse(failure.waiter, failure.cause);
      offered = offered.filter((waiter) => waiter !== failure.waiter);
    }
  }
}
