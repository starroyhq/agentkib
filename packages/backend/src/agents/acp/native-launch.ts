import { execFile, spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { ANTIGRAVITY_ACP_DISABLED } from "../antigravity/acp-enabled";

const ticketBrand = Symbol("ACP launch ticket");
export type AcpLaunchTicket = { readonly [ticketBrand]: true };
type FileIdentity = { path: string; version: string };
type ReadPermit = () => number | undefined;
type NativeLaunchClaim = { executable: FileIdentity; permit: ReadPermit; revision: number };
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

function identify(candidate: string, permit: ReadPermit): NativeLaunchClaim {
  const revision = permit();
  if (revision === undefined) throw new Error("session-unavailable");
  return { executable: executableIdentity(candidate), permit, revision };
}

function issue(claim: NativeLaunchClaim): AcpLaunchTicket {
  const ticket: AcpLaunchTicket = { [ticketBrand]: true };
  claims.set(ticket, claim);
  return ticket;
}

function consume(ticket: AcpLaunchTicket): string {
  const claim = claims.get(ticket);
  claims.delete(ticket);
  if (!claim || claim.permit() !== claim.revision) throw new Error("session-unavailable");
  const actual = executableIdentity(claim.executable.path);
  if (actual.path !== claim.executable.path || actual.version !== claim.executable.version)
    throw new Error("session-unavailable");
  return actual.path;
}

function verifyAntigravitySignature(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/codesign",
      [
        "--verify",
        "--strict",
        `--arch=${process.arch === "arm64" ? "arm64" : "x86_64"}`,
        `-R=${googleRequirement}`,
        file,
      ],
      { timeout: 2_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 },
      (error) => (error ? reject(new Error("antigravity-cli-unavailable")) : resolve()),
    );
  });
}

const initialPermit = () => 0;

export async function prepareAntigravityLaunch(
  candidate: string,
  permit: ReadPermit = initialPermit,
): Promise<AcpLaunchTicket> {
  if (process.platform !== "darwin") throw new Error("platform-unsupported");
  const claim = identify(candidate, permit);
  await verifyAntigravitySignature(claim.executable.path);
  return issue(claim);
}

// The launch proof is ready. Write control also needs evidence about App and IDE ownership.
const antigravityWriteEvidenceReady = false;
export async function prepareAntigravityControlLaunch(
  candidate: string,
  permit?: ReadPermit,
): Promise<AcpLaunchTicket> {
  if (!antigravityWriteEvidenceReady) throw new Error(ANTIGRAVITY_ACP_DISABLED);
  return prepareAntigravityLaunch(candidate, permit);
}

/** Devin retains its existing executable-selection, authentication and session ownership checks. */
export function prepareDevinLaunch(
  candidate: string,
  permit: ReadPermit = initialPermit,
): AcpLaunchTicket {
  return issue(identify(candidate, permit));
}

export function spawnVerifiedAcp(
  ticket: AcpLaunchTicket,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  return spawn(consume(ticket), args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "ignore"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
}

export async function verifiedAntigravityVersion(candidate: string): Promise<string | undefined> {
  const executable = consume(await prepareAntigravityLaunch(candidate));
  return new Promise((resolve) => {
    execFile(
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
  });
}
