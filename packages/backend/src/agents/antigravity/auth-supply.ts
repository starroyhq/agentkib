import { chmodSync, copyFileSync, lstatSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";

const TOKEN_FILE = "antigravity-oauth-token-unified";

/** Supply the file credential where ACP resolves --app-data-dir, without logging its value. */
export function supplyAntigravitySlotCredential(authBase: string, slotDir: string): boolean {
  const source = path.join(authBase, "antigravity-cli", TOKEN_FILE);
  const target = path.join(slotDir, TOKEN_FILE);
  const sourceStat = lstatSync(source, { throwIfNoEntry: false });
  if (!sourceStat?.isFile() || sourceStat.isSymbolicLink()) return false;
  const staged = `${target}.tmp-${process.pid}`;
  try {
    copyFileSync(source, staged);
    chmodSync(staged, 0o600);
    renameSync(staged, target);
  } catch (error) {
    try {
      unlinkSync(staged);
    } catch {}
    throw error;
  }
  return true;
}

export function clearAntigravitySlotCredential(slotDir: string): void {
  const prefix = `${path.join(slotDir, TOKEN_FILE)}.tmp-`;
  let staged: string[] = [];
  try {
    staged = readdirSync(slotDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && path.join(slotDir, entry.name).startsWith(prefix))
      .map((entry) => path.join(slotDir, entry.name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const file of [path.join(slotDir, TOKEN_FILE), ...staged]) {
    try {
      unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
