import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  LocalAgentAccountBlockingReason,
  LocalAgentAccountProvider,
  LocalAgentAccountStatus,
} from "../local-runtime-ipc";
import type { SessionProvider } from "../session-provider";

/** Only typed local refusals may cross the desktop transport. */
export class AccountLoginBlocked extends Error {
  constructor(readonly reason: LocalAgentAccountBlockingReason) {
    super(reason);
  }
}

export type AccountRuntime = Pick<SessionProvider, "runningSessionIds" | "accountBlock">;
type Block = LocalAgentAccountStatus["blocking"];

export type AccountLoginIntentLease = {
  file: string;
  pending: string;
  completion: string;
  lock: false;
};

export type AccountLoginIntent = {
  lease(): AccountLoginIntentLease;
  adopt(): void;
};

// One runtime per provider, shared by every attached desktop window. The short
// launch guard only covers preparation. An adopted intent remains until the
// terminal script removes its completion marker or the bounded timeout fires.
const launching = new WeakSet<AccountRuntime>();
const intents = new WeakMap<AccountRuntime, Map<string, AccountLoginIntentState>>();
const LOGIN_INTENT_TIMEOUT_MS = 5 * 60_000;

type AccountLoginIntentState = AccountLoginIntent & {
  active(): boolean;
  finish(): void;
  adopted: boolean;
};

function intentMap(runtime: AccountRuntime) {
  let map = intents.get(runtime);
  if (!map) {
    map = new Map();
    intents.set(runtime, map);
  }
  return map;
}

function createLoginIntent(runtime: AccountRuntime, agent: string): AccountLoginIntentState {
  const root = mkdtempSync(path.join(os.tmpdir(), "agentkib-account-login-"));
  const lease = {
    file: path.join(root, "account.lock"),
    pending: path.join(root, "pending"),
    completion: path.join(root, "active"),
    lock: false as const,
  };
  mkdirSync(lease.pending, { mode: 0o700 });
  writeFileSync(lease.completion, "", { flag: "wx", mode: 0o600 });
  let timer: ReturnType<typeof setInterval> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  const state: AccountLoginIntentState = {
    adopted: false,
    lease: () => lease,
    active: () => !finished && existsSync(lease.completion),
    adopt: () => {
      if (finished || state.adopted) return;
      state.adopted = true;
      const finishIfGone = () => {
        if (!existsSync(lease.completion)) state.finish();
      };
      timer = setInterval(finishIfGone, 250);
      timer.unref();
      timeout = setTimeout(state.finish, LOGIN_INTENT_TIMEOUT_MS);
      timeout.unref();
    },
    finish: () => {
      if (finished) return;
      finished = true;
      if (timer) clearInterval(timer);
      if (timeout) clearTimeout(timeout);
      if (intentMap(runtime).get(agent) === state) intentMap(runtime).delete(agent);
      rmSync(root, { recursive: true, force: true });
    },
  };
  return state;
}

function activeIntent(runtime: AccountRuntime, agent?: string) {
  const map = intents.get(runtime);
  if (!map) return false;
  const entries = agent ? [[agent, map.get(agent)] as const] : map.entries();
  for (const [, intent] of entries) {
    if (!intent) continue;
    if (intent.active()) return true;
    intent.finish();
  }
  return false;
}

// This fence is used only for providers with a host-side handoff guard.
const handingOff = new WeakSet<AccountRuntime>();
const mutations = new WeakMap<AccountRuntime, number>();

export async function trackAccountMutation<T>(
  runtime: AccountRuntime,
  run: () => Promise<T>,
): Promise<T> {
  if (handingOff.has(runtime)) throw new Error("operation_busy");
  mutations.set(runtime, (mutations.get(runtime) ?? 0) + 1);
  try {
    return await run();
  } finally {
    const outstanding = mutations.get(runtime)! - 1;
    if (outstanding) mutations.set(runtime, outstanding);
    else mutations.delete(runtime);
  }
}

export async function withAccountHandoff<T>(
  runtime: AccountRuntime,
  handoff: () => Promise<T>,
): Promise<T> {
  if (mutations.has(runtime) || handingOff.has(runtime)) throw new Error("account_unavailable");
  handingOff.add(runtime);
  try {
    return await handoff();
  } finally {
    handingOff.delete(runtime);
  }
}

export function accountBlocking(
  runtime: AccountRuntime,
  ownLaunch = false,
  agent?: LocalAgentAccountProvider,
): Block {
  if (!ownLaunch && (launching.has(runtime) || activeIntent(runtime, agent)))
    return { reason: "login-in-progress" };
  const active = new Set<string>();
  for (const id of runtime.runningSessionIds?.((sessionId) => active.add(sessionId)) ?? [])
    active.add(id);
  if (active.size) return { reason: "running-turn", count: active.size };
}

export async function withAccountLaunch<T>(
  runtime: AccountRuntime,
  enabled: () => boolean,
  launch: (check: () => void, intent: AccountLoginIntent) => Promise<T>,
  agent = "*",
) {
  if (launching.has(runtime) || activeIntent(runtime, agent))
    throw new AccountLoginBlocked("login-in-progress");
  const check = () => {
    if (!enabled()) throw new Error("account_unavailable");
    const blocked = accountBlocking(runtime, true);
    if (blocked) throw new AccountLoginBlocked(blocked.reason);
  };
  check();
  launching.add(runtime);
  const intent = createLoginIntent(runtime, agent);
  intentMap(runtime).set(agent, intent);
  try {
    const result = await launch(check, intent);
    if (!intent.adopted) intent.finish();
    return result;
  } catch (error) {
    intent.finish();
    throw error;
  } finally {
    launching.delete(runtime);
  }
}
