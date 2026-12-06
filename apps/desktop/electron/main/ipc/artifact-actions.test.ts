// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
vi.mock("electron", () => ({ app: {}, shell: {} }));
import { localRevealTarget } from "./artifact-actions";

describe("local file manager target", () => {
  it("uses the session directory and rejects explicit UNC, device paths and streams before filesystem access", () => {
    expect(localRevealTarget("docs/notes.txt:3", "C:\\work", true)).toBe(
      "C:\\work\\docs\\notes.txt",
    );
    expect(localRevealTarget("file:///C:/work/notes.txt", undefined, true)).toBe(
      "C:\\work\\notes.txt",
    );
    for (const path of [
      "\\\\fixture\\share\\notes.txt",
      "file://fixture/share/notes.txt",
      "\\\\?\\C:\\work\\notes.txt",
      "C:\\work\\notes.txt:stream",
    ]) {
      expect(() => localRevealTarget(path, "C:\\work", true)).toThrow("artifact_not_found");
    }
  });
});
