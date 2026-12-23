import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { lexicalPathIdentity } from "../../paths";
import { beginReadDeliveryDirectoryRelations } from "../../sessions/read-delivery-directory-relations";
import {
  captureReadDeliveryDirectoryRelations,
  originalReadDeliveryDirectory,
  readDeliveryObservation,
} from "../../sessions/read-delivery-observation";
import { publishCodexReadFacts } from "./codex-follower-read-evidence";

type DirectoryFact = {
  observed: string;
  generation: symbol;
  pending?: Promise<void>;
};
const directoriesByBridge = new WeakMap<object, DirectoryFact>();

export function matchCodexFollowerDirectory(
  dataDir: string,
  sessionId: string,
  bridge: object,
  snapshotEntry: string,
  managedDirectory: string,
): boolean {
  const collector = beginReadDeliveryDirectoryRelations();
  const original = originalReadDeliveryDirectory("execution-directory");
  const relation = collector.compare(
    "follower-cwd-is-managed-cwd",
    snapshotEntry,
    original?.entry ?? managedDirectory,
  );
  if (
    relation.right.state === "directory" &&
    (lexicalPathIdentity(relation.right.canonical) !== lexicalPathIdentity(managedDirectory) ||
      (original &&
        (original.state !== "directory" || original.identity !== relation.right.identity)))
  )
    throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");

  const { entry: _managedEntry, ...managed } = relation.right;
  const fingerprint = JSON.stringify([relation.left, managed, relation.matches]);
  const fact = directoriesByBridge.get(bridge) ?? { observed: fingerprint, generation: Symbol() };
  directoriesByBridge.set(bridge, fact);
  if (fact.observed !== fingerprint) {
    fact.observed = fingerprint;
    const pending = publishCodexReadFacts(dataDir, sessionId, () => {
      fact.generation = Symbol();
    });
    if (pending) {
      fact.pending = pending;
      void pending.finally(() => {
        if (fact.pending === pending) fact.pending = undefined;
      });
    }
  }
  if (readDeliveryObservation.getStore()) {
    if (fact.pending || !original)
      throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
    const generation = fact.generation;
    captureReadDeliveryDirectoryRelations({
      proof: collector.proof(),
      current: () => !fact.pending && fact.generation === generation,
    });
  }
  return relation.matches;
}
