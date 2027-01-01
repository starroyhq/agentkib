import { assertEffectSources, type EffectSourceCheck } from "./effect-permission";

type RestartHost = "devin" | "antigravity";
export type AcpRestartStep = "devin-cancel" | "agy-close" | "agy-resume";

declare const restartGrant: unique symbol;
declare const restartTarget: unique symbol;
declare const restartFrame: unique symbol;
export type DelegatedAcpRestart = { readonly [restartGrant]: true };
export type BoundAcpRestart = { readonly [restartTarget]: true };
export type AcpRestartFrame = { readonly [restartFrame]: true };

export type AcpWriteRoute =
  | "ordinary"
  | {
      binding: BoundAcpRestart;
      step: AcpRestartStep;
      entered?: () => void;
    };

export function acpRestartWrite(route: AcpWriteRoute) {
  if (route === "ordinary") return;
  if (!route?.binding) throw refuse();
  return route;
}

const steps: Record<RestartHost, readonly AcpRestartStep[]> = {
  devin: ["devin-cancel"],
  antigravity: ["agy-close", "agy-resume"],
};
const methods: Record<AcpRestartStep, string> = {
  "devin-cancel": "session/cancel",
  "agy-close": "session/close",
  "agy-resume": "session/resume",
};
type Action = {
  host: RestartHost;
  request: object;
  source: EffectSourceCheck;
  target?: Target;
  entered: number;
  closeAcknowledged: boolean;
  closed: boolean;
};
type Target = {
  action: Action;
  transport: object;
  sessionId: string;
  originalTarget: EffectSourceCheck;
  frame?: AcpRestartFrame;
};
const grants = new WeakMap<DelegatedAcpRestart, Action>();
const targets = new WeakMap<BoundAcpRestart, Target>();
const frames = new WeakMap<
  AcpRestartFrame,
  { target: Target; step: AcpRestartStep; encoded: Buffer }
>();
const issued = new WeakSet<object>();
const refuse = () => new Error("not-dispatched");

export function delegatedAcpRestartHost(agent: unknown): RestartHost | undefined {
  return typeof agent === "string" && Object.hasOwn(steps, agent)
    ? (agent as RestartHost)
    : undefined;
}

/** The only issuer is the trusted delegated restart entry. The request is unique within its host. */
export function issueDelegatedAcpRestart(
  request: object,
  host: RestartHost,
  source: EffectSourceCheck,
): DelegatedAcpRestart {
  if (!source || issued.has(request)) throw refuse();
  const grant = Object.freeze({}) as DelegatedAcpRestart;
  issued.add(request);
  grants.set(grant, { host, request, source, entered: 0, closeAcknowledged: false, closed: false });
  return grant;
}

export function matchesDelegatedAcpRestart(
  grant: DelegatedAcpRestart | undefined,
  request: object,
  host: RestartHost,
): grant is DelegatedAcpRestart {
  const action = grant && grants.get(grant);
  return !!action && !action.closed && action.request === request && action.host === host;
}

export function bindAcpRestart(
  grant: DelegatedAcpRestart,
  transport: object,
  host: RestartHost,
  sessionId: string,
  originalTarget: EffectSourceCheck,
): BoundAcpRestart {
  const action = grants.get(grant);
  if (!action || action.closed || action.target || action.host !== host || !sessionId)
    throw refuse();
  const binding = Object.freeze({}) as BoundAcpRestart;
  const target = { action, transport, sessionId, originalTarget };
  action.target = target;
  targets.set(binding, target);
  return binding;
}

function checkStep(target: Target, step: AcpRestartStep) {
  const { action } = target;
  if (
    action.closed ||
    steps[action.host][action.entered] !== step ||
    (step === "agy-resume" && !action.closeAcknowledged)
  )
    throw refuse();
}

/** Only the native adapter sees the immutable encoded payload and issues its single step. */
export function sealAcpRestartFrame(
  binding: BoundAcpRestart,
  transport: object,
  step: AcpRestartStep,
  sessionId: string,
  method: string,
  encoded: string,
): AcpRestartFrame {
  const target = targets.get(binding);
  if (
    !target ||
    target.transport !== transport ||
    target.sessionId !== sessionId ||
    methods[step] !== method ||
    target.frame
  )
    throw refuse();
  checkStep(target, step);
  const frame = Object.freeze({}) as AcpRestartFrame;
  target.frame = frame;
  frames.set(frame, { target, step, encoded: Buffer.from(encoded) });
  return frame;
}

/** Called immediately before the fixed native write. Only the same transport can consume the step. */
export function consumeAcpRestartFrame(
  transport: object,
  frame: AcpRestartFrame,
  authorize: EffectSourceCheck,
): Buffer {
  const sealed = frames.get(frame);
  if (!sealed || sealed.target.transport !== transport || sealed.target.frame !== frame)
    throw refuse();
  const { target, step, encoded } = sealed;
  checkStep(target, step);
  assertEffectSources([target.action.source, target.originalTarget, authorize]);
  checkStep(target, step);
  target.frame = undefined;
  frames.delete(frame);
  target.action.entered++;
  return encoded;
}

export function acknowledgeAcpRestartClose(binding: BoundAcpRestart, transport: object): void {
  const target = targets.get(binding);
  if (
    !target ||
    target.transport !== transport ||
    steps[target.action.host][0] !== "agy-close" ||
    target.action.entered !== 1 ||
    target.action.closeAcknowledged
  )
    throw refuse();
  target.action.closeAcknowledged = true;
}

export function delegatedAcpRestartEntered(grant: DelegatedAcpRestart): boolean {
  return (grants.get(grant)?.entered ?? 0) > 0;
}

/** Close the remaining steps and report whether an external write has already been entered. */
export function finishDelegatedAcpRestart(grant: DelegatedAcpRestart): boolean {
  const action = grants.get(grant);
  if (!action) return false;
  action.closed = true;
  return delegatedAcpRestartEntered(grant);
}
