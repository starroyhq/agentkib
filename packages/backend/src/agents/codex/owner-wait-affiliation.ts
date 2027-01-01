import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  combineEffectSources,
  withEffectPreparation,
  type EffectSourceCheck,
} from "../../managed/effect-permission";
import { LeadCallerAbandonedError } from "../../orchestration/lead-caller-abandoned";
import { LeadResumeAffiliations } from "../../orchestration/lead-resume-affiliation";
import {
  assertReadDeliveryDatabase,
  type ReadDeliveryDatabase,
} from "../../sessions/read-delivery-database";
import { captureReadDeliveryWriteOwner } from "../../sessions/read-delivery-write";
import { captureWorkerIndexAuthority } from "../../sessions/worker-index-authority";
import type { OwnerWaitEntry } from "./owner-wait";

/** Capture the same catalog owner, library incarnation, workspace entry and session affiliation. */
export function captureQueuedCodexAffiliation(
  dataDir: string,
  index: ReadDeliveryDatabase | undefined,
  { request, workspaceId }: OwnerWaitEntry,
) {
  const owner = captureReadDeliveryWriteOwner(dataDir);
  if (!index || !owner) return { check: refuse };
  let registered: boolean | undefined;
  const read = new LeadResumeAffiliations(index, () => () => undefined);
  const current = captureWorkerIndexAuthority(
    index.entry,
    { sessionId: request.sessionId, workspaceId },
    (sample) =>
      read.observe((snapshot) => {
        registered = snapshot.workspace(workspaceId) !== undefined;
        return sample(snapshot);
      }),
    true,
  );
  return {
    registered,
    check() {
      try {
        assertReadDeliveryDatabase(index);
      } catch {
        refuse();
      }
      if (!owner.current() || !current()) refuse();
    },
  };
}

export function prepareOwnerWaitTarget(
  source: EffectSourceCheck | undefined,
  verify: () => boolean,
) {
  return (
    source &&
    combineEffectSources(
      source,
      withEffectPreparation(() => {
        if (!verify()) refuse();
      }),
    )
  );
}

function refuse(): never {
  throw new LeadCallerAbandonedError(REMOTE_ERROR_CODES.workerNotAssigned);
}
