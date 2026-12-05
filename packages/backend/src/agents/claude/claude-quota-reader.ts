import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { resolveCommand } from "../../command-resolution";
import type { CommandOutput, Commands } from "../../commands";
import type {
  NativeQuotaIdentity,
  NativeQuotaReader,
  NativeQuotaReadResult,
  NativeQuotaSample,
  NativeQuotaWindow,
} from "../../native-quota";
import { timestamp } from "../../timestamps";
import { CLAUDE_CONFIG_DIR_VARIABLE, resolveClaudeConfig } from "./claude-config";

const READ_TIMEOUT_MS = 15_000;
const accountKeySecret = randomBytes(32);
const CLI_ARGS = [
  "-p",
  "--no-session-persistence",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--strict-mcp-config",
  "--setting-sources",
  "",
  "--tools",
  "",
  "--settings",
  '{"disableAllHooks":true,"autoMemoryEnabled":false}',
];

// Use the CLI's own signed-in profile. Inherited API credentials, runner settings and
// endpoint overrides can select a different billing source or reactivate user tools.
const nativeEnvironmentKeys = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USER",
  "LOGNAME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "SHELL",
  "TMP",
  "TEMP",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  CLAUDE_CONFIG_DIR_VARIABLE,
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
]);

type JsonRecord = Record<string, unknown>;
type Unavailable = Extract<NativeQuotaReadResult, { state: "unavailable" }>;

function unavailable(reason: Unavailable["reason"]): Unavailable {
  return { state: "unavailable", reason };
}

function record(value: unknown): JsonRecord | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as JsonRecord;
}

function jsonRecord(text: string): JsonRecord | undefined {
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function nonnegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function quotaWindow(value: unknown): NativeQuotaWindow | undefined {
  const row = record(value);
  if (!row) return;
  const kind = row.kind === "weekly_all" ? "weekly" : row.kind;
  if (kind !== "session" && kind !== "weekly" && kind !== "weekly_scoped") return;
  const scopeData = record(row.scope);
  const scope =
    text(record(scopeData?.model)?.display_name) ?? text(record(scopeData?.surface)?.display_name);
  const percent = nonnegative(row.percent);
  const reset =
    typeof row.resets_at === "string" && /^\d{4}-\d{2}-\d{2}T/i.test(row.resets_at)
      ? timestamp(row.resets_at, true)
      : null;
  const resetAtMs = Date.parse(reset ?? "");
  return {
    kind,
    ...(scope && { scope }),
    usedPercent: percent !== null && percent <= 100 ? percent : null,
    resetAtMs: Number.isFinite(resetAtMs) ? resetAtMs : null,
  };
}

function projectQuota(
  report: JsonRecord,
): Pick<NativeQuotaSample, "windows" | "extraUsage"> | undefined {
  const limits = record(report.rate_limits);
  const rows = limits?.limits;
  // The CLI can retain the last extra usage when it fails to fetch limits.
  if (!Array.isArray(rows)) return;
  const windows = rows.map(quotaWindow).filter((row) => row !== undefined);
  if (rows.length > 0 && windows.length === 0) return;
  const extra = record(limits?.extra_usage);
  const extraUsage =
    typeof extra?.is_enabled === "boolean"
      ? {
          spent: nonnegative(extra.used_credits),
          limit: nonnegative(extra.monthly_limit),
          currency: text(extra.currency) ?? null,
        }
      : undefined;
  return { windows, ...(extraUsage && { extraUsage }) };
}

type Account = NativeQuotaIdentity & { organizationId?: string };

function readAccount(output: CommandOutput): Account | Unavailable {
  const auth = jsonRecord(output.bytes.toString("utf8"));
  // An unconfigured CLI returns exit code 1 with this structured response.
  if (auth?.loggedIn === false && (output.success || output.exitCode === 1))
    return unavailable("not-signed-in");
  if (!output.success || auth?.loggedIn !== true) return unavailable("read-failed");
  if (auth.authMethod !== "claude.ai" || auth.apiProvider !== "firstParty")
    return unavailable("unsupported");
  const accountEmail = text(auth.email);
  const organizationId = text(auth.orgId);
  const plan = text(auth.subscriptionType);
  return {
    ...(accountEmail && { accountEmail }),
    ...(organizationId && { organizationId }),
    ...(plan && { plan }),
  };
}

function sameEmail(left: string | undefined, right: string | undefined): boolean {
  return left?.toLowerCase() === right?.toLowerCase();
}

async function readUsage(
  commands: Commands,
  executable: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal },
  account: Account,
) {
  let refused: Unavailable | undefined;
  let sent = false;
  let report: JsonRecord | undefined;
  let result: JsonRecord | undefined;
  const requestId = randomUUID();
  const output = await commands.run(executable, CLI_ARGS, {
    ...options,
    limit: 256 * 1024,
    strictOutput: true,
    allowFailure: true,
    terminateDescendantsOnExit: true,
    input(stdin, stdout) {
      createInterface({ input: stdout, crlfDelay: Infinity }).on("line", (line) => {
        if (refused) return;
        const frame = jsonRecord(line);
        if (sent) {
          if (frame?.type === "assistant" && !result && !report)
            report = record(frame.usage_report);
          if (frame?.type === "result") result = frame;
          return;
        }
        if (frame?.type !== "control_response") return;
        const response = record(frame.response);
        if (response?.request_id !== requestId) return;
        const initialized = record(response.response);
        if (response.subtype !== "success" || !initialized) {
          refused = unavailable("read-failed");
        } else if (
          !Array.isArray(initialized.commands) ||
          !initialized.commands.some((entry) => record(entry)?.name === "usage")
        ) {
          refused = unavailable("unsupported");
        } else {
          const email = text(record(initialized.account)?.email);
          if (email && account.accountEmail && !sameEmail(email, account.accountEmail))
            refused = unavailable("read-failed");
        }
        if (refused || options.signal.aborted) {
          stdin.end();
          return;
        }
        sent = true;
        // Keep the literal slash command eligible for CLI dispatch. A client_composed input is a model prompt.
        stdin.end(
          JSON.stringify({
            type: "user",
            session_id: "",
            uuid: randomUUID(),
            parent_tool_use_id: null,
            message: { role: "user", content: [{ type: "text", text: "/usage" }] },
          }) + "\n",
        );
      });
      stdin.write(
        JSON.stringify({
          type: "control_request",
          request_id: requestId,
          request: { subtype: "initialize", hooks: null },
        }) + "\n",
      );
    },
  });
  if (refused) return refused;
  if (
    !output.success ||
    result?.subtype !== "success" ||
    result.is_error !== false ||
    result.num_turns !== 0 ||
    result.duration_api_ms !== 0 ||
    result.total_cost_usd !== 0
  )
    return unavailable("read-failed");
  if (!report) return unavailable("unsupported");
  const quota = projectQuota(report);
  return quota ? { quota, sampledAtMs: Date.now() } : unavailable("read-failed");
}

