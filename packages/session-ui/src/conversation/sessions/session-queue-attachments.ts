import { SESSION_ATTACHMENT_RASTER_TYPES } from "@agentkib/web-client";

type Upload = { result?: { mime: string } | null };
type QueueKinds = { files?: boolean; image?: boolean };

export function queueDraftIsAllowed([
  serialQueue,
  historyReferences,
  resourceIds,
  uploads,
  uploadPermission,
  queueKinds,
  draft,
]: [boolean, number, number, readonly Upload[], boolean, QueueKinds | undefined, string]) {
  if (!serialQueue) return true;
  if (historyReferences || resourceIds) return false;
  if (!uploads.length) return !!draft.trim();
  return (
    uploadPermission &&
    uploads.every(
      ({ result }) =>
        !!result &&
        (queueKinds?.files === true ||
          (queueKinds?.image === true && SESSION_ATTACHMENT_RASTER_TYPES.includes(result.mime))),
    )
  );
}
