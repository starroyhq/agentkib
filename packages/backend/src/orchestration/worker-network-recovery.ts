import { nativeBindings } from "../native-files";

type HostRouteReader = () => Promise<boolean | undefined>;

/** Reports only a host-observed route outage followed by a usable default route. */
export function watchHostRouteRecovery(read: HostRouteReader, recovered: () => void): () => void {
  let previous: boolean | undefined;
  let pending = false;
  let closed = false;
  const poll = async () => {
    if (closed || pending) return;
    pending = true;
    let current: boolean | undefined;
    try {
      current = await read();
    } catch {
      // A failed OS query supplies no link evidence.
      return;
    } finally {
      pending = false;
    }
    if (closed || current === undefined) return;
    const restored = previous === false && current;
    previous = current;
    if (restored) recovered();
  };
  const interval = setInterval(() => void poll(), 1_000);
  interval.unref();
  void poll();
  return () => {
    closed = true;
    clearInterval(interval);
  };
}

export function watchMacHostRouteRecovery(recovered: () => void): () => void {
  if (process.platform !== "darwin") return () => undefined;
  return watchHostRouteRecovery(readMacHostRoute, recovered);
}

function macRouteApi() {
  const bindings = nativeBindings();
  const core = bindings.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation");
  const config = bindings.load(
    "/System/Library/Frameworks/SystemConfiguration.framework/SystemConfiguration",
  );
  return {
    string: core.func("CFStringCreateWithCString", "void *", ["void *", "str", "uint32_t"]),
    array: core.func("CFArrayCreate", "void *", ["void *", "void **", "long", "void *"]),
    value: core.func("CFDictionaryGetValue", "void *", ["void *", "void *"]),
    type: core.func("CFGetTypeID", "unsigned long", ["void *"]),
    dictionaryType: core.func("CFDictionaryGetTypeID", "unsigned long", [])(),
    release: core.func("CFRelease", "void", ["void *"]),
    copy: config.func("SCDynamicStoreCopyMultiple", "void *", ["void *", "void *", "void *"]),
  };
}

let api: ReturnType<typeof macRouteApi> | undefined;

/** One configd snapshot of both address families. No DNS, endpoint, or packet is involved. */
export async function readMacHostRoute(): Promise<boolean | undefined> {
  if (process.platform !== "darwin") return;
  const native = (api ??= macRouteApi());
  const refs: bigint[] = [];
  const own = (ref: bigint | null): bigint => {
    if (!ref) throw new Error("Cannot allocate host route query");
    refs.push(ref);
    return ref;
  };
  const string = (value: string) => own(native.string(null, value, 0x08000100)); // UTF-8.
  try {
    const keys = ["IPv4", "IPv6"].map((family) => string(`State:/Network/Global/${family}`));
    const router = string("Router");
    const primaryInterface = string("PrimaryInterface");
    const list = own(native.array(null, keys, keys.length, null));
    // Query configd on the native worker thread so a slow OS read cannot block admission.
    const snapshot = await new Promise<bigint | null>((resolve, reject) =>
      native.copy.async(null, list, null, (error: unknown, value: bigint | null) => {
        if (error) reject(error);
        else resolve(value);
      }),
    );
    if (!snapshot) return;
    own(snapshot);
    return keys.some((key) => {
      const state = native.value(snapshot, key);
      return Boolean(
        state &&
        native.type(state) === native.dictionaryType &&
        native.value(state, router) &&
        native.value(state, primaryInterface),
      );
    });
  } finally {
    for (const ref of refs.reverse()) native.release(ref);
  }
}
