import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import path from "node:path";
import { isReparseOrSymlink } from "../../native-files";
import {
  assertOpenCodeImportReference,
  decodeOpenCodeImportPlan,
  decodeOpenCodeImportCreated,
  decodeOpenCodeImportReceipt,
  hashOpenCodeImportBytes,
  OPEN_CODE_IMPORT_FILES,
  OPEN_CODE_IMPORT_METADATA_MAX_BYTES,
  OPEN_CODE_IMPORT_PLAN_MAX_BYTES,
  OpenCodeImportRecordError,
  type DecodedOpenCodeImportPlan,
  type OpenCodeImportCreatedV2,
  type OpenCodeImportReference,
  type OpenCodeImportReceiptV2,
} from "./import-records-schema";

export * from "./import-records-schema";

const V1_RECORD_NAMES = ["plan.json", "receipt.json"];
const RECORD_NAMES = new Set([
  ...V1_RECORD_NAMES,
  "attempted.json",
  "payload.json",
  ...Object.values(OPEN_CODE_IMPORT_FILES),
]);

type FileKind = keyof typeof OPEN_CODE_IMPORT_FILES;
type FileEvidence<Record> =
  | { kind: "missing" | "invalid" }
  | { kind: "valid"; record: Record; bytes: Buffer };
type FileState = FileEvidence<never>["kind"];

export type OpenCodeImportObservation =
  | { kind: "absent" | "invalid" }
  | { kind: "conflict"; decoded?: DecodedOpenCodeImportPlan }
  | {
      kind: "v2";
      directory: string;
      decoded: DecodedOpenCodeImportPlan;
      planBytes: Buffer;
      attempted: FileState;
      payload: FileState;
      created: FileEvidence<OpenCodeImportCreatedV2>;
      receipt: FileEvidence<OpenCodeImportReceiptV2>;
    };

