import { z } from "zod";
import type { QuitWorkNativeQueue } from "../../sessions/quit-work";

const nativeQueueSchema = z
  .array(
    z.object({
      id: z.string().min(1).max(256),
      count: z.number().int().positive(),
      signature: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  )
  .max(512);

export function readDshQuitQueue(
  value: unknown,
  runtimeToken: string,
  session: (id: string) => { sessionId: string; title: string },
): QuitWorkNativeQueue | null {
  const parsed = nativeQueueSchema.safeParse(value);
  if (!parsed.success) return null;
  return parsed.data.map(({ id, count, signature }) => ({
    ...session(id),
    agent: "deepseek-harness",
    count,
    signature: `${runtimeToken}:${signature}`,
  }));
}

export function confirmedDshQuitQueue(
  current: QuitWorkNativeQueue | null,
  confirmed: QuitWorkNativeQueue | null,
  allowUnconfirmed = false,
): boolean {
  if (current === null) return confirmed === null || allowUnconfirmed;
  return current.every((item) =>
    confirmed?.some(
      ({ sessionId, signature }) => sessionId === item.sessionId && signature === item.signature,
    ),
  );
}
