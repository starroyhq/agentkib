import { z } from "zod";
import { sessionProviderDeclaration } from "@agentkib/runtime-protocol";

export const quitWorkSourceWitness = z.strictObject({
  version: z.literal(1),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});
export type QuitWorkSourceWitness = z.infer<typeof quitWorkSourceWitness>;

// The public preview and resume routes never carry this internal checkpoint seal.
export type QuitWorkSource = {
  requestId: string;
  witness: QuitWorkSourceWitness;
};

export function supportsQuitWorkSourceWitness(agent: string) {
  const provider = sessionProviderDeclaration(agent);
  return provider?.resumeAfterQuit === true && provider.connection?.kind === "native-app";
}
