const storageKey = "agentkib.web-link-open";

export type WebLinkPreference = "panel" | "external";

export function readWebLinkPreference(): WebLinkPreference {
  return localStorage.getItem(storageKey) === "external" ? "external" : "panel";
}

export function writeWebLinkPreference(value: WebLinkPreference) {
  localStorage.setItem(storageKey, value);
}

export function browserLinkAction(activation: "default" | "alternate" | WebLinkPreference) {
  if (activation === "external" || activation === "panel") return activation;
  const preference = readWebLinkPreference();
  if (activation === "default") return preference;
  return preference === "panel" ? "external" : "panel";
}
