import { createContext } from "react";

export const TranscriptFileLinks = createContext<((path: string) => void) | undefined>(undefined);
