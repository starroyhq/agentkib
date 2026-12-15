import type {
  LocalAgentAccountBlockingReason,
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

// One runtime per provider, shared by every attached desktop window. Release
// when control passes to the terminal. Native login locks keep their own lifetime.
const launching = new WeakSet<AccountRuntime>();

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

export function accountBlocking(runtime: AccountRuntime, ownLaunch = false): Block {
  if (!ownLaunch && launching.has(runtime)) return { reason: "login-in-progress" };
  const active = new Set<string>();
  for (const id of runtime.runningSessionIds?.((sessionId) => active.add(sessionId)) ?? [])
    active.add(id);
  if (active.size) return { reason: "running-turn", count: active.size };
}

export async function withAccountLaunch<T>(
  runtime: AccountRuntime,
  enabled: () => boolean,
  launch: (check: () => void) => Promise<T>,
) {
  if (launching.has(runtime)) throw new AccountLoginBlocked("login-in-progress");
  const check = () => {
    if (!enabled()) throw new Error("account_unavailable");
    const blocked = accountBlocking(runtime, true);
    if (blocked) throw new AccountLoginBlocked(blocked.reason);
  };
  check();
  launching.add(runtime);
  try {
    return await launch(check);
  } finally {
    launching.delete(runtime);
  }
}
