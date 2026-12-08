// @vitest-environment jsdom

import { afterEach, expect, it } from "vitest";
import { browserLinkAction, writeWebLinkPreference } from "./web-link-preference";

afterEach(() => localStorage.removeItem("agentkib.web-link-open"));

it("reverses normal and modifier click when the user changes their default", () => {
  expect(browserLinkAction("default")).toBe("panel");
  expect(browserLinkAction("alternate")).toBe("external");
  writeWebLinkPreference("external");
  expect(browserLinkAction("default")).toBe("external");
  expect(browserLinkAction("alternate")).toBe("panel");
  expect(browserLinkAction("external")).toBe("external");
  expect(browserLinkAction("panel")).toBe("panel");
});
