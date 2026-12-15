import type { SendWhileRunningWrite, WebClient } from "@agentkib/web-client";

function createObservation(client: WebClient) {
  let ready = false;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    source: {
      sendWhileRunningPreference(update?: SendWhileRunningWrite, signal?: AbortSignal) {
        return client.sendWhileRunningPreference(update, signal);
      },
      observed: () => ready,
      onSendWhileRunningChanged(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    setReady(value: boolean) {
      if (ready === value) return;
      ready = value;
      notify();
    },
    changed() {
      if (ready) notify();
    },
  };
}

const observations = new WeakMap<WebClient, ReturnType<typeof createObservation>>();

export function followUpPreferenceObservation(client: WebClient) {
  let observation = observations.get(client);
  if (!observation) {
    observation = createObservation(client);
    observations.set(client, observation);
  }
  return observation;
}
