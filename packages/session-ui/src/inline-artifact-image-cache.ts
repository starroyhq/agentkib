export type InlineArtifactImage = {
  snapshot(): string | undefined;
  subscribe(listener: () => void): () => void;
  release(): void;
  discard(): void;
};

type Entry = {
  scope: string;
  pending?: Promise<void>;
  abort: AbortController;
  readers: Set<AbortSignal>;
  url?: string;
  bytes: number;
  listeners: Set<() => void>;
};

export class InlineArtifactImageCache {
  private entries = new Map<string, Entry>();
  private bytes = 0;

  constructor(private readonly maxBytes = 64 * 1024 * 1024) {}

  private remove(key: string, entry: Entry) {
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    entry.abort.abort();
    if (entry.url) {
      URL.revokeObjectURL(entry.url);
      entry.url = undefined;
      this.bytes -= entry.bytes;
    }
    for (const listener of entry.listeners) listener();
  }

  clear(scope?: string) {
    for (const [key, entry] of this.entries)
      if (scope === undefined || scope === entry.scope) this.remove(key, entry);
  }

  async load(
    scope: string,
    id: string,
    revision: string,
    signal: AbortSignal,
    download: (signal: AbortSignal) => Promise<Blob>,
  ) {
    signal.throwIfAborted();
    const key = JSON.stringify([scope, id, revision]);
    let entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
    } else {
      const added: Entry = {
        scope,
        abort: new AbortController(),
        readers: new Set(),
        bytes: 0,
        listeners: new Set(),
      };
      this.entries.set(key, added);
      added.pending = Promise.resolve()
        .then(() => download(added.abort.signal))
        .then((blob) => {
          if (this.entries.get(key) !== added) return;
          if (blob.size > this.maxBytes) {
            this.remove(key, added);
            return;
          }
          added.url = URL.createObjectURL(blob);
          added.bytes = blob.size;
          this.bytes += added.bytes;
          added.pending = undefined;
          for (const [oldKey, oldest] of this.entries) {
            if (this.bytes <= this.maxBytes) break;
            // Readers keep their reservation until the view subscribes or the read is abandoned.
            if (oldest.url && oldest.listeners.size === 0 && oldest.readers.size === 0)
              this.remove(oldKey, oldest);
          }
        })
        .catch((error: unknown) => {
          this.remove(key, added);
          throw error;
        });
      entry = added;
    }
    return this.read(key, entry, signal);
  }

  private async read(key: string, entry: Entry, signal: AbortSignal) {
    const pending = entry.pending;
    const lifetime = AbortSignal.any([signal, entry.abort.signal]);
    entry.readers.add(lifetime);
    const release = () => {
      if (!entry.readers.delete(lifetime)) return;
      lifetime.removeEventListener("abort", release);
      if (!entry.readers.size && !entry.url) this.remove(key, entry);
    };
    lifetime.addEventListener("abort", release, { once: true });
    try {
      if (pending)
        await new Promise<void>((resolve, reject) => {
          const cancel = () => reject(signal.reason);
          signal.addEventListener("abort", cancel, { once: true });
          void pending
            .then(resolve, reject)
            .then(() => signal.removeEventListener("abort", cancel));
        });
      signal.throwIfAborted();
    } catch (error) {
      release();
      throw error;
    }
    if (!entry.url) {
      release();
      return;
    }
    return {
      snapshot: () => entry.url,
      subscribe: (listener) => {
        entry.listeners.add(listener);
        release();
        return () => entry.listeners.delete(listener);
      },
      release,
      discard: () => this.remove(key, entry),
    } satisfies InlineArtifactImage;
  }
}

export const inlineArtifactImageCache = new InlineArtifactImageCache();
