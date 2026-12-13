import { acpObject, parseAcpJson } from "../../acp-json";

/**
 * A failed replay record may be discarded only if the *whole* envelope still identifies
 * a notification for this load. In particular, an RPC id can come after the large field.
 * Keep the envelope bounded and replace only the params.update value. Never
 * use the projected bytes to deliver an event or complete an RPC.
 */
export class AcpReplayEnvelope {
  readonly #bytes: Buffer;
  #length = 0;
  #depth = 0;
  #quoted = false;
  #escaped = false;
  #stringStart = 0;
  #stringEnd = 0;
  #inParams = false;
  readonly #seen = new Set<string>();
  #discarding = false;

  constructor(limit: number) {
    this.#bytes = Buffer.alloc(limit);
  }

  write(chunk: Buffer) {
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i]!;
      if (this.#quoted) {
        if (!this.#discarding) this.#append(byte);
        if (this.#escaped) this.#escaped = false;
        else if (byte === 0x5c) this.#escaped = true;
        else if (byte === 0x22) {
          this.#quoted = false;
          this.#stringEnd = this.#length;
        }
        continue;
      }
      const c = String.fromCharCode(byte);
      if (this.#depth === 2 && (c === "," || c === "}")) this.#discarding = false;
      if (!this.#discarding) this.#append(byte);
      if (c === '"') {
        this.#quoted = true;
        this.#stringStart = this.#length - 1;
      } else if (c === "{" || c === "[") this.#depth++;
      else if (c === "}" || c === "]") this.#depth--;
      else if (c === ":" && !this.#discarding) this.#field();
    }
  }

  #field() {
    if (this.#depth !== 1 && !(this.#depth === 2 && this.#inParams)) return;
    // The longest key we inspect is "sessionId", even if every byte is escaped.
    const key =
      this.#stringEnd - this.#stringStart <= 2 + 6 * 9
        ? parseAcpJson(this.#bytes.subarray(this.#stringStart, this.#stringEnd))
        : undefined;
    if (this.#depth === 1) {
      this.#inParams = key === "params";
      if (key !== "jsonrpc" && key !== "method" && key !== "params") return;
    } else if (key !== "sessionId" && key !== "update") return;
    if (this.#seen.has(key)) throw new Error("Ambiguous ACP replay envelope");
    this.#seen.add(key);
    if (key === "update") {
      this.#append(0x30); // Stand in for the entire value with the JSON number 0.
      this.#discarding = true;
    }
  }

  #append(byte: number) {
    if (this.#length === this.#bytes.length) throw new Error("ACP frame exceeds limit");
    this.#bytes[this.#length++] = byte;
  }

  matches(session: string) {
    if (!this.#seen.has("update") || this.#discarding || this.#quoted || this.#depth !== 0)
      return false;
    const value = acpObject(parseAcpJson(this.#bytes.subarray(0, this.#length)));
    if (
      value.jsonrpc !== "2.0" ||
      value.method !== "session/update" ||
      Object.hasOwn(value, "id") ||
      Object.hasOwn(value, "result") ||
      Object.hasOwn(value, "error")
    )
      return false;
    const params = acpObject(value.params);
    return params.sessionId === session && params.update === 0n;
  }
}
