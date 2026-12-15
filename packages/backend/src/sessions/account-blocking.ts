import type { LocalAgentAccountBlockingReason } from "../local-runtime-ipc";

/** Only typed local refusals may cross the desktop transport. */
export class AccountLoginBlocked extends Error {
  constructor(readonly reason: LocalAgentAccountBlockingReason) {
    super(reason);
  }
}
