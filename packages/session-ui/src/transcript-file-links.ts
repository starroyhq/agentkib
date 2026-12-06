import { createContext } from "react";

export type InlineFileImage = {
  scope: string;
  load(path: string, signal: AbortSignal): Promise<string | undefined>;
};

export const TranscriptFileLinks = createContext<
  | {
      open(path: string): void;
      reveal?(path: string): void;
      inlineImage?: InlineFileImage;
    }
  | undefined
>(undefined);
