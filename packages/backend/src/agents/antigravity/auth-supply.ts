import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import path from "node:path";

const TOKEN_FILE = "antigravity-oauth-token-unified";
const identity = ({ dev, ino, birthtimeNs }: BigIntStats) => `${dev}:${ino}:${birthtimeNs}`;

export class AntigravityCredentialCleanupPending extends Error {
  constructor() {
    super("slot-credential-cleanup-unconfirmed");
  }
}

/** Own only the entries created by this startup, while the caller holds the auth lock. */
export function prepareAntigravitySlotCredential(authBase: string, slotDir: string) {
  const source = path.join(authBase, "antigravity-cli", TOKEN_FILE);
  const target = path.join(slotDir, TOKEN_FILE);
  const staged = `${target}.tmp-${randomUUID()}`;
  const directory = lstatSync(slotDir, { bigint: true });
  if (
    !directory.isDirectory() ||
    readdirSync(slotDir).some(
      (entry) => entry === TOKEN_FILE || entry.startsWith(`${TOKEN_FILE}.tmp-`),
    )
  )
    throw new AntigravityCredentialCleanupPending();

  let suppliedIdentity: string | undefined;
  let published = false;
  const checkDirectory = () => {
    const current = lstatSync(slotDir, { bigint: true, throwIfNoEntry: false });
    if (!current?.isDirectory() || identity(current) !== identity(directory))
      throw new AntigravityCredentialCleanupPending();
  };
  const removeOwned = (file: string) => {
    const current = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!current) return;
    if (!current.isFile() || identity(current) !== suppliedIdentity)
      throw new AntigravityCredentialCleanupPending();
    unlinkSync(file);
  };
  return {
    supply() {
      checkDirectory();
      const original = lstatSync(source, { throwIfNoEntry: false });
      if (!original?.isFile()) return false;
      const sourceFd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (!fstatSync(sourceFd).isFile()) return false;
        const stageFd = openSync(staged, "wx", 0o600);
        try {
          suppliedIdentity = identity(fstatSync(stageFd, { bigint: true }));
          writeFileSync(stageFd, readFileSync(sourceFd));
        } finally {
          closeSync(stageFd);
        }
        checkDirectory();
        linkSync(staged, target);
        published = true;
        removeOwned(staged);
        return true;
      } finally {
        closeSync(sourceFd);
      }
    },
    cleanup() {
      if (!suppliedIdentity) return;
      checkDirectory();
      if (published) removeOwned(target);
      removeOwned(staged);
    },
  };
}
