import { execFile, spawn, type ChildProcess } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { antigravityLoginGate } from "../../sessions/native-login-handoff";
import {
  ANTIGRAVITY_ACP_DISABLED,
  antigravityWriteEvidenceReady,
} from "../antigravity/acp-enabled";

import {
  traceAntigravityAdmission,
  traceAntigravityListCheck,
} from "../antigravity/admission-trace";

const ticketBrand = Symbol("ACP launch ticket");
export type AcpLaunchTicket = { readonly [ticketBrand]: true };
type FileIdentity = { path: string; version: string };
type ReadPermit = () => number | undefined;
type NativeLaunchClaim = {
  executable: FileIdentity;
  permit: ReadPermit;
  revision: number;
  traceList?: boolean;
  antigravity?: true;
};
const claims = new WeakMap<AcpLaunchTicket, NativeLaunchClaim>();
const googleRequirement =
  'anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';

function executableIdentity(candidate: string): FileIdentity {
  if (!path.isAbsolute(candidate)) throw new Error("ACP executable must be absolute");
  try {
    const file = realpathSync(candidate);
    const stat = statSync(file, { bigint: true });
    if (!stat.isFile() || (process.platform !== "win32" && !(stat.mode & 0o111n)))
      throw new Error("invalid file");
    return {
      path: file,
      version: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
    };
  } catch {
    throw new Error("session-unavailable");
  }
}

function identify(candidate: string, permit: ReadPermit, traceList = false): NativeLaunchClaim {
  const revision = traceAntigravityListCheck(
    "list-ticket-permit",
    () => {
      const revision = permit();
      if (revision === undefined) throw new Error("session-unavailable");
      return revision;
    },
    traceList,
  );
  const executable = traceAntigravityListCheck(
    "list-ticket-identity",
    () => executableIdentity(candidate),
    traceList,
  );
  return { executable, permit, revision, traceList };
}

function issue(claim: NativeLaunchClaim): AcpLaunchTicket {
  const ticket: AcpLaunchTicket = { [ticketBrand]: true };
  claims.set(ticket, claim);
  return ticket;
}

function assertClaim(claim: NativeLaunchClaim): string {
  traceAntigravityListCheck(
    "list-spawn-permit",
    () => {
      if (claim.permit() !== claim.revision) throw new Error("session-unavailable");
    },
    !!claim.traceList,
  );
  return traceAntigravityListCheck(
    "list-spawn-identity",
    () => {
      const actual = executableIdentity(claim.executable.path);
      if (actual.path !== claim.executable.path || actual.version !== claim.executable.version)
        throw new Error("session-unavailable");
      return actual.path;
    },
    !!claim.traceList,
  );
}

function antigravitySignatureCheck(file: string) {
  return {
    executable: "/usr/bin/codesign",
    arguments: [
      "--verify",
      "--strict",
      `--arch=${process.arch === "arm64" ? "arm64" : "x86_64"}`,
      `-R=${googleRequirement}`,
      file,
    ],
  };
}

type SignatureObservation = (result: "ready" | "failed" | "timeout", started: number) => void;

function verifyAntigravitySignature(
  file: string,
  traceList: boolean,
  observeSignature?: SignatureObservation,
): Promise<void> {
  const check = antigravitySignatureCheck(file);
  const started = performance.now();
  return new Promise((resolve, reject) => {
    execFile(
      check.executable,
      check.arguments,
      { timeout: 2_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 },
      (error) => {
        const timedOut =
          error?.killed &&
          error.signal === "SIGKILL" &&
          error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        const result = timedOut ? "timeout" : error ? "failed" : "ready";
        if (traceList) traceAntigravityAdmission({ stage: "codesign", result }, started);
        observeSignature?.(result, started);
        if (error) reject(new Error("antigravity-cli-unavailable"));
        else resolve();
      },
    );
  });
}

function consumeClaim(ticket: AcpLaunchTicket): NativeLaunchClaim {
  const claim = claims.get(ticket);
  claims.delete(ticket);
  if (!claim) throw new Error("session-unavailable");
  return claim;
}

function consume(ticket: AcpLaunchTicket): string {
  return assertClaim(consumeClaim(ticket));
}

const initialPermit = () => 0;

async function verifyAntigravityClaim(
  candidate: string,
  permit: ReadPermit,
  traceList: boolean,
  observeSignature?: SignatureObservation,
): Promise<NativeLaunchClaim> {
  const claim = identify(candidate, permit, traceList);
  await verifyAntigravitySignature(claim.executable.path, traceList, observeSignature);
  return { ...claim, antigravity: true };
}

export async function prepareAntigravityLaunch(
  candidate: string,
  permit: ReadPermit = initialPermit,
  traceList = false,
  environment: NodeJS.ProcessEnv = process.env,
  observeSignature?: SignatureObservation,
): Promise<AcpLaunchTicket> {
  if (process.platform !== "darwin") throw new Error("platform-unsupported");
  const login = antigravityLoginGate(environment);
  login.gate.assertCanStart();
  if (login.busy()) throw new Error("session-managed-by-another-runtime");
  return issue(await verifyAntigravityClaim(candidate, permit, traceList, observeSignature));
}

