import { pathIdentity } from "../paths";

type RoleBindings = ReadonlyMap<string, string> | null;
type Observation = { close(): void };
type RoleReadWorld = {
  unbound: Map<Observation, Set<string>>;
  byIdentity: Map<string, Set<Observation>>;
};

const worlds = new Map<string, RoleReadWorld>();
const maxUnboundChanges = 4096;

/** Track changes from request start, including identities the later lookup finds absent. */
export function beginRoleReadObservation(dataDir: string): {
  dependOn(ids: readonly string[]): void;
  current(): boolean;
  close(): void;
} {
  const root = pathIdentity(dataDir);
  const world: RoleReadWorld = worlds.get(root) ?? { unbound: new Map(), byIdentity: new Map() };
  worlds.set(root, world);
  let active = true;
  let identities: ReadonlySet<string> | undefined;
  const observation = {
    dependOn(ids: readonly string[]) {
      const changed = world.unbound.get(observation);
      if (!active || !changed || !ids.length || ids.some((id) => changed.has(id))) {
        observation.close();
        return;
      }
      world.unbound.delete(observation);
      identities = new Set(ids);
      for (const id of identities) {
        const readers = world.byIdentity.get(id) ?? new Set<Observation>();
        readers.add(observation);
        world.byIdentity.set(id, readers);
      }
    },
    current() {
      return active && identities !== undefined;
    },
    close() {
      if (!active) return;
      active = false;
      world.unbound.delete(observation);
      for (const id of identities ?? []) {
        const readers = world.byIdentity.get(id);
        readers?.delete(observation);
        if (!readers?.size) world.byIdentity.delete(id);
      }
      if (!world.unbound.size && !world.byIdentity.size) worlds.delete(root);
    },
  };
  world.unbound.set(observation, new Set());
  return observation;
}

/** Capture the actual on-disk role identities, including preserved future lane formats. */
export function protectedRoleBindings(
  sessionId: string,
  lead: { sessionId: string; createdAt: string; lanes: readonly unknown[] } | null,
  unsupportedLanes: readonly unknown[] = [],
): RoleBindings {
  const bindings = new Map<string, string>();
  if (!lead) return bindings;
  if (lead.sessionId !== sessionId || typeof lead.createdAt !== "string") return null;
  bindings.set(sessionId, JSON.stringify(["lead", lead.createdAt]));
  for (const lane of [...lead.lanes, ...unsupportedLanes]) {
    if (
      !lane ||
      typeof lane !== "object" ||
      !("sessionId" in lane) ||
      typeof lane.sessionId !== "string" ||
      !lane.sessionId ||
      bindings.has(lane.sessionId)
    )
      return null;
    bindings.set(
      lane.sessionId,
      JSON.stringify([
        "worker",
        sessionId,
        lead.createdAt,
        "id" in lane ? lane.id : null,
        "workspaceId" in lane ? lane.workspaceId : null,
        "agent" in lane ? lane.agent : null,
      ]),
    );
  }
  return bindings;
}

/** Stage the identity diff before entering the write gate. Publication uses only memory. */
export function prepareRoleReadPublication(
  dataDir: string,
  before: RoleBindings,
  after: RoleBindings,
): () => void {
  const changed =
    before && after
      ? [...new Set([...before.keys(), ...after.keys()])].filter(
          (id) => before.get(id) !== after.get(id),
        )
      : null;
  return prepareRoleReadChanges(dataDir, changed);
}

/** Reuse role observation ordering for index or ledger changes to role identity keys. */
export function prepareRoleReadChanges(dataDir: string, changed: readonly string[] | null) {
  const root = pathIdentity(dataDir);
  return () => {
    const world = worlds.get(root);
    if (!world || (changed && !changed.length)) return;
    if (!changed) {
      for (const observation of world.unbound.keys()) observation.close();
      for (const readers of world.byIdentity.values())
        for (const observation of readers) observation.close();
      return;
    }
    for (const id of changed)
      for (const observation of world.byIdentity.get(id) ?? []) observation.close();
    for (const [observation, changes] of world.unbound) {
      for (const id of changed) changes.add(id);
      // A read that cannot retain its pre-bind history cannot prove continuous identity.
      if (changes.size > maxUnboundChanges) observation.close();
    }
  };
}

/** SQL writers stage identity deltas only while an I20 observation can consume them. */
export function roleReadDependencies(dataDir: string) {
  const world = worlds.get(pathIdentity(dataDir));
  return world && { identities: world.byIdentity.keys(), unbound: world.unbound.size > 0 };
}
