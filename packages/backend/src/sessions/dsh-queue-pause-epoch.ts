import type { DatabaseSync } from "node:sqlite";
import { EffectEpoch } from "../managed/effect-permission";
import { stageEffectEpochChanges } from "../managed/managed-write-epoch";
import { pathIdentity } from "../paths";

const queuePauses = new Map<string, { epoch: EffectEpoch; users: number }>();
const pauseKey = (dataDir: string, queue: string) => JSON.stringify([pathIdentity(dataDir), queue]);

/** Only effective DSH queue pause transitions retire the authorization for this drain. */
export function observeDshQueuePauseWrite(dataDir: string, queue: string, blocked: () => boolean) {
  const held = queuePauses.size ? queuePauses.get(pauseKey(dataDir, queue)) : undefined;
  if (!held) return;
  const before = blocked();
  return (database: DatabaseSync) => {
    if (before !== blocked()) stageEffectEpochChanges(database, [held.epoch]);
  };
}

export function watchDshQueuePause(dataDir: string, queue: string) {
  const key = pauseKey(dataDir, queue);
  let tracked = queuePauses.get(key);
  if (!tracked) {
    tracked = { epoch: new EffectEpoch(), users: 0 };
    queuePauses.set(key, tracked);
  }
  tracked.users++;
  let released = false;
  const current = tracked.epoch.capture();
  return {
    current: () => !released && current(),
    release: () => {
      if (released) return;
      released = true;
      if (--tracked.users === 0) queuePauses.delete(key);
    },
  };
}