/** Read a verified subscription quota via the official Claude CLI. The owner handles coalescing and publication. */
export function createClaudeQuotaReader(
  commands: Commands,
  environment: NodeJS.ProcessEnv,
): NativeQuotaReader {
  return async (cancel) => {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(READ_TIMEOUT_MS)]);
    let cwd: string | undefined;
    try {
      signal.throwIfAborted();
      const home = environment.HOME || environment.USERPROFILE || homedir();
      if (resolveClaudeConfig(environment, home).invalid) return unavailable("unsupported");
      const executable = resolveCommand("claude", environment);
      if (!executable) return unavailable("not-installed");
      const env = Object.fromEntries(
        Object.entries(environment).filter(([key]) => nativeEnvironmentKeys.has(key.toUpperCase())),
      );
      env.DISABLE_AUTOUPDATER = "1";
      cwd = await mkdtemp(path.join(tmpdir(), "agentkib-claude-quota-"));
      const options = { cwd, env, signal };
      const accountStatus = () =>
        commands
          .run(executable, ["auth", "status", "--json"], {
            ...options,
            limit: 16 * 1024,
            strictOutput: true,
            allowFailure: true,
            terminateDescendantsOnExit: true,
          })
          .then(readAccount);
      const before = await accountStatus();
      if ("state" in before) return before;
      const usage = await readUsage(commands, executable, options, before);
      if ("state" in usage) return usage;
      const after = await accountStatus();
      if ("state" in after) return after;
      if (
        !sameEmail(before.accountEmail, after.accountEmail) ||
        before.organizationId !== after.organizationId
      )
        return unavailable("read-failed");
      signal.throwIfAborted();
      const { organizationId, ...identity } = after;
      const accountKey =
        identity.accountEmail && organizationId
          ? createHmac("sha256", accountKeySecret)
              .update(
                JSON.stringify(["claude", identity.accountEmail.toLowerCase(), organizationId]),
              )
              .digest("hex")
          : null;
      return {
        state: "ready",
        sample: {
          ...usage.quota,
          sampledAtMs: usage.sampledAtMs,
          accountKey,
          ...(Object.keys(identity).length > 0 && { identity }),
        },
      };
    } catch {
      return unavailable("read-failed");
    } finally {
      if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  };
}
