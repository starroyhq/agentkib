import type { WebContents } from "electron";

const lifetimes = new WeakMap<WebContents, AbortController>();

/** Aborts work still awaiting admission when its renderer is gone or replaced. */
export function rendererLifetime(sender: WebContents): AbortSignal {
  if (sender.isDestroyed()) return AbortSignal.abort();
  const current = lifetimes.get(sender);
  if (current) return current.signal;
  const lifetime = new AbortController();
  lifetimes.set(sender, lifetime);
  const disconnect = () => {
    lifetimes.delete(sender);
    lifetime.abort();
    sender.off("did-start-navigation", navigate);
    sender.off("render-process-gone", disconnect);
    sender.off("destroyed", disconnect);
  };
  const navigate = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
    if (mainFrame && !inPlace) disconnect();
  };
  sender.on("did-start-navigation", navigate);
  sender.once("render-process-gone", disconnect);
  sender.once("destroyed", disconnect);
  return lifetime.signal;
}
