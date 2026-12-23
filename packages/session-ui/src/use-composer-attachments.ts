import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { Access, UploadedAttachment, WebClient } from "@agentkib/web-client";

type ComposerAttachment = {
  key: string;
  name: string;
  file?: File;
  percent: number;
  result?: UploadedAttachment;
  failed?: boolean;
  fromFork?: boolean;
  keptAfterFork?: boolean;
  pendingUpload?: boolean;
  previewUrl?: string;
};

export type RetainedAttachment = Omit<ComposerAttachment, "previewUrl">;

export function composerAttachmentDraftKey(
  sessionId: string,
  workspaceId: string | undefined,
  access: Access | undefined,
) {
  return JSON.stringify([sessionId, workspaceId, access?.bootId, access?.device?.id]);
}

export function createComposerAttachmentDrafts({ forkOnly = false } = {}) {
  const drafts = new Map<string, RetainedAttachment[]>();
  let revision = 0;
  return {
    stageForFork(key: string, files: File[]) {
      drafts.set(
        key,
        files.map((file) => ({
          key: crypto.randomUUID(),
          name: file.name,
          file,
          percent: 0,
          fromFork: true,
          pendingUpload: true,
        })),
      );
    },
    take(key: string) {
      const openedAt = revision;
      const items = drafts.get(key) ?? [];
      drafts.delete(key);
      return {
        items,
        save(items: RetainedAttachment[]) {
          if (openedAt !== revision) return;
          const retained = forkOnly
            ? items.filter((item) => item.fromFork || item.keptAfterFork)
            : items;
          if (retained.length) drafts.set(key, retained);
        },
      };
    },
    clear() {
      revision++;
      drafts.clear();
    },
  };
}

function attachmentPreview(file: File | undefined) {
  // Preview only local raster files. Documents and SVG remain ordinary attachments.
  if (
    file &&
    ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type) &&
    typeof URL.createObjectURL === "function"
  )
    return URL.createObjectURL(file);
}

