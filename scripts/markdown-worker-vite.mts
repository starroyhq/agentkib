import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const DECODER = "decode-named-character-reference";
type Resolver = {
  resolve(
    source: string,
    importer?: string,
    options?: { skipSelf?: boolean },
  ): Promise<{ id: string } | null>;
};

export const markdownWorkerBuild = {
  plugins: () => [
    {
      name: "agentkib:markdown-worker-decoder",
      enforce: "pre" as const,
      async resolveId(this: Resolver, source: string, importer?: string) {
        if (source !== DECODER) return null;
        // Vite builds Workers with browser exports. The decoder's browser entry
        // needs document; its default/worker entry uses the same entities without DOM.
        const resolved = await this.resolve(source, importer, { skipSelf: true });
        return resolved?.id.replace(/index\.dom\.js$/, "index.js") ?? null;
      },
    },
  ],
};

export function markdownWorkerDevelopmentDecoder() {
  return {
    name: "agentkib:markdown-worker-decoder-development",
    apply: "serve" as const,
    config() {
      // The unbundled dev worker shares Vite's optimized module graph with the
      // renderer. Substitute only the named-reference package in that graph.
      let entry = new URL("../packages/session-ui/package.json", import.meta.url);
      for (const dependency of ["react-markdown", "remark-parse", "mdast-util-from-markdown"])
        entry = pathToFileURL(createRequire(entry).resolve(dependency));
      return { resolve: { alias: { [DECODER]: createRequire(entry).resolve(DECODER) } } };
    },
  };
}
