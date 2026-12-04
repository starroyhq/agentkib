import { createHash } from "node:crypto";
import { nativeBindings } from "./native-files";

export type MacBootIdentity = { machine: string; boot: string };

let cached: MacBootIdentity | undefined;

/** The hardware and kernel boot identities are independent of the AgentKib runtime lifetime. */
export function macBootIdentity(): MacBootIdentity | undefined {
  if (process.platform !== "darwin") return;
  if (cached) return cached;
  try {
    const system = nativeBindings().load("/usr/lib/libSystem.B.dylib");
    const getHostUuid = system.func("int gethostuuid(void *uuid, const void *timeout)");
    const sysctl = system.func(
      "int sysctlbyname(const char *name, void *oldp, void *oldlenp, void *newp, size_t newlen)",
    );
    const uuid = Buffer.alloc(16);
    const timeout = Buffer.alloc(16);
    timeout.writeBigInt64LE(1n); // timespec.tv_sec; a zero timespec waits indefinitely.
    const boot = Buffer.alloc(37);
    const length = Buffer.alloc(8);
    length.writeBigUInt64LE(BigInt(boot.length));
    if (getHostUuid(uuid, timeout) !== 0 || uuid.every((byte) => byte === 0)) return;
    if (sysctl("kern.bootsessionuuid", boot, length, null, 0) !== 0) return;
    const bootId = boot.toString("ascii", 0, 36);
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(bootId)) return;
    const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
    cached = { machine: digest(uuid), boot: digest(bootId.toLowerCase()) };
    return cached;
  } catch {
    // Without both kernel identities, an application restart cannot prove process exit.
    return;
  }
}