export function useComposerAttachments({
  client,
  sessionId,
  authority,
  granted,
  canUpload,
  onError,
  copy,
  retainedDrafts,
  retainedKey,
  readRetainedFiles,
  recoveredInput,
  onRetainedFilesChanged,
}: {
  client: Pick<WebClient, "uploadAttachment" | "request">;
  sessionId: string;
  authority: object;
  granted: boolean;
  canUpload: boolean;
  onError: (value: string) => void;
  copy: { limit: string; error: string };
  retainedDrafts?: ReturnType<typeof createComposerAttachmentDrafts>;
  retainedKey?: string;
  readRetainedFiles?: () => readonly File[] | undefined;
  recoveredInput?: string;
  onRetainedFilesChanged?: (files: File[]) => void;
}) {
  const [uploads, publishUploads] = useState<ComposerAttachment[]>([]);
  const draftItems = useRef(uploads);
  const readFiles = useEffectEvent(() => readRetainedFiles?.());
  const onFilesChanged = useRef(onRetainedFilesChanged);
  onFilesChanged.current = onRetainedFilesChanged;
  const setUploads = useCallback(
    (
      next: ComposerAttachment[] | ((current: ComposerAttachment[]) => ComposerAttachment[]),
      edit = true,
    ) => {
      const before = draftItems.current;
      const after = typeof next === "function" ? next(before) : next;
      draftItems.current = after;
      publishUploads(after);
      if (
        edit &&
        (before.length !== after.length ||
          after.some((item, index) => item.file !== before[index]?.file))
      ) {
        onFilesChanged.current?.(after.flatMap(({ file }) => (file ? [file] : [])));
      }
    },
    [],
  );
  const [previewKey, setPreviewKey] = useState<string>();
  const previewUrls = useRef(new Map<string, string>());
  const active = useRef(new Map<string, AbortController>());
  const count = useRef(0);
  const generation = useRef(0);

  const releaseFiles = useCallback(() => {
    generation.current++;
    for (const abort of active.current.values()) abort.abort();
    active.current.clear();
    for (const url of previewUrls.current.values()) URL.revokeObjectURL(url);
    previewUrls.current.clear();
    count.current = 0;
  }, []);

  const clear = useCallback(() => {
    releaseFiles();
    setUploads([]);
    setPreviewKey(undefined);
  }, [releaseFiles, setUploads]);

  const retainedPreview = useEffectEvent((item: RetainedAttachment) =>
    granted && !item.failed ? attachmentPreview(item.file) : undefined,
  );
  useLayoutEffect(() => {
    const retained = retainedKey ? retainedDrafts?.take(retainedKey) : undefined;
    const files = readFiles();
    const available = [...(retained?.items ?? [])];
    const drafts =
      files?.map((file) => {
        const index = available.findIndex((item) => item.file === file);
        if (index !== -1) return available.splice(index, 1)[0]!;
        return { key: crypto.randomUUID(), name: file.name, file, percent: 0, failed: true };
      }) ?? available;
    const items = drafts.map((item) => {
      const previewUrl = retainedPreview(item);
      if (previewUrl) previewUrls.current.set(item.key, previewUrl);
      return { ...item, previewUrl };
    });
    count.current = items.length;
    setUploads(items, false);
    setPreviewKey(undefined);
    return () => {
      // Keep the original file even when navigation interrupts its upload.
      // The next visit can retry it without borrowing the new session's grant.
      retained?.save(
        draftItems.current.map(({ previewUrl: _preview, ...item }) => ({
          ...item,
          failed: !item.result && !item.pendingUpload,
        })),
      );
      releaseFiles();
    };
  }, [sessionId, authority, retainedDrafts, retainedKey, releaseFiles, setUploads]);

  useLayoutEffect(() => {
    if (!recoveredInput) return;
    const files = readFiles();
    if (!files?.length) return;
    const activeFiles = new Set(draftItems.current.map(({ file }) => file));
    const recovered = files
      .filter((file) => !activeFiles.has(file))
      .map((file) => {
        const key = crypto.randomUUID();
        const previewUrl = retainedPreview({ key, file, name: file.name, percent: 0 });
        if (previewUrl) previewUrls.current.set(key, previewUrl);
        return { key, name: file.name, file, percent: 0, failed: true, previewUrl };
      });
    if (!recovered.length) return;
    count.current += recovered.length;
    setUploads((items) => [...items, ...recovered], false);
  }, [recoveredInput, setUploads]);

  useLayoutEffect(() => {
    if (!draftItems.current.length) return;
    if (granted) {
      setUploads((items) =>
        items.map((item) => {
          if (item.previewUrl) return item;
          const previewUrl = retainedPreview(item);
          if (!previewUrl) return item;
          previewUrls.current.set(item.key, previewUrl);
          return { ...item, previewUrl };
        }),
      );
      return;
    }
    // A grant change ends uploads and previews without losing the original draft bytes.
    const interrupted = new Set(active.current.keys());
    releaseFiles();
    count.current = draftItems.current.length;
    setPreviewKey(undefined);
    setUploads((items) =>
      items.map((item) => ({
        ...item,
        previewUrl: undefined,
        failed: item.failed || (interrupted.has(item.key) && !item.result),
      })),
    );
  }, [granted, releaseFiles, setUploads]);

  const releasePreview = useCallback((key: string) => {
    const url = previewUrls.current.get(key);
    if (url) URL.revokeObjectURL(url);
    previewUrls.current.delete(key);
    setPreviewKey((current) => (current === key ? undefined : current));
  }, []);

  const removeByIds = useCallback(
    (attachmentIds: readonly string[]) => {
      if (!attachmentIds.length) return;
      const ids = new Set(attachmentIds);
      setUploads((items) => {
        let removed = 0;
        const next = items.filter((item) => {
          const matched = item.result?.id !== undefined && ids.has(item.result.id);
          if (!matched) return true;
          removed++;
          active.current.get(item.key)?.abort();
          active.current.delete(item.key);
          releasePreview(item.key);
          return false;
        });
        if (removed > 0) count.current = Math.max(0, count.current - removed);
        return removed > 0 ? next : items;
      });
    },
    [releasePreview, setUploads],
  );

  function unavailablePreview(key: string) {
    releasePreview(key);
    setUploads((items) =>
      items.map((item) => (item.key === key ? { ...item, previewUrl: undefined } : item)),
    );
  }

  function keepUnavailable(files: File[]) {
    clear();
    count.current = files.length;
    setUploads(
      files.map((file) => ({
        key: crypto.randomUUID(),
        name: file.name,
        file,
        percent: 0,
        failed: true,
      })),
    );
  }

  function add(files: File[]) {
    if (!canUpload) return;
    onError("");
    for (const file of files) {
      if (count.current >= 10) {
        onError(copy.limit);
        break;
      }
      count.current++;
      upload(crypto.randomUUID(), file);
    }
  }

  function retry(item: ComposerAttachment) {
    if (!canUpload || !item.file || !item.failed || active.current.has(item.key)) return;
    onError("");
    upload(item.key, item.file, true);
  }

  function upload(key: string, file: File, replace = false) {
    const abort = new AbortController();
    const previewUrl = attachmentPreview(file);
    if (previewUrl) previewUrls.current.set(key, previewUrl);
    active.current.set(key, abort);
    const previous = replace ? draftItems.current.find((item) => item.key === key) : undefined;
    const upload: ComposerAttachment = {
      key,
      name: file.name,
      file,
      percent: 0,
      fromFork: previous?.fromFork,
      keptAfterFork: previous?.keptAfterFork,
      pendingUpload: previous?.pendingUpload,
      previewUrl,
    };
    setUploads((items) =>
      replace ? items.map((item) => (item.key === key ? upload : item)) : [...items, upload],
    );
    void client
      .uploadAttachment(
        sessionId,
        file,
        (percent) => {
          if (!abort.signal.aborted)
            setUploads((items) =>
              items.map((item) => (item.key === key ? { ...item, percent } : item)),
            );
        },
        abort.signal,
      )
      .then((result) => {
        if (!abort.signal.aborted)
          setUploads((items) =>
            items.map((item) =>
              item.key === key ? { ...item, percent: 100, result, pendingUpload: false } : item,
            ),
          );
      })
      .catch(() => {
        if (abort.signal.aborted) return;
        releasePreview(key);
        setUploads((items) =>
          items.map((item) =>
            item.key === key
              ? { ...item, failed: true, pendingUpload: false, previewUrl: undefined }
              : item,
          ),
        );
      })
      .finally(() => {
        if (active.current.get(key) === abort) active.current.delete(key);
      });
  }

  const uploadForkFiles = useEffectEvent(() => {
    for (const item of draftItems.current)
      if (item.pendingUpload && item.file && !active.current.has(item.key))
        upload(item.key, item.file, true);
  });
  useEffect(() => {
    if (canUpload) uploadForkFiles();
  }, [retainedKey, canUpload]);

  function deleteUpload(result: UploadedAttachment) {
    return client.request("attachments/delete", {
      sessionId,
      attachmentId: result.id,
      version: result.version,
    });
  }

  function moveToFork(key: string) {
    const items = draftItems.current;
    if (!items.length) return;
    const files = items.flatMap(({ file }) => (file ? [file] : []));
    if (!granted || !retainedDrafts || !retainedKey || files.length !== items.length) {
      // Keep the attachments in this composer. When the source draft can be
      // retained, it also keeps them on navigation.
      setUploads(items.map((item) => ({ ...item, keptAfterFork: true })));
      return;
    }
    // Uploaded IDs are tied to the source session. Stage the original bytes under the branch.
    retainedDrafts.stageForFork(key, files);
    clear();
    // If cleanup fails, the host can prune the source upload and the branch keeps its local file.
    for (const { result } of items) if (result) void deleteUpload(result).catch(() => {});
  }

  async function remove(item: ComposerAttachment) {
    const requestGeneration = generation.current;
    active.current.get(item.key)?.abort();
    active.current.delete(item.key);
    releasePreview(item.key);
    count.current = Math.max(0, count.current - 1);
    setUploads((items) => items.filter((entry) => entry.key !== item.key));
    if (item.result && granted) {
      try {
        await deleteUpload(item.result);
      } catch {
        // The draft was removed locally. A cleanup miss must not masquerade as a read failure.
        if (requestGeneration !== generation.current) return;
      }
    }
  }

  const preview = uploads.find((item) => item.key === previewKey && item.previewUrl);
  function restoreSubmitted(attachments: readonly RetainedAttachment[]) {
    const restored = attachments.map((item) => {
      const previewUrl = granted && !item.failed ? attachmentPreview(item.file) : undefined;
      if (previewUrl) previewUrls.current.set(item.key, previewUrl);
      return { ...item, previewUrl };
    });
    count.current = restored.length;
    setUploads(restored);
  }
  function invalidateUploads(ids: readonly string[]) {
    setUploads((items) =>
      items.map((item) =>
        item.result && ids.includes(item.result.id)
          ? { ...item, result: undefined, failed: true }
          : item,
      ),
    );
  }
  return {
    uploads,
    add,
    remove,
    removeByIds,
    retry,
    keepUnavailable,
    clear,
    restoreSubmitted,
    invalidateUploads,
    moveToFork,
    preview,
    setPreviewKey,
    unavailablePreview,
  };
}
