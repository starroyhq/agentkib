import { createHash } from "node:crypto";
import { REMOTE_ERROR_CODES as codes, type RemoteErrorCode } from "@agentkib/runtime-protocol";
import { bindDevinLaunch, probeDevinLaunch } from "../acp/native-launch";

type Binding = ReturnType<typeof bindDevinLaunch>;
type Launch = {
  args: string[];
  binding: Binding;
  account?: string;
};
type Readiness = { launch: Launch; reason?: never } | { reason: RemoteErrorCode };

export function devinChildEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // ACP uses the CLI's login. Do not inherit the enclosing ACP host's account.
  const { ACP_BACKEND: _host, ...rest } = environment;
  return rest;
}

async function acpArguments(binding: Binding, environment: NodeJS.ProcessEnv) {
  const version = await probeDevinLaunch(binding.ticket(), ["--version"], environment);
  const firstLine = version.stdout.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const match = version.ok && /^devin\s+v?(\d+)\.(\d+)\.(\d+)(?: \([a-f\d]+\))?$/i.exec(firstLine);
  if (!match) return { reason: codes.devinCliUnavailable } as const;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major < 3000 || (major === 3000 && minor < 14))
    return { reason: codes.devinCliUpdateRequired } as const;
  const cliVersion = match.slice(1).join(".");
  // Legacy builds before the shared ACP daemon accepted plain `devin acp`.
  if (major === 3000 && minor < 16) return { args: ["acp"], cliVersion };
  // Recent builds may attach to a shared daemon by default. Keep each owned runner in its
  // own process so stopping, lock ownership and native write receipts still refer to it.
  const help = await probeDevinLaunch(binding.ticket(), ["acp", "--help"], environment);
  return help.ok && help.output.includes("--process-model") && help.output.includes("in-process")
    ? { args: ["acp", "--process-model", "in-process"], cliVersion }
    : ({ reason: codes.devinCliUnavailable } as const);
}

async function inspectLogin(
  binding: Binding,
  environment: NodeJS.ProcessEnv,
): Promise<{
  reason?: RemoteErrorCode;
  account?: string;
}> {
  const login = await probeDevinLaunch(binding.ticket(), ["auth", "status"], environment);
  if (/not (?:logged in|authenticated)/i.test(login.output))
    return { reason: codes.devinLoginRequired };
  if (!login.ok || !/(?:^|\n)\s*(?:logged in\b|authenticated as\b)/i.test(login.output))
    return { reason: codes.devinAuthProbeFailed };
  const name = /(?:^|\n)\s*(?:logged in as|authenticated as)\s+([^\r\n]+)\s*/i
    .exec(login.output)?.[1]
    ?.trim();
  return name ? { account: createHash("sha256").update(name).digest("hex") } : {};
}

export async function readDevinAccountState(executable: string, environment: NodeJS.ProcessEnv) {
  const binding = bindDevinLaunch(executable);
  const { reason } = await inspectLogin(binding, devinChildEnvironment(environment));
  binding.assertCurrent();
  return reason === codes.devinLoginRequired ? "signed-out" : reason ? "unknown" : "signed-in";
}

export async function readDevinAccountIdentity(executable: string, environment: NodeJS.ProcessEnv) {
  const binding = bindDevinLaunch(executable);
  const { account } = await inspectLogin(binding, devinChildEnvironment(environment));
  binding.assertCurrent();
  return account;
}

/** Coalesce passive role checks. A dispatch still asks the selected CLI for fresh login proof. */
export class DevinRoleLogin {
  #build?: { key: string; answer: ReturnType<typeof acpArguments>; cliVersion?: string };
  #login?: { key: string; expires: number; answer: ReturnType<typeof inspectLogin> };

  /** Only reuse a version read from the executable the probe is about to run. */
  observedCliVersion(executable: string): string | undefined {
    const build = this.#build;
    if (!build?.cliVersion) return;
    try {
      if (bindDevinLaunch(executable).identity === build.key) return build.cliVersion;
    } catch {
      // The executable may have been replaced since the last readiness check.
    }
  }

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
      const version = await build.answer.catch((error: unknown) => {
        if (this.#build === build) this.#build = undefined;
        throw error;
      });
      if (!version.args) {
        if (version.reason === codes.devinCliUnavailable && this.#build === build)
          this.#build = undefined;
        return { reason: version.reason };
      }
      build.cliVersion = version.cliVersion;
      if (fresh || this.#login?.key !== key || this.#login.expires <= Date.now()) {
        const probe = { key, expires: Infinity, answer: inspectLogin(binding, environment) };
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
      const { reason, account } = await this.#login.answer;
      binding.assertCurrent();
      return reason ? { reason } : { launch: { args: version.args, binding, account } };
    } catch {
      return { reason: codes.sessionUnavailable };
    }
  }
}
