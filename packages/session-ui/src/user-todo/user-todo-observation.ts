import type { ConversationTaskStreamFields, WebClient } from "@agentkib/web-client";

type Update = ConversationTaskStreamFields | "reset" | "refresh";
type Listener = (update: Update) => void;
const listeners = new WeakMap<WebClient, Set<Listener>>();

export function subscribeUserTodoUpdates(client: WebClient, listener: Listener) {
  const active = listeners.get(client) ?? new Set<Listener>();
  listeners.set(client, active);
  active.add(listener);
  return () => {
    active.delete(listener);
  };
}

export function publishUserTodoUpdate(client: WebClient, update: Update) {
  for (const listener of listeners.get(client) ?? []) listener(update);
}
