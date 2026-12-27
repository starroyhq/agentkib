import { chmodSync, copyFileSync, lstatSync, renameSync } from "node:fs";
import path from "node:path";

const TOKEN_FILE = "antigravity-oauth-token-unified";

/** Supply the file credential where ACP resolves --app-data-dir, without logging its value. */
export function supplyAntigravitySlotCredential(authBase: string, slotDir: string): boolean {
  const source = path.join(authBase, "antigravity-cli", TOKEN_FILE);
  const target = path.join(slotDir, TOKEN_FILE);
  const sourceStat = lstatSync(source, { throwIfNoEntry: false });
  if (!sourceStat?.isFile() || sourceStat.isSymbolicLink()) return false;
  const staged = `${target}.tmp-${process.pid}`;
  copyFileSync(source, staged);
  chmodSync(staged, 0o600);
  renameSync(staged, target);
  return true;
}
