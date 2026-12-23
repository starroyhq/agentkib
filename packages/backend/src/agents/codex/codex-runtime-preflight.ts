import { statSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { Commands } from "../../commands";
import { ReadDeliveryError } from "../../sessions/read-delivery-coordination";
import {
  assertReadDeliveryExecutables,
  executableEvidenceUnavailable,
  observeReadDeliveryExecutables,
  type ReadDeliveryExecutables,
} from "../../sessions/read-delivery-executable";
import {
  captureReadDeliveryExecutables,
  readDeliveryObservation,
  type ReadDeliveryObservation,
} from "../../sessions/read-delivery-observation";
import { writeReadDeliveryFacts } from "../../sessions/read-delivery-write";
import {
  codexBundledExecutableEntries,
  codexDynamicLookupRoot,
  codexExecutableLookup,
  codexExecutables,
} from "./codex-executable";

export const MINIMUM_CODEX_WRITER_VERSION = "0.147.0";

const RELEASE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const RELEASE_IN_TEXT =
  /(?:^|[\s/v])((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?:\+[0-9A-Za-z.-]+)?(?=$|[\s,;()])/;

/**
 * The release a `codex --version` line names: "codex-cli 0.167.0", "codex 0.147.0" and later
 * spellings that still name Codex and a release. Null when the first line names neither.
 */
export function codexCliVersion(output: string): string | null {
  const line = output.trim().split(/\r?\n/, 1)[0] ?? "";
  if (!/codex/i.test(line)) return null;
  const release = RELEASE_IN_TEXT.exec(line)?.[1];
  return release && RELEASE.test(release) ? release : null;
}

/**
 * The release an app-server names in its `initialize` reply, whose user agent starts with
 * "<client>/<release>": "agentkib/0.167.0 (Mac OS 27.0.1; arm64) …".
 */
export function codexServerVersion(userAgent: unknown): string | null {
  if (typeof userAgent !== "string") return null;
  const release = /^[^/\s]+\/(\S+)/.exec(userAgent)?.[1];
  return release && RELEASE.test(release) ? release : null;
}

/** Whether a Codex release keeps the thread writer lock AgentKib relies on. */
export function codexReleaseSupportsWriterLock(release: string): boolean {
  const match = RELEASE.exec(release);
  if (!match) return false;
  const parts = match.slice(1, 4).map(Number);
  if (!parts.every((part) => Number.isSafeInteger(part))) return false;
  const minimum = MINIMUM_CODEX_WRITER_VERSION.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    if (parts[index] !== minimum[index]) return parts[index]! > minimum[index]!;
  }
  // A prerelease of the first supported release is still older than that release.
  return !match[4];
}

export function codexVersionSupportsWriterLock(output: string): boolean {
  const release = codexCliVersion(output);
  return !!release && codexReleaseSupportsWriterLock(release);
}

export type CodexRuntimeCheck = {
  /** The CLI AgentKib runs; set whenever one was found, also one it cannot write with. */
  executable?: string;
  reason: string | null;
};

type Probe = readonly [result: "supported" | "too-old" | "unknown" | "failed", version?: string];
type ExecutableObservation = NonNullable<ReadDeliveryObservation["executables"]>;
type Lookup = { identity: string; proof: ReadDeliveryExecutables };
type Assessment = { check: CodexRuntimeCheck; versions: readonly Probe[] };

/**
 * Picks the Codex CLI AgentKib writes with from every copy on this computer (see
 * `codexExecutables`): the first whose version keeps the writer lock. One that names no
 * release AgentKib can read is still tried when nothing else qualifies, since every release
 * without the lock printed "codex-cli X.Y.Z"; the runner then checks the release the
 * app-server reports. Only when no copy can be used does Codex stay read-only, with the
 * first copy's reason.
 */
export class CodexRuntimePreflight {
  #commands = new Commands();
  #cached?: {
    checkedAt: number;
    request: symbol;
    result: Promise<{ check: CodexRuntimeCheck; evidence?: ExecutableObservation }>;
  };
  #closed = false;
  #lookup?: Lookup;
  #settled?: { fingerprint: string; check: CodexRuntimeCheck; evidence: ExecutableObservation };

  constructor(
    readonly environment: NodeJS.ProcessEnv,
    readonly candidates: (environment: NodeJS.ProcessEnv) => string[] = codexExecutables,
    readonly dataDir?: string,
  ) {}

  close(): void {
    this.#closed = true;
    this.#commands.close();
    this.#lookup = undefined;
    this.#cached = undefined;
    this.#settled = undefined;
  }

  /** The CLI the last finished check chose to write with, while it is still there. */
  preferred(): string | null {
    const check = this.#settled?.check;
    const executable = check?.reason === null ? check.executable : undefined;
    if (!executable) return null;
    try {
      return statSync(executable).isFile() ? executable : null;
    } catch {
      return null;
    }
  }

  async check(): Promise<CodexRuntimeCheck> {
    const protectedRead = readDeliveryObservation.getStore() !== undefined;
    try {
      if (this.#closed) throw executableEvidenceUnavailable();
      const { proof, found, identity } = this.#sampleLookup();
      if (this.#lookup?.identity !== identity)
        this.#publish(() => {
          this.#lookup = { identity, proof };
          this.#cached = undefined;
          this.#settled = undefined;
        });
      const lookup = this.#lookup;
      if (!lookup) throw executableEvidenceUnavailable();
      let cached = this.#cached;
      if (!cached || Date.now() - cached.checkedAt >= 30_000) {
        const request = Symbol();
        cached = { checkedAt: Date.now(), request, result: this.#assess(found, lookup, request) };
        this.#cached = cached;
      }
      const result = await cached.result.catch((error: unknown) => {
        if (this.#cached === cached) this.#cached = undefined;
        throw error;
      });
      if (protectedRead) {
        if (!result.evidence) throw executableEvidenceUnavailable();
        captureReadDeliveryExecutables(result.evidence);
      }
      return result.check;
    } catch {
      if (protectedRead) throw executableEvidenceUnavailable();
      return { reason: "codex-cli-version-unavailable" };
    }
  }

  #sampleLookup() {
    try {
      // Capture dynamic roots first, before discovery can pick up new installation directories.
      const dynamic = observeReadDeliveryExecutables(codexDynamicLookupRoot(this.environment));
      const anticipated = observeReadDeliveryExecutables(codexExecutableLookup(this.environment));
      const candidates = this.candidates(this.environment);
      const anticipatedPaths = new Set(anticipated.map(([entry]) => entry));
      const additional = observeReadDeliveryExecutables(
        [...candidates, ...codexBundledExecutableEntries(candidates)].filter(
          (entry) => !anticipatedPaths.has(entry),
        ),
      );
      const proof = Object.freeze([...dynamic, ...anticipated, ...additional]);
      const found = candidates.filter((executable) => {
        try {
          return statSync(executable).isFile();
        } catch {
          return false;
        }
      });
      assertReadDeliveryExecutables(proof);
      return { proof, found, identity: JSON.stringify([proof, found]) };
    } catch {
      this.#retireLookup();
      throw executableEvidenceUnavailable();
    }
  }

  #retireLookup() {
    if (this.#lookup)
      this.#publish(() => {
        this.#lookup = undefined;
        this.#cached = undefined;
        this.#settled = undefined;
      });
  }

  #publish(update: () => void): void {
    if (this.dataDir) writeReadDeliveryFacts(this.dataDir, update);
    else update();
  }

  async #assess(executables: string[], lookup: Lookup, request: symbol) {
    const { check, versions } = await this.#choose(executables);
    const fingerprint = JSON.stringify([check, versions]);
    const evidence: ExecutableObservation = {
      proof: lookup.proof,
      current: () => this.#lookup === lookup && this.#settled?.evidence === evidence,
    };
    for (let attempt = 0; ; attempt++) {
      if (this.#lookup !== lookup || this.#cached?.request !== request) return { check };
      try {
        assertReadDeliveryExecutables(lookup.proof);
      } catch (error) {
        this.#retireLookup();
        throw error;
      }
      if (this.#settled?.fingerprint === fingerprint)
        return { check, evidence: this.#settled.evidence };
      try {
        // Publishing a different version retires outstanding offers even when the launcher file
        // is unchanged. A busy sender orders its handoff before publication; retry outside its lock.
        this.#publish(() => {
          this.#settled = { fingerprint, check, evidence };
        });
        return { check, evidence };
      } catch (error) {
        if (!(error instanceof ReadDeliveryError) || error.reason !== "busy" || attempt >= 3)
          throw error;
        await setTimeout(10 * (attempt + 1));
      }
    }
  }

  async #choose(executables: string[]): Promise<Assessment> {
    const versions: Probe[] = [];
    let unreadable: string | undefined;
    let first: CodexRuntimeCheck | undefined;
    for (const executable of executables) {
      const probe = await this.#probe(executable);
      versions.push(probe);
      if (probe[0] === "supported") return { check: { executable, reason: null }, versions };
      if (probe[0] === "unknown") unreadable ??= executable;
      else
        first ??= {
          executable,
          reason:
            probe[0] === "too-old" ? "codex-cli-version-too-old" : "codex-cli-version-unavailable",
        };
    }
    return {
      check: unreadable
        ? { executable: unreadable, reason: null }
        : (first ?? { reason: "codex-cli-unavailable" }),
      versions,
    };
  }

  async #probe(executable: string): Promise<Probe> {
    try {
      const output = await this.#commands.run(executable, ["--version"], {
        env: this.environment,
        limit: 512,
        timeout: 5000,
        strictOutput: true,
      });
      const release = codexCliVersion(output.bytes.toString("utf8"));
      if (!release) return ["unknown"];
      return [codexReleaseSupportsWriterLock(release) ? "supported" : "too-old", release];
    } catch {
      return ["failed"];
    }
  }
}
