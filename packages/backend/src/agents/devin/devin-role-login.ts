import { REMOTE_ERROR_CODES as codes, type RemoteErrorCode } from "@agentkib/runtime-protocol";
import { bindDevinLaunch, probeDevinLaunch } from "../acp/native-launch";

type Binding = ReturnType<typeof bindDevinLaunch>;
type Launch = {
  args: string[];
  binding: Binding;
};
type Readiness = { launch: Launch; reason?: never } | { reason: RemoteErrorCode };

export function devinChildEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // ACP uses the CLI's login. Do not inherit the enclosing ACP host's account.
  const { ACP_BACKEND: _host, ...rest } = environment;
  return rest;
}

async function acpArguments(binding: Binding, environment: NodeJS.ProcessEnv) {
  const version = await probeDevinLaunch(binding.ticket(), ["--version"], environment);
  const match =
    version.ok && /^devin\s+(3000)\.(\d+)\.\d+(?: \([a-f\d]+\))?\s*$/i.exec(version.output.trim());
  if (!match) return { reason: codes.devinAuthProbeFailed } as const;
  const minor = Number(match[2]);
  if (minor < 14) return { reason: codes.devinCliUpdateRequired } as const;
  // Legacy builds before the shared ACP daemon accepted plain `devin acp`.
  if (minor < 16) return { args: ["acp"] };
  // Recent builds may attach to a shared daemon by default. Keep each owned runner in its
  // own process so stopping, lock ownership and native write receipts still refer to it.
  const help = await probeDevinLaunch(binding.ticket(), ["acp", "--help"], environment);
  return help.ok && help.output.includes("--process-model") && help.output.includes("in-process")
    ? { args: ["acp", "--process-model", "in-process"] }
    : ({ reason: codes.devinAuthProbeFailed } as const);
}

async function loginRefusal(binding: Binding, environment: NodeJS.ProcessEnv) {
  const login = await probeDevinLaunch(binding.ticket(), ["auth", "status"], environment);
  if (/not (?:logged in|authenticated)/i.test(login.output)) return codes.devinLoginRequired;
  if (!login.ok || !/(?:^|\n)\s*(?:logged in\b|authenticated as\b)/i.test(login.output))
    return codes.devinAuthProbeFailed;
}

/** Coalesce passive role checks. A dispatch still asks the selected CLI for fresh login proof. */
export class DevinRoleLogin {
  #build?: { key: string; answer: ReturnType<typeof acpArguments> };
  #login?: { key: string; expires: number; answer: ReturnType<typeof loginRefusal> };

  async readiness(
    executable: string | null,
    environment: NodeJS.ProcessEnv,
    permit?: () => number | undefined,
    fresh = false,
  ): Promise<Readiness> {
    if (permit && permit() === undefined) return { reason: codes.sessionUnavailable };
    if (!executable) return { reason: codes.devinCliUnavailable };
    let binding: Binding;
    try {
      binding = bindDevinLaunch(executable, permit);
      const key = binding.identity;
      if (this.#build?.key !== key)
        this.#build = { key, answer: acpArguments(binding, environment) };
      const build = this.#build;
      const version = await build.answer;
      if (!version.args) {
        if (version.reason === codes.devinAuthProbeFailed && this.#build === build)
          this.#build = undefined;
        return { reason: version.reason };
      }
      if (fresh || this.#login?.key !== key || this.#login.expires <= Date.now()) {
        const probe = { key, expires: Infinity, answer: loginRefusal(binding, environment) };
        this.#login = probe;
        void probe.answer.then(
          () => {
            probe.expires = Date.now() + 5_000;
          },
          () => {
            probe.expires = 0;
          },
        );
      }
      const reason = await this.#login.answer;
      binding.assertCurrent();
      return reason ? { reason } : { launch: { args: version.args, binding } };
    } catch {
      return { reason: codes.sessionUnavailable };
    }
  }
}
