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
