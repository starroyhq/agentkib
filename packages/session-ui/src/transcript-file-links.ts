import { createContext } from "react";
import type { InlineArtifactImage } from "./inline-artifact-image-cache";

export type InlineFileImage = {
  scope: string;
  load(path: string, signal: AbortSignal): Promise<InlineArtifactImage | undefined>;
};

export const TranscriptFileLinks = createContext<
  | {
      open(path: string): void;
      reveal?(path: string): void;
      inlineImage?: InlineFileImage;
    }
  | undefined
>(undefined);
