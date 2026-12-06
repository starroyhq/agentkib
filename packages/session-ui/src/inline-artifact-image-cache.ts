export type InlineArtifactImage = {
  snapshot(): string | undefined;
  subscribe(listener: () => void): () => void;
  discard(): void;
};

type Entry = {
  scope: string;
  image: InlineArtifactImage;
  pending?: Promise<InlineArtifactImage | undefined>;
  abort: AbortController;
  readers: number;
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
        image: {
          snapshot: () => added.url,
          subscribe: (listener) => {
            added.listeners.add(listener);
            return () => added.listeners.delete(listener);
          },
          discard: () => this.remove(key, added),
        },
        abort: new AbortController(),
        readers: 0,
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
            // Displayed images and downloads still being handed to readers can exceed the budget.
            if (oldest.url && oldest.listeners.size === 0 && oldest.readers === 0)
              this.remove(oldKey, oldest);
          }
          if (added.url) return added.image;
        })
        .catch((error: unknown) => {
          this.remove(key, added);
          throw error;
        });
      entry = added;
    }
    if (!entry.pending) return entry.image;
    const pending = entry.pending;
    entry.readers++;
    try {
      return await new Promise<InlineArtifactImage | undefined>((resolve, reject) => {
        const cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
        void pending.then(resolve, reject).then(() => signal.removeEventListener("abort", cancel));
      });
    } finally {
      entry.readers--;
      if (!entry.readers && !entry.url) this.remove(key, entry);
    }
  }
}

export const inlineArtifactImageCache = new InlineArtifactImageCache();
