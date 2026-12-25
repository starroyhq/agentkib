import { createHash } from "node:crypto";
import { readSync } from "node:fs";
import { OpenCodeBindingError } from "./binding-errors";
import { inspectOpenCodePath, type OpenCodePathIdentity } from "./physical";

export const OPEN_CODE_BINDING_RULES = "opencode-1x-binding/v1";

type ArtifactRecord = Readonly<{
  source: string;
  distribution: string;
  releaseDigest: string;
  executableDigest: string;
  platform: NodeJS.Platform;
  arch: string;
  version: string;
  supported: boolean;
}>;

export type OpenCodeArtifact = Readonly<{
  path: string;
  source: string;
  distribution: string;
  releaseDigest: string;
}>;

export type OpenCodeArtifactFact = Readonly<{
  identity: OpenCodePathIdentity;
  record: ArtifactRecord;
}>;

const VERIFIED_ARTIFACTS: readonly ArtifactRecord[] = [
  {
    source: "anomalyco/opencode",
    distribution: "github-release:579999982:opencode-darwin-arm64.zip",
    releaseDigest: "fa643f93401c13508d8d513780e54ce9cc01203d501114be9b88d62408b8101f",
    executableDigest: "a3c45d4e1d6620b436851f1ef6b25c71befcf06a382e279a1eb1c2196424395e",
    platform: "darwin",
    arch: "arm64",
    version: "1.18.32",
    supported: true,
  },
  {
    source: "anomalyco/opencode",
    distribution: "ai.opencode.desktop:Contents/Resources/opencode-cli",
    releaseDigest: "65bab7bbb8d6712c02c40477f5ef49af002038a57dd4cd481761aa9aad4bcb50",
    executableDigest: "65bab7bbb8d6712c02c40477f5ef49af002038a57dd4cd481761aa9aad4bcb50",
    platform: "darwin",
    arch: "arm64",
    version: "2.5.1",
    supported: false,
  },
];

const MAX_EXECUTABLE_SIZE = 256n * 1024n * 1024n;

function executableDigest(fd: number, size: bigint): string {
  if (size < 32n || size > MAX_EXECUTABLE_SIZE) {
    throw new OpenCodeBindingError("unverified-artifact");
  }
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const hash = createHash("sha256");
  let offset = 0;
  while (offset < Number(size)) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, Number(size) - offset), offset);
    if (
      !count ||
      (offset === 0 &&
        (count < 32 ||
          buffer.readUInt32LE(0) !== 0xfeedfacf ||
          buffer.readUInt32LE(4) !== 0x0100000c))
    ) {
      throw new OpenCodeBindingError("unverified-artifact");
    }
    hash.update(buffer.subarray(0, count));
    offset += count;
  }
  return hash.digest("hex");
}

export function createOpenCodeArtifactObserver(
  records: readonly ArtifactRecord[],
  runtime: Readonly<{ platform: NodeJS.Platform; arch: string }>,
): (artifact: OpenCodeArtifact) => OpenCodeArtifactFact {
  const registry = records.map((record) => Object.freeze({ ...record }));
  const { platform, arch } = runtime;
  return (artifact) => {
    const matches = registry.filter(
      (record) =>
        platform === "darwin" &&
        arch === "arm64" &&
        record.platform === platform &&
        record.arch === arch &&
        record.source === artifact.source &&
        record.distribution === artifact.distribution &&
        record.releaseDigest === artifact.releaseDigest,
    );
    if (!matches.length) throw new OpenCodeBindingError("unverified-artifact");
    const observed = inspectOpenCodePath(artifact.path, "unverified-artifact", (fd, stat) => {
      if (!(stat.mode & 0o111n)) throw new OpenCodeBindingError("unverified-artifact");
      return executableDigest(fd, stat.size);
    });
    const record = matches.find((match) => match.executableDigest === observed?.value);
    if (!observed || !record) throw new OpenCodeBindingError("unverified-artifact");
    if (!record.supported) throw new OpenCodeBindingError("unsupported-service-version");
    if (record.version !== "1.18.32") throw new OpenCodeBindingError("unverified-artifact");
    return Object.freeze({ identity: observed.identity, record });
  };
}

export const observeOpenCodeArtifact = createOpenCodeArtifactObserver(VERIFIED_ARTIFACTS, process);
