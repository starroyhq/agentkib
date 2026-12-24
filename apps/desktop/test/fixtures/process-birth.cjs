const { readFileSync } = require("node:fs");

let readMacBirth;

function macProcessBirth(pid) {
  if (!readMacBirth) {
    // PROC_PIDTBSDINFO exposes status and birth time, even while the caller
    // retains a waitable child. Darwin can also answer ESRCH for that child.
    const proc = require("koffi").load("/usr/lib/libproc.dylib");
    const info = proc.func(
      "int proc_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int buffersize)",
    );
    const bytes = Buffer.alloc(136);
    readMacBirth = (pid) => {
      if (info(pid, 3, 0n, bytes, bytes.length) !== bytes.length) return undefined;
      if (bytes.readUInt32LE(12) !== pid || bytes.readUInt32LE(4) === 5) return undefined;
      return bytes.readBigUInt64LE(120) + ":" + bytes.readBigUInt64LE(128);
    };
  }
  return readMacBirth(pid);
}

function processBirth(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  if (process.platform === "darwin") return macProcessBirth(pid);
  if (process.platform !== "linux") throw new Error("Test process birth is unavailable");
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    // The parenthesized comm field can itself contain whitespace and parentheses.
    const end = stat.lastIndexOf(")");
    if (end < 0) return undefined;
    const fields = stat.slice(end + 2).split(" ");
    if (fields[0] === "Z" || fields[0] === "X" || fields[0] === "x") return undefined;
    return fields[19];
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return undefined;
    throw error;
  }
}

function sameLiveProcess(pid, birth) {
  return !!birth && processBirth(pid) === birth;
}

module.exports = { processBirth, sameLiveProcess };
