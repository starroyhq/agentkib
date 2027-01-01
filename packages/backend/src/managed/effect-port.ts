import { assertEffectSources, type EffectSourceCheck } from "./effect-permission";

declare const effectTicket: unique symbol;
export type EffectTicket = { readonly [effectTicket]: true };
export type EffectChecks = readonly [EffectSourceCheck, ...EffectSourceCheck[]];

type Reservation<Input> = {
  input: Input;
  checks: EffectChecks;
  state: "pending" | "checking" | "entered" | "retired";
};

export class EffectNotEntered extends Error {
  constructor(readonly failure: unknown) {
    super(failure instanceof Error ? failure.message : "not-dispatched", { cause: failure });
  }
}

/** The transport owner keeps this object private and lends only the bounded operation. */
export function createEffectPort<Input, Result>(
  copy: (input: Input) => Input,
  write: (input: Input) => Result,
) {
  const reservations = new WeakMap<EffectTicket, Reservation<Input>>();
  return Object.freeze({
    seal(input: Input, checks: EffectChecks): EffectTicket {
      if (!checks.length || checks.some((check) => typeof check !== "function"))
        throw new EffectNotEntered(new Error("not-dispatched"));
      const ticket = Object.freeze({}) as EffectTicket;
      reservations.set(ticket, { input: copy(input), checks: [...checks], state: "pending" });
      return ticket;
    },
    enter(ticket: EffectTicket): Result {
      const step = reservations.get(ticket);
      if (!step || step.state !== "pending")
        throw new EffectNotEntered(new Error("not-dispatched"));
      step.state = "checking";
      try {
        assertEffectSources(step.checks);
      } catch (error) {
        step.state = "retired";
        throw new EffectNotEntered(error);
      }
      step.state = "entered";
      return write(step.input);
    },
    entered(ticket: EffectTicket): boolean {
      return reservations.get(ticket)?.state === "entered";
    },
  });
}
