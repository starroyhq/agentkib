import { createContext } from "react";
import type { InlineArtifactImage } from "./inline-artifact-image-cache";

export type InlineFileImage = {
  scope: string;
  load(path: string, signal: AbortSignal): Promise<InlineArtifactImage | undefined>;
};

export type TranscriptLinkActivation = "default" | "alternate" | "external" | "panel";
export type TranscriptPreviewRequest = { url: string; sequence: number };

export const TranscriptFileLinks = createContext<
  | {
      open?: (path: string) => void;
      reveal?(path: string): void;
      inlineImage?: InlineFileImage;
      openWeb?: (url: URL, activation: TranscriptLinkActivation) => boolean;
      canPreviewWeb?: boolean;
    }
  | undefined
>(undefined);

export function transcriptWebUrl(value: string): URL | undefined {
  if (!/^https?:\/\//i.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url;
  } catch {
    return undefined;
  }
}

export function isTranscriptLoopback(url: URL): boolean {
  return ["localhost", "localhost.", "127.0.0.1", "0.0.0.0", "[::1]"].includes(url.hostname);
}
