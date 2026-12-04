import { createNewSessionDraftStore, type NewSessionDraftStore } from "@agentkib/session-ui";
import type { WebClient } from "@agentkib/web-client";

const stores = new WeakMap<WebClient, Map<string, NewSessionDraftStore>>();

export function webNewSessionDraft(client: WebClient, deviceId: string): NewSessionDraftStore {
  let devices = stores.get(client);
  if (!devices) stores.set(client, (devices = new Map()));
  let draft = devices.get(deviceId);
  if (!draft)
    devices.set(
      deviceId,
      (draft = createNewSessionDraftStore(undefined, { releaseTargetOnSuccess: true })),
    );
  return draft;
}
