import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";

if (process.platform === "darwin") {
  const customOutput = process.argv[2];
  const outputPath = customOutput
    ? customOutput.endsWith(".dylib")
      ? path.resolve(customOutput)
      : path.join(path.resolve(customOutput), "menubar-glass.dylib")
    : path.resolve(import.meta.dirname, "../dist-electron/native/menubar-glass.dylib");
  mkdirSync(path.dirname(outputPath), { recursive: true });
  execFileSync(
    "xcrun",
    [
      "clang",
      "-dynamiclib",
      "-fobjc-arc",
      "-arch",
      "arm64",
      "-arch",
      "x86_64",
      "-mmacosx-version-min=13.3",
      "-install_name",
      "@rpath/menubar-glass.dylib",
      "-framework",
      "Foundation",
      "-framework",
      "AppKit",
      path.join(import.meta.dirname, "menubar-glass.m"),
      "-o",
      outputPath,
    ],
    { stdio: "inherit", timeout: 60_000 },
  );
}