export interface OpenCodeImportRecordCandidate extends OpenCodeImportReference {
  kind: FileKind;
  bytes: Uint8Array;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function invalidRecord(): never {
  throw new OpenCodeImportRecordError("invalid-record");
}

function conflict(): never {
  throw new OpenCodeImportRecordError("record-conflict");
}

export function openCodeImportDirectory(
  dataDir: string,
  reference: OpenCodeImportReference,
): string {
  assertOpenCodeImportReference(reference);
  if (!path.isAbsolute(dataDir) || path.resolve(dataDir) !== dataDir) {
    throw new OpenCodeImportRecordError("invalid-reference");
  }
  const workspaceHash = hashOpenCodeImportBytes(reference.archiveWorkspaceId).slice(0, 32);
  return path.join(dataDir, "continuations", workspaceHash, reference.operationId, "import");
}

function statIfPresent(file: string): BigIntStats | undefined {
  try {
    return lstatSync(file, { bigint: true });
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.birthtimeNs === right.birthtimeNs
  );
}

function sameRevision(left: BigIntStats, right: BigIntStats): boolean {
  return (
    sameIdentity(left, right) &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function observeDirectories(directory: string): Array<[string, BigIntStats]> {
  const segments = [];
  for (let current = directory; ;) {
    segments.unshift(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const seen: Array<[string, BigIntStats]> = [];
  for (const segment of segments) {
    const stat = statIfPresent(segment);
    if (!stat) break;
    if (!stat.isDirectory() || isReparseOrSymlink(segment, stat)) invalidRecord();
    seen.push([segment, stat]);
  }
  return seen;
}

function confirmDirectories(observed: ReadonlyArray<readonly [string, BigIntStats]>): void {
  for (const [directory, before] of observed) {
    const current = lstatSync(directory, { bigint: true });
    if (!sameIdentity(before, current) || isReparseOrSymlink(directory, current)) invalidRecord();
  }
}

function readRecord(directory: string, name: string, limit: number): Buffer | undefined {
  const ancestors = observeDirectories(directory);
  if (ancestors.at(-1)?.[0] !== directory) return undefined;
  const target = path.join(directory, name);
  const before = statIfPresent(target);
  if (!before) return undefined;
  if (
    !before.isFile() ||
    before.nlink !== 1n ||
    isReparseOrSymlink(target, before) ||
    before.size > BigInt(limit)
  ) {
    invalidRecord();
  }
  const fd = openSync(
    target,
    constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    if (!sameRevision(before, fstatSync(fd, { bigint: true }))) invalidRecord();
    const bytes = Buffer.allocUnsafe(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) invalidRecord();
      offset += count;
    }
    const after = lstatSync(target, { bigint: true });
    if (!sameRevision(before, after) || !sameRevision(before, fstatSync(fd, { bigint: true }))) {
      invalidRecord();
    }
    confirmDirectories(ancestors);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function evidence<Record>(
  read: () => Buffer | undefined,
  decode: (bytes: Buffer) => Record,
): FileEvidence<Record> {
  try {
    const bytes = read();
    return bytes === undefined
      ? { kind: "missing" }
      : { kind: "valid", record: decode(bytes), bytes };
  } catch {
    return { kind: "invalid" };
  }
}

function recordEntries(directory: string): Set<string> {
  const reader = opendirSync(directory);
  try {
    const files = new Set<string>();
    for (let entry = reader.readSync(); entry; entry = reader.readSync()) {
      // Unknown entries may include remnants of interrupted publication.
      if (!RECORD_NAMES.has(entry.name)) invalidRecord();
      files.add(entry.name);
    }
    return files;
  } finally {
    reader.closeSync();
  }
}

function checkPayload(bytes: Buffer, payload: string): void {
  if (!bytes.equals(Buffer.from(payload))) invalidRecord();
}

function observe(directory: string, reference: OpenCodeImportReference): OpenCodeImportObservation {
  const ancestors = observeDirectories(directory);
  const root = ancestors.at(-1);
  if (root?.[0] !== directory) {
    confirmDirectories(ancestors);
    return { kind: "absent" };
  }
  const originalDirectory = root[1];
  const files = recordEntries(directory);
  function complete(observation: OpenCodeImportObservation): OpenCodeImportObservation {
    confirmDirectories(ancestors);
    if (!sameRevision(originalDirectory, lstatSync(directory, { bigint: true }))) invalidRecord();
    return observation;
  }
  if (!Object.values(OPEN_CODE_IMPORT_FILES).some((name) => files.has(name))) {
    return complete({ kind: "absent" });
  }

  const plan = evidence(
    () => readRecord(directory, OPEN_CODE_IMPORT_FILES.plan, OPEN_CODE_IMPORT_PLAN_MAX_BYTES),
    (bytes) => decodeOpenCodeImportPlan(bytes, reference),
  );
  if (V1_RECORD_NAMES.some((name) => files.has(name))) {
    return complete({ kind: "conflict", ...(plan.kind === "valid" && { decoded: plan.record }) });
  }
  if (plan.kind !== "valid") return { kind: "invalid" };

  const decoded = plan.record;
  const attempted = evidence(
    () => readRecord(directory, "attempted.json", 64),
    (bytes) => {
      if (!bytes.equals(Buffer.from(decoded.planHash))) invalidRecord();
    },
  ).kind;
  const payload = evidence(
    () => readRecord(directory, "payload.json", OPEN_CODE_IMPORT_PLAN_MAX_BYTES),
    (bytes) => checkPayload(bytes, decoded.plan.payload),
  ).kind;
  const created = evidence(
    () =>
      readRecord(directory, OPEN_CODE_IMPORT_FILES.created, OPEN_CODE_IMPORT_METADATA_MAX_BYTES),
    (bytes) => {
      if (attempted !== "valid" || payload !== "valid") invalidRecord();
      return decodeOpenCodeImportCreated(bytes, decoded);
    },
  );
  const receipt = evidence(
    () =>
      readRecord(directory, OPEN_CODE_IMPORT_FILES.receipt, OPEN_CODE_IMPORT_METADATA_MAX_BYTES),
    (bytes) => {
      if (attempted !== "valid" || payload !== "valid" || created.kind === "invalid")
        invalidRecord();
      return decodeOpenCodeImportReceipt(
        bytes,
        decoded,
        created.kind === "valid" ? created.bytes : undefined,
      );
    },
  );
  return complete({
    kind: "v2",
    directory,
    decoded,
    planBytes: plan.bytes,
    attempted,
    payload,
    created,
    receipt,
  });
}

// Compatibility: Legacy import files cannot substitute for v2 evidence.
/** These observations identify records, never authorize import, write, or terminal effects. */
export function inspectOpenCodeImportRecords(
  dataDir: string,
  reference: OpenCodeImportReference,
): OpenCodeImportObservation {
  const directory = openCodeImportDirectory(dataDir, reference);
  try {
    return observe(directory, reference);
  } catch {
    return { kind: "invalid" };
  }
}

function applicableRecord(
  observed: OpenCodeImportObservation,
  candidate: OpenCodeImportReference & { kind: FileKind },
  bytes: Buffer,
): { action: "create" | "existing"; decoded: DecodedOpenCodeImportPlan } {
  if (candidate.kind === "plan") {
    const decoded = decodeOpenCodeImportPlan(bytes, candidate);
    if (observed.kind === "absent") return { action: "create", decoded };
    if (observed.kind === "v2" && observed.planBytes.equals(bytes)) {
      if (
        observed.attempted === "invalid" ||
        observed.payload === "invalid" ||
        observed.created.kind === "invalid" ||
        observed.receipt.kind === "invalid"
      )
        return conflict();
      return { action: "existing", decoded };
    }
    return conflict();
  }
  if (
    observed.kind !== "v2" ||
    observed.attempted !== "valid" ||
    observed.payload !== "valid" ||
    observed.receipt.kind === "invalid"
  ) {
    return conflict();
  }
  if (candidate.kind === "created") {
    decodeOpenCodeImportCreated(bytes, observed.decoded);
  } else {
    if (observed.created.kind === "invalid") return conflict();
    const receipt = decodeOpenCodeImportReceipt(
      bytes,
      observed.decoded,
      observed.created.kind === "valid" ? observed.created.bytes : undefined,
    );
    if (receipt.launched) throw new OpenCodeImportRecordError("not-authorized");
  }
  const previous = observed[candidate.kind];
  if (previous.kind === "valid" && previous.bytes.equals(bytes)) {
    return { action: "existing", decoded: observed.decoded };
  }
  if (previous.kind !== "missing" || observed.receipt.kind !== "missing") return conflict();
  return { action: "create", decoded: observed.decoded };
}

function storeImmutable(directory: string, name: string, bytes: Buffer): void {
  const seen = observeDirectories(directory);
  if (seen.at(-1)?.[0] !== directory) invalidRecord();
  const file = path.join(directory, name);
  const fd = openSync(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    // An interrupted publication leaves an observable partial record. It must not be silently retried.
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    const published = lstatSync(file, { bigint: true });
    if (!sameIdentity(published, fstatSync(fd, { bigint: true }))) invalidRecord();
    confirmDirectories(seen);
  } finally {
    closeSync(fd);
  }
  if (process.platform !== "win32") {
    const directoryFd = openSync(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      if (!sameIdentity(seen.at(-1)![1], fstatSync(directoryFd, { bigint: true }))) invalidRecord();
      fsyncSync(directoryFd);
    } finally {
      closeSync(directoryFd);
    }
  }
}

/** Call within the owner effect scope. The guard must synchronously recheck the current approval. */
export function publishOpenCodeImportRecord(
  dataDir: string,
  input: OpenCodeImportRecordCandidate,
  assertAuthorized: (decoded: DecodedOpenCodeImportPlan) => true,
): "created" | "existing" {
  const { archiveWorkspaceId, operationId, expectedPlanHash, kind, bytes: inputBytes } = input;
  const reference = { archiveWorkspaceId, operationId, expectedPlanHash };
  const directory = openCodeImportDirectory(dataDir, reference);
  if (!Object.hasOwn(OPEN_CODE_IMPORT_FILES, kind) || !expectedPlanHash) invalidRecord();
  const bytes = Buffer.from(inputBytes);
  // Observe before and after authorization so a same-request callback cannot introduce a competing record.
  const candidate = { ...reference, kind };
  function verifyCurrent() {
    const observed = inspectOpenCodeImportRecords(dataDir, reference);
    if (
      observed.kind === "absent" &&
      observeDirectories(directory).at(-1)?.[0] === directory &&
      recordEntries(directory).size > 0
    )
      return conflict();
    return applicableRecord(observed, candidate, bytes);
  }
  try {
    const { decoded } = verifyCurrent();
    try {
      if (assertAuthorized(decoded) !== true) throw new OpenCodeImportRecordError("not-authorized");
    } catch {
      throw new OpenCodeImportRecordError("not-authorized");
    }
    if (verifyCurrent().action === "existing") return "existing";
    if (kind === "plan") mkdirSync(directory, { recursive: true, mode: 0o700 });
    const files = recordEntries(directory);
    if (V1_RECORD_NAMES.some((name) => files.has(name)) || (kind === "plan" && files.size > 0)) {
      return conflict();
    }
    storeImmutable(directory, OPEN_CODE_IMPORT_FILES[kind], bytes);
    return "created";
  } catch (error) {
    if (error instanceof OpenCodeImportRecordError) throw error;
    if ((error as NodeJS.ErrnoException | null)?.code === "EEXIST") return conflict();
    return invalidRecord();
  }
}
