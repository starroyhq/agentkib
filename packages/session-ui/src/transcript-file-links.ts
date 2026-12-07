import { createContext } from "react";

import type { FileReferenceLines } from "@agentkib/conversation-state";

export type OpenTranscriptFile = (path: string, lines?: FileReferenceLines) => void;

export const TranscriptFileLinks = createContext<OpenTranscriptFile | undefined>(undefined);