/** The system terminal must verify the signature again before executing the command. */
export async function prepareAntigravityTerminalLaunch(candidate: string, permit: ReadPermit) {
  if (process.platform !== "darwin") throw new Error("platform-unsupported");
  const executable = assertClaim(await verifyAntigravityClaim(candidate, permit, false));
  return { executable, check: antigravitySignatureCheck(executable) };
}

export async function prepareAntigravityControlLaunch(
  candidate: string,
  permit?: ReadPermit,
  environment?: NodeJS.ProcessEnv,
  observeSignature?: SignatureObservation,
): Promise<AcpLaunchTicket> {
  if (!antigravityWriteEvidenceReady) throw new Error(ANTIGRAVITY_ACP_DISABLED);
  return prepareAntigravityLaunch(candidate, permit, false, environment, observeSignature);
}

/** Devin retains its existing executable-selection, authentication and session ownership checks. */
export function prepareDevinLaunch(
  candidate: string,
  permit: ReadPermit = initialPermit,
): AcpLaunchTicket {
  return issue(identify(candidate, permit));
}

/** Bind probes and the final ACP spawn to the same selected executable and policy revision. */
export function bindDevinLaunch(candidate: string, permit: ReadPermit = initialPermit) {
  const claim = identify(candidate, permit);
  return {
    identity: JSON.stringify([claim.executable.path, claim.executable.version]),
    assertCurrent: () => assertClaim(claim),
    ticket: () => issue(claim),
  };
}

export function probeDevinLaunch(
  ticket: AcpLaunchTicket,
  args: ["--version"] | ["auth", "status"] | ["acp", "--help"],
  environment: NodeJS.ProcessEnv,
) {
  const executable = consume(ticket);
  return new Promise<{ ok: boolean; stdout: string; output: string }>((resolve) =>
    execFile(
      executable,
      args,
      {
        env: environment,
        timeout: args[0] === "auth" ? 15_000 : 2_000,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => resolve({ ok: !error, stdout, output: `${stdout}\n${stderr}` }),
    ),
  );
}

export function readAcpProcessStart(pid: number): Promise<string | null> {
  return new Promise((resolve) =>
    execFile(
      "/bin/ps",
      ["-p", String(pid), "-o", "lstart=", "-o", "comm="],
      { env: { ...process.env, LC_ALL: "C" }, timeout: 2_000, maxBuffer: 16 * 1024 },
      (error, stdout) => resolve(error ? null : stdout.trim()),
    ),
  );
}

const ownedAcpProcesses = new Map<number, ChildProcess>();

export function isOwnedAcpProcess(pid: number, executable: string): boolean {
  const child = ownedAcpProcesses.get(pid);
  return child?.spawnfile === executable && child.exitCode === null && child.signalCode === null;
}

export function spawnVerifiedAcp(
  ticket: AcpLaunchTicket,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  retire?: () => (() => void) | undefined,
  ownLoginRelease?: (release: () => void) => void,
  loginEnvironment = env,
  beforeProcessStart?: () => void,
) {
  const claim = consumeClaim(ticket);
  const executable = assertClaim(claim);
  const login = claim.antigravity && antigravityLoginGate(loginEnvironment);
  const release = login ? login.acquireClient() : undefined;
  let child: ChildProcess;
  try {
    beforeProcessStart?.();
    child = spawn(executable, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "ignore"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
  } catch (error) {
    release?.();
    throw error;
  }
  if (release && login) trackLoginChild(child, release, login.gate, retire, ownLoginRelease);
  const pid = child.pid;
  if (pid !== undefined) {
    ownedAcpProcesses.set(pid, child);
    child.once("exit", () => {
      if (ownedAcpProcesses.get(pid) === child) ownedAcpProcesses.delete(pid);
    });
  }
  return child;
}

function trackLoginChild(
  child: ChildProcess,
  release: () => void,
  gate: ReturnType<typeof antigravityLoginGate>["gate"],
  retire?: () => (() => void) | undefined,
  ownLoginRelease?: (release: () => void) => void,
) {
  const closed = ownLoginRelease
    ? new Promise<void>((resolve) => {
        ownLoginRelease(() => {
          release();
          resolve();
        });
      })
    : new Promise<void>((resolve) => child.once("close", resolve)).then(release);
  gate.track({ closed, retire });
}

export async function verifiedAntigravityVersion(candidate: string): Promise<string | undefined> {
  const executable = consume(await prepareAntigravityLaunch(candidate));
  const login = antigravityLoginGate(process.env);
  const release = login.acquireClient();
  return new Promise((resolve, reject) => {
    try {
      const child = execFile(
        executable,
        ["--version"],
        { timeout: 2_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 },
        (error, stdout, stderr) =>
          resolve(
            error
              ? undefined
              : `${stdout}${stderr}`.match(/\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/)?.[0],
          ),
      );
      trackLoginChild(child, release, login.gate);
    } catch (error) {
      release();
      reject(error);
    }
  });
}
