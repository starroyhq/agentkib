import { useState } from "react";
import { displaySessionTitle, isSessionListed } from "@agentkib/session-catalog";
import { WebClient } from "@agentkib/web-client";
import {
  useSessionController as useSharedSessionController,
  type SessionOptions as SharedSessionOptions,
} from "@agentkib/session-ui";
import { dictionaries, type Locale } from "./i18n";
import { sessionImages, webSessionPlatform } from "./session-platform";

export type SessionOptions = Omit<SharedSessionOptions, "initialSessionId" | "readInitialCatalog">;

const usePlatform = () => webSessionPlatform;
const words = (locale: Locale) => dictionaries[locale];

export function useSessionController(options: SessionOptions) {
  const [client] = useState(
    () =>
      options.client ??
      new WebClient(undefined, options.connection ?? options.origin, undefined, {
        claudeUpdates: true,
      }),
  );
  return useSharedSessionController(
    { ...options, client },
    {
      usePlatform,
      words,
      sessionImages,
      displaySessionTitle,
      isSessionListed,
    },
  );
}

export type SessionController = ReturnType<typeof useSessionController>;
