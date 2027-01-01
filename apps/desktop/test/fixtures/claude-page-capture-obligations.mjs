import { readFileSync } from "node:fs";
import {
  importedNames,
  parseSync,
  property,
  unwrap,
  walk,
} from "./transition-write-port-inventory.mjs";

const backend = new URL("../../../../packages/backend/src/", import.meta.url);
const paging = "session-paging.ts";
const log = "session-log-reader.ts";
const continuity = "agents/claude/claude-log-continuity.ts";

const snapshot = "session-snapshot-history.ts";
const stream = "session-stream.ts";
const owner = "index.ts";
const turnMeta = "agents/claude/claude-turn-meta.ts";
const projection = "agents/claude/claude-host-state-projection.ts";
const errors = "session-history-errors.ts";

// Keep the scan roots independent of the declaration list. Removing the
// last declaration in a module still leaves its live handoff in the scan.
const pageCaptureFiles = [
  paging,
  log,
  continuity,
  snapshot,
  stream,
  owner,
  turnMeta,
  projection,
  errors,
];
const requiredWitnessSlots = [
  [
    "page epoch requires the original source and expected epoch",
    "pagesCurrent",
    "guard",
    undefined,
    continuity,
  ],
  [
    "only the holder of the current source epoch can invalidate it",
    "invalidatePages",
    "guard",
    undefined,
    continuity,
  ],
  [
    "content disproof increments the shared page epoch",
    "invalidatePages",
    "update",
    undefined,
    continuity,
  ],
  ["capture the original consumer dependency after source preparation", "readTranscript", "call"],
  ["keep the original input ticket pinned for the read", "readTranscript", "call"],
  ["load passes the original reader and dependency to the parser", "readTranscript", "call"],
  ["retention keeps the original dependency", "readTranscriptPage", "binding"],
  ["fresh reads retain each completed fingerprint segment", "readExactAsync", "call"],
  ["ordinary reads carry the bound physical callback", "readExactAsync", "call", "awaited"],
  ["whole-window evidence does not claim a physical read", "readExactAsync", "call"],
  ["fingerprint marks each yielded range for observation", "fingerprint", "yield"],
  ["first page fingerprints the descriptor's length", "readPage", "call"],
  ["validation fingerprints the original EOF", "validate", "call"],
  ["bind the actual source and epoch", "capturePageDependency", "binding"],
  ["send physical bytes to their original page and reader", "capturePageDependency", "call"],
  ["version event targets the previous file version", "capturePageDependency", "call"],
  ["discard only matching in-flight version", "invalidateSnapshotVersion", "guard"],
  [
    "page dependency requires its original source, epoch, and bytes",
    "pageDependencyCurrent",
    "return-shape",
  ],
  ["retention page comes from the dependency", "observePageWindow", "binding"],
  ["compare all retained windows of the original page", "observePageBytes", "loop-source"],
  [
    "compare the actual window against the original epoch",
    "observePageBytes",
    "call",
    "original-window-condition",
  ],
  ["native window forwards the original reader's bytes", "readTranscriptPage", "call"],
  [
    "append head probe observes with the original observer and baseline",
    "select",
    "call",
    undefined,
    log,
  ],
  [
    "append tail probe observes with the original observer and baseline",
    "select",
    "call",
    undefined,
    log,
  ],
  ["changed append bytes notify the original source observer", "select", "call", undefined, log],
  ["append comparison binds the matching old block and bytes", "select", "binding", undefined, log],
  [
    "append disproof advances its original reader epoch",
    "observeContentConflict",
    "call",
    undefined,
    continuity,
  ],
  ["physical overlap advances only the original epoch", "observePageBytes", "call"],
  ["full prefix conflict advances only the original epoch", "readTranscript", "call"],
  ["invalidate the original reader's epoch", "invalidatePageGeneration", "call", "condition"],
  ["drop only tickets of the rejected page", "retirePageGeneration", "guard"],
  ["drop only cache entries of the rejected page", "retirePageGeneration", "guard"],
  ["input ticket stays on its original page generation", "readTranscript", "guard"],
  ["final check includes the original input ticket", "assertCursorCurrent", "guard"],
  ["last check", "readTranscript", "call"],
  ["body and next-ticket handoff", "readTranscript", "call"],
  ["only path publishing cursor", "publishPage", "call"],
  [
    "background page version incorporates original source and epoch",
    "readBackgroundPage",
    "binding",
  ],
  ["coalesced waiter awaits the original producer", "readBackgroundPage", "await"],
  ["advance foreground LRU only for unpinned tickets", "reservePageBytes", "binding"],
  ["use total available capacity for all reads", "reservePageBytes", "binding"],
  ["watch invalidation of this captured page generation", "capturePageDependency", "call"],
  ["reserve evicts an idle cached page only", "reservePageBytes", "guard"],
  [
    "reserve observes foreground authority before evicting tickets",
    "reservePageBytes",
    "foreground-guard",
  ],
  ["original direct byte range", "readExactAsync", "call", "awaited"],
  ["fresh cache comparison is bound before the original read", "readExactAsync", "binding"],
  ["fresh cache comparison observes only the completed segment", "readExactAsync", "call"],
  ["only actual bytes reach the physical observer", "readBytes", "call", undefined, log],
  ["new cache discard uses the checked descriptor bytes", "acquire", "call", undefined, log],
  ["original log version still owns cache discard", "acquire", "guard", undefined, log],
  ["fallback physical block read keeps its observer", "block", "guard", undefined, log],
  ["old block identity cannot be refilled after discard", "block", "guard", undefined, log],
  ["register original dependency as version consumer", "capturePageDependency", "call"],
  ["first page binds its original empty snapshot", "readPage", "call"],
  ["continuation binds the original ticket snapshot", "readPage", "call"],
  ["original observed snapshot flows into the dependency", "readTranscriptPage", "binding-edge"],
  ["initial page metadata belongs to its actual descriptor", "readTranscriptPage", "guard"],
  ["retained fragment is copied before lasting storage", "observePageWindow", "binding"],
  ["source scope comes from the original reader", "capturePageDependency", "binding"],
  ["active generation is looked up only in that source scope", "capturePageDependency", "call"],
  [
    "generation selection compares the original reader epoch",
    "capturePageDependency",
    "generation-guard",
  ],
  ["replacement generation keeps the original scope and epoch", "capturePageDependency", "binding"],
  ["first validation checks the original signature before scanning", "readPage", "call"],
  ["final validation checks the same snapshot after scanning", "readPage", "call"],
  ["comparison records the actual returned window", "observePageWindow", "call"],
  ["physical fragment checks the original page before preservation", "observePageWindow", "guard"],
  ["only fingerprints can request window retention", "readExactAsync", "binding"],
  [
    "failed comparison-window copy releases its reservation",
    "observePageWindow",
    "capacity-rollback",
  ],
  [
    "cached mismatch denies this version without advancing the page epoch",
    "observePageWindow",
    "version-rejection",
  ],
  [
    "version rejection compares the exact original snapshot",
    "invalidateSnapshotVersion",
    "binding",
  ],
  ["version mismatch rejects matching active consumers", "invalidateSnapshotVersion", "guard"],
  ["temporary cache-hit reference retains the original producer", "readBackgroundPage", "binding"],
  ["temporary coalesced reference retains the original producer", "readBackgroundPage", "binding"],
  ["handoff releases the original producer reference", "readTranscript", "call", "finally"],
  ["release reader state after handoff", "readTranscript", "call", "finally"],
  ["unpin the original ticket after handoff", "readTranscript", "call", "finally"],
  ["bind the descriptor's original physical observer", "acquire", "call", undefined, log],
  [
    "preserve the original page observer without a fingerprint callback",
    "acquire",
    "binding",
    undefined,
    log,
  ],
  ["opening evidence arrives before direct page comparison", "acquire", "call", undefined, log],
  ["compare exactly the bytes read from the direct descriptor", "acquire", "call", undefined, log],
  ["ordinary physical bytes go to the bound page observer", "acquire", "call", undefined, log],
  ["append probes go to the bound page observer", "select", "call", undefined, log],
];

const rawText = (text) => text.replace(/\s+/gu, " ").trim();
const compact = (text) => text.replace(/\s+/gu, "").replace(/,([)}\]])/gu, "$1");
const nameOf = (node) => node?.name ?? node?.value;
const ownerOf = (node) =>
  node.type === "MethodDefinition"
    ? nameOf(node.key)
    : node.type === "FunctionDeclaration"
      ? node.id?.name
      : undefined;
const functionScope = (ancestors) =>
  ancestors.findLast(({ type }) =>
    ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(type),
  )?.start;

const windowComparisonLoop = (node) =>
  node.type === "ForOfStatement" &&
  !node.await &&
  node.left.type === "VariableDeclaration" &&
  node.left.kind === "const" &&
  node.left.declarations.length === 1 &&
  node.left.declarations[0].id.type === "Identifier" &&
  node.left.declarations[0].id.name === "previous";

const originalWindowCollection = (loop) => {
  if (!windowComparisonLoop(loop)) return false;
  const right = unwrap(loop.right);
  return (
    right.type === "MemberExpression" &&
    !right.computed &&
    right.object.type === "Identifier" &&
    right.object.name === "page" &&
    right.property.name === "windows"
  );
};

const handoffs = new Set([
  "bindHistoryDelivery",
  "carryHistoryDelivery",
  "requireHistoryDelivery",
  "historyDeliveryCurrent",
]);

// The shared page epoch compares windows without transferring a reader's eligibility
// after expiry. These names belonged to the retired per-ticket exception.
const retiredPageWitnessNames = new Set([
  "comparePageWitness",
  "hasPageWitness",
  "retainPageWitness",
  "releaseIdlePageWitness",
  "releasePageWitness",
  "sharedWitnessOwner",
  "joinedReaders",
]);

const site = (stage, file, method, expression, find, kind = "call") => ({
  stage,
  file,
  method,
  kind,
  expression: kind === "call" ? rawText(expression) : compact(expression),
  find,
});

// Independently required data edges at each projection and durable/visible sink.
// Captured checks come from the original page, including cloned cache hits.
const projectionPorts = [
  site(
    "managed duration projection",
    turnMeta,
    "withTurnEnds",
    "carryHistoryDelivery(page",
    "prefix",
  ),
  site(
    "managed overlay with a real page",
    projection,
    "projectClaudeManagedHistory",
    "carryHistoryDelivery(history, { ...history, events })",
  ),
  site(
    "managed overlay with first-turn items",
    projection,
    "projectClaudeManagedHistory",
    "carryHistoryDelivery(history, {",
    "prefix",
  ),
  site(
    "stream history projection",
    snapshot,
    "snapshotHistoryFromNativePage",
    "carryHistoryDelivery(original, {",
    "prefix",
  ),
  site("uncached stream delivery", snapshot, "read", "requireHistoryDelivery(await load())"),
  site(
    "cache hit requires original proof",
    snapshot,
    "read",
    "historyDeliveryCurrent(cached.value)",
    "condition",
  ),
  site(
    "cache hit preserves original proof",
    snapshot,
    "read",
    "carryHistoryDelivery(cached.value, structuredClone(cached.value))",
  ),
  site("version re-read to delivery", snapshot, "read", "requireHistoryDelivery(value)"),
  site(
    "cache clone preserves original proof",
    snapshot,
    "read",
    "carryHistoryDelivery(value, structuredClone(value))",
  ),
  site(
    "index owner retains proof across live projection",
    owner,
    "request",
    "carryHistoryDelivery(history, {",
    "prefix",
  ),
  site("indexed Claude route", owner, "readIndexedClaudeEvents", "requireHistoryDelivery(result)"),
  site("history RPC wrapper", errors, "readSessionHistory", "requireHistoryDelivery(await read())"),
  site("stream seed after scoped read", stream, "subscribe", "requireHistoryDelivery(snapshot)"),
  site(
    "stream poll before projection and notification",
    stream,
    "pollSource",
    "requireHistoryDelivery(read)",
  ),
];

const lineagePorts = [
  site(
    "retiring a source notifies its original page generations",
    continuity,
    "retire",
    "notifyPageInvalidations(lineage)",
  ),
  site(
    "advancing an epoch notifies its original page generations",
    continuity,
    "invalidatePages",
    "notifyPageInvalidations(this.#lineage)",
  ),
  site(
    "notification forwards to each original page consumer",
    continuity,
    "notifyPageInvalidations",
    "listeners?.forEach((listener) => listener(previous))",
  ),
];

const upperCachePorts = [
  site("initial stream version sample", snapshot, "read", "readVersion()", "awaited"),
  site("last stream version sample", snapshot, "read", "readVersion()", "awaited"),
  site("upper cache hit refreshes LRU", snapshot, "read", "this.#entries.set(sessionId, cached)"),
  site(
    "upper cache refill follows original proof",
    snapshot,
    "read",
    "this.#entries.set(sessionId, { version: before, value: carryHistoryDelivery(value, structuredClone(value)), bytes, imageIds: [...imageIds], })",
  ),
];

const pagingCalls = new Set([
  "activeCursor",
  "assertCursorCurrent",
  "bindHistoryDelivery",
  "bytesCurrent",
  "canCache",
  "capturePageDependency",
  "compareCachedRead",
  "evictableCursorBytes",
  "compareCache",
  "check",
  "close",
  "outsideWindow",
  "dropPageGeneration",
  "evictCachedPage",
  "expireLater",
  "fingerprint",
  "fits",
  "forgetCursor",
  "invalidateBytes",
  "invalidatePageGeneration",
  "invalidatePages",
  "invalidateSnapshotVersion",
  "observeOpeningBytes",
  "observePageWindow",
  "observePageBytes",
  "watchPageBytes",
  "stopObservingBytes",
  "observeRead",
  "observeWindow",
  "openSessionLog",
  "onPageInvalidated",
  "pageDependencyCurrent",
  "pageHandoff",
  "pagesCurrent",
  "pathStat",
  "pinCursor",
  "pruneCursors",
  "publish",
  "publishPage",
  "cachePage",
  "readExactAsync",
  "readPage",
  "readTranscriptPage",
  "releasePageReader",
  "releaseCursor",
  "reservePageBytes",
  "retirePageGeneration",
  "retainCursor",
  "stopWatching",
  "unpinCursor",
  "usable",
  "validate",
  "fitsCursor",
  "verify",
  "bindSnapshot",
  "holdWindow",
  "retainPageEvidence",
  "releasePageEvidence",
  "releaseSource",
  "releaseEvidence",
  "releaseShared",
  "windowsConflict",
]);
const pagingCollections = new Set([
  "this.#states",
  "this.#livePages",
  "this.#liveReads",
  "this.#pageGenerations",
  "page.windows",
  "page.dependencies",
  "dependency.windows",
  "this.#retiredCursors",
]);
const mutations = new Set(["set", "delete", "clear", "add"]);
const pageSite = (stage, method, expression, find, kind) =>
  site(stage, paging, method, expression, find, kind);

const pagingPorts = [
  [
    "sync parser for independent source types",
    "read",
    "this.#readPage( file, cursor, limit, format, context, retain, imageScope, imageScanBudget, false, undefined, input, )",
  ],
  [
    "time-only conflict evicts same-version cache entries",
    "invalidateSnapshotVersion",
    "this.#evictCachedPage(key)",
  ],
  ["sync paging for independent source types", "read", "this.#publishPage(candidate)"],
  ["sync reading pins the original ticket", "read", "this.#pinCursor(cursor)"],
  [
    "sync reading checks the original ticket at handoff",
    "read",
    "this.#assertCursorCurrent(generation, cursor, input)",
  ],
  [
    "sync reading releases the original ticket",
    "read",
    "this.#unpinCursor(cursor, input)",
    "finally",
  ],
  ["the pinned ticket comes from the active lookup", "pinCursor", "this.#activeCursor(key)"],
  [
    "keep the original input ticket pinned for the read",
    "readTranscript",
    "this.#pinCursor(cursor)",
  ],
  ["source observer reaches descriptor", "readTranscript", "openSessionLog(file, read)"],
  [
    "capture the original consumer dependency after source preparation",
    "readTranscript",
    "this.#capturePageDependency( read, fd.bytesCurrent, cursor === null ? fd.opened : undefined, )",
  ],
  [
    "load passes the original reader and dependency to the parser",
    "readTranscript",
    "this.#readTranscriptPage( fd, file, cursor, limit, format, pagingContext, retain, imageScope, imageScanBudget, prepared?.source, read, dependency, input, )",
  ],
  [
    "full prefix conflict advances only the original epoch",
    "readTranscript",
    "this.#invalidatePageGeneration(dependency, fd.invalidateBytes)",
  ],
  [
    "version mismatch only revokes the observed version",
    "readTranscript",
    "this.#invalidateSnapshotVersion(dependency.page, error.snapshot)",
  ],
  ["failed read retains path observation", "readTranscript", "fd.pathStat()"],
  [
    "read stays on its original proof",
    "readTranscript",
    "this.claudeBlocks.verify(read, fd, prepared?.witness)",
    "awaited",
  ],
  ["first reader verifies through its captured reader", "readTranscript", "verify()", "awaited"],
  [
    "release outdated descriptor before preparing a new source",
    "readTranscript",
    "fd.close()",
    "awaited",
  ],
  [
    "reopened descriptor still belongs to the new source",
    "readTranscript",
    "fd.bytesCurrent()",
    "condition",
  ],
  ["actual descriptor release", "readTranscript", "fd.close()", "awaited"],
  [
    "bind selected producers and input to last check",
    "readTranscript",
    "this.#pageHandoff( generation, read, delivery.proof, dependency, delivery.dependency, cursor, input, )",
  ],
  ["last check", "readTranscript", "check()"],
  [
    "publication consumes original source proof",
    "readTranscript",
    "read.publish(delivery.proof)",
    "condition",
  ],
  [
    "body and next-ticket handoff",
    "readTranscript",
    "this.#publishPage(delivery.candidate, dependency)",
  ],
  [
    "refill requires eligible original source proof",
    "readTranscript",
    "read.canCache(delivery.proof)",
    "condition",
  ],
  [
    "background refill",
    "readTranscript",
    "this.#cachePage(delivery.cache, page, delivery.dependency)",
  ],
  ["upper owner receives original check", "readTranscript", "bindHistoryDelivery(page, check)"],
  [
    "release reader state after handoff",
    "readTranscript",
    "this.#releasePageReader(dependency)",
    "finally",
  ],
  [
    "unpin the original ticket after handoff",
    "readTranscript",
    "this.#unpinCursor(cursor, input)",
    "finally",
  ],
  [
    "cached producer proof",
    "readBackgroundPage",
    "this.#pageDependencyCurrent(cached.dependency)",
    "condition",
  ],
  ["cached reader verifies before delivery", "readBackgroundPage", "verify()", "awaited"],
  [
    "coalescing only current producer",
    "readBackgroundPage",
    "this.#pageDependencyCurrent(active.dependency)",
    "condition",
  ],
  [
    "coalesced flight carries original producer",
    "readBackgroundPage",
    "flight = { pending: loading, dependency }",
    undefined,
    "binding",
  ],
  [
    "cached hit retains its page evidence",
    "readBackgroundPage",
    "this.#retainPageEvidence(cached.dependency)",
  ],
  [
    "coalesced waiter retains its page evidence",
    "readBackgroundPage",
    "this.#retainPageEvidence(active.dependency)",
  ],
  ["cached failure releases its temporary producer", "readBackgroundPage", "releaseShared?.()"],
  ["coalesced failure releases its temporary producer", "readBackgroundPage", "releaseShared?.()"],
  ["refill retains the original producer", "cachePage", "this.#retainPageEvidence(dependency)"],
  [
    "handoff releases the original producer reference",
    "readTranscript",
    "delivery?.releaseShared?.()",
    "finally",
  ],
  ["coalesced producer installed", "readBackgroundPage", "this.#liveReads.set(request, flight)"],
  ["coalesced producer retired", "readBackgroundPage", "this.#liveReads.delete(request)"],
  [
    "refill requires original producer generation",
    "cachePage",
    "this.#pageDependencyCurrent(dependency)",
    "condition",
  ],
  [
    "same owner replacement keeps the existing retention",
    "cachePage",
    "this.#livePages.delete(cache.key)",
  ],
  ["replacement releases the prior generation", "cachePage", "this.#evictCachedPage(cache.key)"],
  [
    "background page LRU",
    "cachePage",
    "this.#evictCachedPage(this.#livePages.keys().next().value!)",
  ],
  [
    "background cache entry has original dependency",
    "cachePage",
    "this.#livePages.set(cache.key, { version: cache.version, page: structuredClone(page), dependency, })",
  ],
  ["single cache removal", "evictCachedPage", "this.#livePages.delete(key)"],
  [
    "cache eviction releases the saved generation",
    "evictCachedPage",
    "this.#releasePageEvidence(owner)",
  ],
  [
    "parser receives the pinned original ticket",
    "readTranscriptPage",
    "this.#readPage( file, cursor, limit, format, context, retain, imageScope, imageScanBudget, cursor === null, blockSource, input, dependency && ((snapshot) => (dependency.snapshot = snapshot)), )",
  ],
  [
    "native window forwards the original reader's bytes",
    "readTranscriptPage",
    "this.#observePageWindow(dependency, window, physical, cursor !== null || retain)",
  ],
  [
    "native byte read keeps its context and observer",
    "readTranscriptPage",
    "readExactAsync(fd, block, read, observeWindow)",
    "awaited",
  ],
  [
    "first page fingerprints the descriptor's length",
    "readPage",
    "fingerprint(length, false, rollout)",
  ],
  [
    "validation fingerprints the original EOF",
    "validate",
    "fingerprint(snapshot.length, fresh, rollout)",
  ],
  ["first page binds its original empty snapshot", "readPage", "bindSnapshot?.(snapshot)"],
  ["continuation binds the original ticket snapshot", "readPage", "bindSnapshot?.(state.snapshot)"],
  [
    "register original dependency as version consumer",
    "capturePageDependency",
    "page.dependencies.add(dependency)",
  ],
  [
    "last dependency releases its original generation entry",
    "releasePageEvidence",
    "page.dependencies.delete(dependency)",
  ],
  [
    "capture rejects a superseded source epoch",
    "capturePageDependency",
    "read.pagesCurrent()",
    "condition",
  ],
  [
    "capture retires a prior generation only when replacing it",
    "capturePageDependency",
    "this.#retirePageGeneration(page)",
  ],
  [
    "capture installs the generation of the original reader",
    "capturePageDependency",
    "this.#pageGenerations.set(scope, current)",
  ],
  [
    "producer still holds its original epoch",
    "pageDependencyCurrent",
    "dependency.read.pagesCurrent()",
  ],
  ["producer still holds its original bytes", "pageDependencyCurrent", "dependency.bytesCurrent()"],
  [
    "consumer remains original",
    "pageHandoff",
    "this.#pageDependencyCurrent(consumer)",
    "condition",
  ],
  [
    "producer remains original",
    "pageHandoff",
    "this.#pageDependencyCurrent(producer)",
    "condition",
  ],
  [
    "input still matches its pinned record",
    "assertCursorCurrent",
    "this.#activeCursor(cursor)",
    "condition",
  ],
  ["original read still accepts the proof", "pageHandoff", "read.usable(proof)", "condition"],
  [
    "stale samples cannot publish disproof",
    "observePageWindow",
    "this.#pageDependencyCurrent(dependency)",
    "condition",
  ],
  [
    "compare the actual window against the original epoch",
    "observePageBytes",
    "windowsConflict(previous, window)",
    "original-window-condition",
  ],
  [
    "physical overlap advances only the original epoch",
    "observePageBytes",
    "read.invalidatePages()",
  ],
  [
    "aggregate windows only deny the candidate version",
    "observePageWindow",
    "windowsConflict(previous, window)",
    "original-window-condition",
  ],
  [
    "register the physical listener on the captured source epoch",
    "capturePageDependency",
    "read.watchPageBytes((position, bytes) => { this.#observePageBytes(current, read, { position, bytes }); })",
  ],
  [
    "send physical bytes to their original page and reader",
    "capturePageDependency",
    "this.#observePageBytes(current, read, { position, bytes })",
  ],
  [
    "version event targets the previous file version",
    "capturePageDependency",
    "this.#invalidateSnapshotVersion(current, { identity: identity(previous), length: Number(previous.size), modified: previous.mtimeNs, changed: previous.ctimeNs, })",
  ],
  ["remove matching in-flight version", "invalidateSnapshotVersion", "this.#liveReads.delete(key)"],
  [
    "remove this generation's physical listener",
    "dropPageGeneration",
    "page.stopObservingBytes?.()",
  ],
  ["deduplicate retained comparison windows", "observePageWindow", "outsideWindow(part, previous)"],
  [
    "reserve before storing a comparison window",
    "observePageWindow",
    "this.#reservePageBytes(bytes, foreground)",
  ],
  ["comparison records the actual returned window", "observePageWindow", "page.windows.add(part)"],
  [
    "invalidate the original reader's epoch",
    "invalidatePageGeneration",
    "dependency.read.invalidatePages()",
    "condition",
  ],
  [
    "invalidate byte reuse after advancing the epoch",
    "invalidatePageGeneration",
    "invalidateBytes()",
  ],
  [
    "reuse matching fragments only for their consumer",
    "observePageWindow",
    "this.#holdWindow(dependency, previous)",
  ],
  [
    "stored fragment belongs to the current consumer",
    "observePageWindow",
    "this.#holdWindow(dependency, part)",
  ],
  ["track one reference to the original window", "holdWindow", "dependency.windows.add(window)"],
  [
    "release last owner of exactly its window",
    "releasePageEvidence",
    "page.windows.delete(window)",
    "condition",
  ],
  ["owner drops only its own set of windows", "releasePageEvidence", "dependency.windows.clear()"],
  [
    "ticket retains its producer's comparison evidence",
    "publishPage",
    "this.#retainPageEvidence(dependency)",
  ],
  ["ticket release includes source retention", "publishPage", "releaseSource?.()"],
  ["ticket release includes fragment retention", "publishPage", "releaseEvidence?.()"],
  ["remove old-generation tickets", "retirePageGeneration", "this.#forgetCursor(key)"],
  ["remove old-generation cache entries", "retirePageGeneration", "this.#evictCachedPage(key)"],
  ["drop only the disproved generation", "retirePageGeneration", "this.#dropPageGeneration(page)"],
  [
    "time-only conflict forgets its own ticket",
    "invalidateSnapshotVersion",
    "this.#forgetCursor(key)",
  ],
  [
    "last reader releases unused generation",
    "releasePageReader",
    "this.#releasePageEvidence(dependency)",
  ],
  [
    "last owner releases unused generation",
    "releasePageEvidence",
    "this.#dropPageGeneration(page)",
  ],
  [
    "generation removal accesses the captured scope",
    "dropPageGeneration",
    "this.#pageGenerations.delete(page.scope)",
  ],

  ["unpin tests original ticket expiration", "unpinCursor", "this.#activeCursor(key)"],
  ["an expired lookup retires its original ticket", "activeCursor", "this.#forgetCursor(key)"],
  ["pruning retires all expired tickets", "pruneCursors", "this.#forgetCursor(key)"],
  ["original ticket removal", "forgetCursor", "this.#states.delete(key)"],
  [
    "in-use ticket remains charged after losing eligibility",
    "forgetCursor",
    "this.#retiredCursors.add(record)",
  ],
  ["idle ticket releases its charge", "forgetCursor", "this.#releaseCursor(record)"],
  [
    "last unpin releases only the same retired ticket",
    "unpinCursor",
    "this.#retiredCursors.delete(record)",
    "condition",
  ],
  ["last unpin releases its charge", "unpinCursor", "this.#releaseCursor(record)"],
  ["original ticket releases its recorded generation", "releaseCursor", "record.release?.()"],
  [
    "reservation prunes before reclaiming LRU",
    "reservePageBytes",
    "this.#pruneCursors(performance.now())",
  ],
  ["cache reclamation follows LRU", "reservePageBytes", "this.#evictCachedPage(key)"],
  [
    "foreground reclamation releases an eligible old ticket",
    "reservePageBytes",
    "this.#forgetCursor(key)",
  ],
  ["cache reclaim exits when reservation fits", "reservePageBytes", "fits()", "condition"],
  ["ticket reclaim exits when reservation fits", "reservePageBytes", "fits()", "condition"],
  [
    "reservation fails if protected storage still fills its budget",
    "reservePageBytes",
    "fits()",
    "condition",
  ],
  [
    "reserve capacity before ticket publication",
    "publishPage",
    "this.#reservePageBytes(size, true, true)",
  ],
  [
    "only path publishing cursor",
    "publishPage",
    "this.#states.set(next, { created: performance.now(), lastUsed: ++this.#cursorAccess, state, size, pins: 0, dependency, release: dependency && (() => { releaseSource?.(); releaseEvidence?.(); }), })",
  ],
  [
    "retained ticket holds the original source reader",
    "publishPage",
    "dependency?.read.retainCursor()",
  ],
  ["ticket publication schedules expiry", "publishPage", "this.#expireLater()"],
  ["expiry prunes through the shared capacity lifecycle", "expireLater", "this.#pruneCursors(now)"],
  ["expiry reschedules while tickets remain", "expireLater", "this.#expireLater()"],
  ["clear releases all recorded tickets", "clear", "this.#forgetCursor(key)"],
  ["clear invalidates cached pages", "clear", "this.#evictCachedPage(key)"],
  ["clear releases all page generation evidence", "clear", "this.#dropPageGeneration(page)"],
  [
    "retention closure releases the exact producer",
    "retainPageEvidence",
    "this.#releasePageEvidence(dependency)",
  ],
  [
    "active generation is looked up only in that source scope",
    "capturePageDependency",
    "this.#pageGenerations.get(scope)",
  ],
  [
    "first validation checks the original signature before scanning",
    "readPage",
    "this.#validate(file, format, imageScope, state, rollout)",
  ],
  [
    "final validation checks the same snapshot after scanning",
    "readPage",
    "this.#validate(file, format, imageScope, state, rollout)",
  ],
  [
    "verify reclaimable space before evicting tickets",
    "reservePageBytes",
    "fits(this.#evictableCursorBytes(candidates.map(([, record]) => record)), candidates.length)",
    "condition",
  ],
  [
    "only idle dependencies enter the reclaimable estimate",
    "reservePageBytes",
    "this.#evictableCursorBytes(candidates.map(([, record]) => record))",
  ],
  ["foreground demand triggers shared LRU", "reservePageBytes", "fits()", "condition"],
  [
    "watch invalidation of this captured page generation",
    "capturePageDependency",
    "read.onPageInvalidated((previous) => { if (!previous) this.#retirePageGeneration(current); else this.#invalidateSnapshotVersion(current, { identity: identity(previous), length: Number(previous.size), modified: previous.mtimeNs, changed: previous.ctimeNs, }); })",
  ],
  [
    "retire the originally captured page generation",
    "capturePageDependency",
    "this.#retirePageGeneration(current)",
  ],
  [
    "forget the original in-flight generation",
    "retirePageGeneration",
    "this.#liveReads.delete(key)",
  ],
  ["unbind the original page listener", "dropPageGeneration", "page.stopWatching?.()"],
  [
    "final check consumes the original input ticket",
    "pageHandoff",
    "this.#assertCursorCurrent(generation, cursor, input)",
  ],
  ["clear invalidates coalescing", "clear", "this.#liveReads.clear()"],
  [
    "descriptor sample for the page parser",
    "readTranscriptPage",
    "fd.stat({ bigint: true })",
    "awaited",
  ],
  [
    "descriptor sample for background cache lookup",
    "readBackgroundPage",
    "fd.stat({ bigint: true })",
    "awaited",
  ],
  [
    "descriptor sample before background cache refill",
    "readBackgroundPage",
    "fd.stat({ bigint: true })",
    "awaited",
  ],
  [
    "fresh compare captures independently of current cache",
    "readExactAsync",
    "fd.compareCachedRead()",
  ],
  [
    "fresh cache comparison observes only the completed segment",
    "readExactAsync",
    "compareCache?.(position + filled - bytesRead, buffer.subarray(filled - bytesRead, filled))",
  ],
  [
    "original direct byte range",
    "readExactAsync",
    "fd.readCurrent( buffer, filled, count - filled, position + filled, position === 0 ? (bytesRead) => read?.observeOpeningBytes(position, buffer.subarray(0, filled + bytesRead)) : undefined, )",
    "awaited",
  ],
  [
    "ordinary reads carry the bound physical callback",
    "readExactAsync",
    "fd.read(buffer, filled, count - filled, position + filled, observeRead)",
    "awaited",
  ],
  [
    "physical observer receives original position and bytes",
    "readExactAsync",
    "observeWindow({ position, bytes }, true)",
  ],
  [
    "fresh reads preserve first-row physical observation",
    "readExactAsync",
    "read?.observeOpeningBytes(position, buffer.subarray(0, filled + bytesRead))",
  ],
  [
    "fresh reads retain each completed fingerprint segment",
    "readExactAsync",
    "observeRead?.(position + filled - bytesRead, buffer.subarray(filled - bytesRead, filled))",
  ],
  [
    "whole-window evidence does not claim a physical read",
    "readExactAsync",
    "observeWindow?.({ position, bytes: buffer }, false)",
  ],
].map(([stage, method, expression, find, kind]) => pageSite(stage, method, expression, find, kind));

const pageBindings = new Map([
  ["readExactAsync", new Set(["observeRead", "compareCache"])],
  ["readTranscript", new Set(["publishedVersion"])],
  ["reservePageBytes", new Set(["fits", "candidates"])],
  ["readTranscriptPage", new Set(["observeWindow"])],
  ["readBackgroundPage", new Set(["version", "flight", "releaseShared"])],
  ["capturePageDependency", new Set(["scope", "page", "dependency", "current"])],
  ["invalidateSnapshotVersion", new Set(["matches"])],
]);
const logPorts = [
  site(
    "append head probe observes with the original observer and baseline",
    log,
    "select",
    "readBytes(fd, first.position, first.bytes.length, observer, compareProbe(first))",
  ),
  site(
    "append tail probe observes with the original observer and baseline",
    log,
    "select",
    "readBytes(fd, last.position, last.bytes.length, observer, compareProbe(last))",
  ),
  site(
    "changed append bytes notify the original source observer",
    log,
    "select",
    "observer?.observeContentConflict?.()",
  ),
  site(
    "append comparison binds the matching old block and bytes",
    log,
    "select",
    "compareProbe = (expected: Block): ObserveLogRead => (position, bytes)  => { observePageBytes?.(position, bytes); const offset = position - expected.position; if (!bytes.equals(expected.bytes.subarray(offset, offset + bytes.length))) observer?.observeContentConflict?.(); }",
    undefined,
    "binding",
  ),

  site(
    "fresh physical range uses its original descriptor",
    log,
    "acquire",
    "fd.read(buffer, offset, length, position)",
  ),
  site(
    "record cache version before fresh read",
    log,
    "acquire",
    "compared = this.#version",
    undefined,
    "binding",
  ),
  site(
    "original log version still owns cache discard",
    log,
    "acquire",
    "if (compared && this.#version === compared) this.#discardDisprovedBlocks(compared, position, bytes);",
    undefined,
    "guard",
  ),
  site(
    "new cache discard uses the checked descriptor bytes",
    log,
    "acquire",
    "this.#discardDisprovedBlocks(compared, position, bytes)",
  ),
  site(
    "fallback physical block read keeps its observer",
    log,
    "block",
    "if (version.discardedBlocks.has(key)) return readBytes(fd, position, length, observer, observeRead);",
    undefined,
    "guard",
  ),
  site(
    "old block identity cannot be refilled after discard",
    log,
    "block",
    "if (this.cached && !version.discardedBlocks.has(key)) { version.blocks.delete(key); if (version.blocks.size >= MAX_LOG_BLOCKS) version.blocks.delete(version.blocks.keys().next().value!); version.blocks.set(key, { position, bytes }); }",
    undefined,
    "guard",
  ),
  site(
    "discard marks the original block before removing it",
    log,
    "discardDisprovedBlocks",
    "version.discardedBlocks.add(key)",
  ),
  site(
    "discard removes only the disproved block",
    log,
    "discardDisprovedBlocks",
    "version.blocks.delete(key)",
  ),
  site("byte lease captures original epoch", log, "acquire", "captureByteUse(this.#epochs)"),
  site("byte reuse binds the original version", log, "acquire", "byteUse.reuse(version.reuse)"),
  site(
    "bind the descriptor's original physical observer",
    log,
    "acquire",
    "observer?.capturePageByteObserver?.()",
  ),
  site(
    "preserve the original page observer without a fingerprint callback",
    log,
    "acquire",
    `observePhysical =
      observeRead && observePageBytes
        ? (position: number, bytes: Buffer) => {
            observePageBytes(position, bytes);
            observeRead(position, bytes);
          }
        : (observePageBytes ?? observeRead)`,
    undefined,
    "binding",
  ),
  site(
    "ordinary physical bytes go to the bound page observer",
    log,
    "acquire",
    "observePageBytes(position, bytes)",
  ),
  site(
    "fingerprint retention sees the same physical bytes",
    log,
    "acquire",
    "observeRead(position, bytes)",
  ),
  site(
    "opening evidence arrives before direct page comparison",
    log,
    "acquire",
    "observeOpening?.(result.bytesRead)",
  ),
  site(
    "compare exactly the bytes read from the direct descriptor",
    log,
    "acquire",
    "observePageBytes?.(position, buffer.subarray(offset, offset + result.bytesRead))",
  ),
  site(
    "append probes go to the bound page observer",
    log,
    "select",
    "observePageBytes?.(position, bytes)",
  ),
  site(
    "descriptor block receives its physical observer",
    log,
    "acquire",
    "this.#block( fd, version, at, count, observer, () => byteUse.reuse(version.reuse), observePhysical, )",
    "awaited",
  ),
  site(
    "native descriptor provides observed physical bytes",
    log,
    "readBytes",
    "fd.read(bytes, filled, length - filled, position + filled)",
    "awaited",
  ),
  site(
    "only actual bytes reach the physical observer",
    log,
    "readBytes",
    "observeRead?.(position + start, bytes.subarray(start, filled))",
  ),
  site(
    "append version copies bounded prior bytes",
    log,
    "select",
    "version.blocks.set(key, block)",
  ),
  site("cache hit records reuse", log, "block", "reuse()"),
  site("coalesced bytes record reuse", log, "block", "reuse()"),
  site("partial block records reuse", log, "block", "reuse()"),
  site(
    "block refill holds original byte epoch",
    log,
    "block",
    "version.blocks.set(key, { position, bytes })",
    "byte-refill",
  ),
];

const bindingGuards = [
  pageSite(
    "active generation binding preserves its lookup result",
    "capturePageDependency",
    "page = this.#pageGenerations.get(scope)",
    undefined,
    "binding",
  ),
  pageSite(
    "source scope comes from the original reader",
    "capturePageDependency",
    "scope = read.scope",
    undefined,
    "binding",
  ),
  pageSite(
    "generation selection compares the original reader epoch",
    "capturePageDependency",
    "!page || page.version !== read.pageVersion",
    undefined,
    "generation-guard",
  ),
  pageSite(
    "replacement generation keeps the original scope and epoch",
    "capturePageDependency",
    "current: PageGeneration = { scope, version: read.pageVersion, windows: new Set(), dependencies: new Set(), }",
    undefined,
    "binding",
  ),
  pageSite(
    "bind the selected generation to this read",
    "capturePageDependency",
    "page = current",
    undefined,
    "epoch-binding",
  ),
  pageSite(
    "use total available capacity for all reads",
    "reservePageBytes",
    "fits = (freedBytes = 0, freedStates = 0) => this.#cursorBytes + this.#pageBytes + bytes - freedBytes <= MAX_CACHE_BYTES && (!cursor || this.#states.size + this.#retiredCursors.size - freedStates < MAX_STATES)",
    undefined,
    "binding",
  ),
  pageSite(
    "pin advances only the original record clock",
    "pinCursor",
    "record.lastUsed = ++this.#cursorAccess",
    undefined,
    "clock-update",
  ),
  pageSite(
    "initial page metadata belongs to its actual descriptor",
    "readTranscriptPage",
    "if (blockSource && !next.done) next = page.next(fd.opened);",
    undefined,
    "guard",
  ),
  pageSite(
    "original observed snapshot flows into the dependency",
    "readTranscriptPage",
    "dependency.snapshot = snapshot",
    undefined,
    "binding-edge",
  ),
  pageSite(
    "prior publication is checked before preparing the source",
    "readTranscript",
    "publishedVersion = read?.hasPublishedVersion(fd.opened)",
    undefined,
    "binding",
  ),
  pageSite(
    "retained fragment is copied before lasting storage",
    "observePageWindow",
    "saved = uncovered.map((part) => ({ position: part.position, bytes: Buffer.from(part.bytes), holders: 0 }))",
    undefined,
    "binding",
  ),

  pageSite(
    "failed comparison-window copy releases its reservation",
    "observePageWindow",
    "this.#pageBytes -= bytes",
    undefined,
    "capacity-rollback",
  ),
  pageSite(
    "physical fragment checks the original page before preservation",
    "observePageWindow",
    "if (!this.#pageDependencyCurrent(dependency) || !window.bytes.length) return;",
    undefined,
    "guard",
  ),
  pageSite(
    "cached mismatch denies this version without advancing the page epoch",
    "observePageWindow",
    "dependency.versionRejected = true",
    undefined,
    "version-rejection",
  ),
  pageSite(
    "version rejection compares the exact original snapshot",
    "invalidateSnapshotVersion",
    "matches = (candidate?: SnapshotVersion) => candidate?.identity === snapshot.identity && candidate.length === snapshot.length && candidate.modified === snapshot.modified && candidate.changed === snapshot.changed",
    undefined,
    "binding",
  ),
  pageSite(
    "version mismatch rejects matching active consumers",
    "invalidateSnapshotVersion",
    "if (matches(dependency.snapshot)) dependency.versionRejected = true;",
    undefined,
    "guard",
  ),
  pageSite(
    "discard only matching in-flight version",
    "invalidateSnapshotVersion",
    "if (dependency?.page === page && matches(dependency.snapshot)) this.#liveReads.delete(key);",
    undefined,
    "guard",
  ),
  pageSite(
    "version mismatch rejects only its own original ticket",
    "invalidateSnapshotVersion",
    "if (dependency?.page === page && matches(state.snapshot)) this.#forgetCursor(key);",
    undefined,
    "guard",
  ),
  pageSite(
    "version mismatch evicts cache only for the same page and snapshot",
    "invalidateSnapshotVersion",
    "if (dependency?.page === page && matches(dependency.snapshot)) { dependency.versionRejected = true; this.#evictCachedPage(key); }",
    undefined,
    "guard",
  ),
  pageSite(
    "temporary cache-hit reference retains the original producer",
    "readBackgroundPage",
    "releaseShared = cached.dependency && this.#retainPageEvidence(cached.dependency)",
    undefined,
    "binding",
  ),
  pageSite(
    "temporary coalesced reference retains the original producer",
    "readBackgroundPage",
    "releaseShared = active.dependency && this.#retainPageEvidence(active.dependency)",
    undefined,
    "binding",
  ),
];
const slots = [
  ...bindingGuards,
  pageSite(
    "retention page comes from the dependency",
    "observePageWindow",
    "const { page } = dependency;",
    undefined,
    "binding",
  ),
  pageSite(
    "compare all retained windows of the original page",
    "observePageBytes",
    "for (const previous of page.windows)",
    undefined,
    "loop-source",
  ),
  pageSite(
    "fresh cache comparison is bound before the original read",
    "readExactAsync",
    "compareCache = fresh && observeRead ? fd.compareCachedRead() : undefined",
    undefined,
    "binding",
  ),
  pageSite(
    "return the same registered dependency",
    "capturePageDependency",
    "return dependency;",
    undefined,
    "return-shape",
  ),
  site(
    "advance revokes byte reuse for the original source",
    continuity,
    "invalidatePages",
    "if (this.#lineage.observed) invalidateSessionLogVersion(this.file, this.#lineage.observed);",
    undefined,
    "guard",
  ),
  site(
    "append disproof advances its original reader epoch",
    continuity,
    "observeContentConflict",
    "this.invalidatePages()",
  ),

  site(
    "page epoch requires the original source and expected epoch",
    continuity,
    "pagesCurrent",
    "return this.current() && this.#pageVersion === this.#lineage.pageVersion;",
    undefined,
    "guard",
  ),
  site(
    "only the holder of the current source epoch can invalidate it",
    continuity,
    "invalidatePages",
    "if (!this.pagesCurrent()) return false;",
    undefined,
    "guard",
  ),
  site(
    "content disproof increments the shared page epoch",
    continuity,
    "invalidatePages",
    "this.#lineage.pageVersion++",
    undefined,
    "update",
  ),
  pageSite(
    "bind the actual source and epoch",
    "capturePageDependency",
    "dependency = { read, page, bytesCurrent, windows: new Set<RetainedWindow>(), holders: 1, reading: true, opened, }",
    undefined,
    "binding",
  ),
  pageSite(
    "page dependency requires its original source, epoch, and bytes",
    "pageDependencyCurrent",
    "return (!dependency || (!dependency.versionRejected && (!dependency.opened || !dependency.read.versionRejected(dependency.opened)) && dependency.read.pagesCurrent() && dependency.bytesCurrent()));",
    undefined,
    "return-shape",
  ),
  pageSite(
    "retention keeps the original dependency",
    "readTranscriptPage",
    "observeWindow = dependency && !context.rollout ? (window: FingerprintWindow, physical: boolean) => this.#observePageWindow(dependency, window, physical, cursor !== null || retain) : undefined",
    undefined,
    "binding",
  ),
  pageSite(
    "only fingerprints can request window retention",
    "readExactAsync",
    "observeRead = fingerprint && observeWindow ? (position: number, bytes: Buffer) => observeWindow({ position, bytes }, true) : undefined",
    undefined,
    "binding",
  ),
  pageSite(
    "background page version incorporates original source and epoch",
    "readBackgroundPage",
    'version = [identity(metadata), metadata.size, metadata.mtimeNs, metadata.ctimeNs, dependency?.page.scope, dependency?.page.version,].join(":")',
    undefined,
    "binding",
  ),
  pageSite(
    "coalesced waiter awaits the original producer",
    "readBackgroundPage",
    "await active.pending",
    undefined,
    "await",
  ),
  pageSite(
    "fingerprint marks each yielded range for observation",
    "fingerprint",
    "yield { ...range, fresh, fingerprint: true }",
    undefined,
    "yield",
  ),
  pageSite(
    "drop only tickets of the rejected page",
    "retirePageGeneration",
    "if (record.dependency?.page === page) this.#forgetCursor(key);",
    undefined,
    "guard",
  ),
  pageSite(
    "drop only cache entries of the rejected page",
    "retirePageGeneration",
    "if (cached.dependency?.page === page) this.#evictCachedPage(key);",
    undefined,
    "guard",
  ),
  pageSite(
    "input ticket stays on its original page generation",
    "readTranscript",
    "if (input && input.dependency?.page !== dependency?.page) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);",
    undefined,
    "guard",
  ),
  pageSite(
    "final check includes the original input ticket",
    "assertCursorCurrent",
    "if (generation !== this.#generation || (input && this.#activeCursor(cursor) !== input)) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);",
    undefined,
    "guard",
  ),
  pageSite(
    "advance foreground LRU only for unpinned tickets",
    "reservePageBytes",
    "candidates = [...this.#states].filter(([, record]) => !record.pins)",
    undefined,
    "binding",
  ),
  pageSite(
    "final check still binds the exact page dependencies and source proof",
    "pageHandoff",
    "if (!this.#pageDependencyCurrent(consumer) || !this.#pageDependencyCurrent(producer) || (read && (!proof || !read.usable(proof)))) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);",
    undefined,
    "guard",
  ),
  pageSite(
    "reserve evicts an idle cached page only",
    "reservePageBytes",
    "if (dependency && !dependency.reading) this.#evictCachedPage(key);",
    undefined,
    "guard",
  ),
  pageSite(
    "reserve observes foreground authority before evicting tickets",
    "reservePageBytes",
    "if (foreground && !fits()) { const candidates = [...this.#states].filter(([, record]) => !record.pins); if (!fits(this.#evictableCursorBytes(candidates.map(([, record]) => record)), candidates.length)) throw new TranscriptCacheLimitError(); candidates.sort((a, b) => a[1].lastUsed - b[1].lastUsed); for (const [key] of candidates) { if (fits()) break; this.#forgetCursor(key); } }",
    undefined,
    "foreground-guard",
  ),
];
export const claudePageCaptureRegistrations = [
  ...projectionPorts,
  ...lineagePorts,
  ...upperCachePorts,
  ...pagingPorts,
  ...logPorts,
  ...slots,
];

const mustPrecede = [
  [
    "only the holder of the current source epoch can invalidate it",
    "content disproof increments the shared page epoch",
  ],
  ["keep the original input ticket pinned for the read", "source observer reaches descriptor"],
  [
    "capture the original consumer dependency after source preparation",
    "load passes the original reader and dependency to the parser",
  ],
  ["retention keeps the original dependency", "native byte read keeps its context and observer"],
  [
    "only fingerprints can request window retention",
    "ordinary reads carry the bound physical callback",
  ],
  [
    "fresh reads retain each completed fingerprint segment",
    "whole-window evidence does not claim a physical read",
  ],
  [
    "native descriptor provides observed physical bytes",
    "only actual bytes reach the physical observer",
  ],
  [
    "compare all retained windows of the original page",
    "compare the actual window against the original epoch",
  ],
  [
    "compare the actual window against the original epoch",
    "physical overlap advances only the original epoch",
  ],
  [
    "failed comparison-window copy releases its reservation",
    "comparison records the actual returned window",
  ],
  ["invalidate the original reader's epoch", "invalidate byte reuse after advancing the epoch"],
  [
    "content disproof increments the shared page epoch",
    "advancing an epoch notifies its original page generations",
  ],
  ["remove old-generation tickets", "remove old-generation cache entries"],
  ["remove old-generation cache entries", "forget the original in-flight generation"],
  ["forget the original in-flight generation", "drop only the disproved generation"],
  [
    "first page binds its original empty snapshot",
    "first page fingerprints the descriptor's length",
  ],
  ["bind the actual source and epoch", "register original dependency as version consumer"],
  ["register original dependency as version consumer", "return the same registered dependency"],
  [
    "initial page metadata belongs to its actual descriptor",
    "native byte read keeps its context and observer",
  ],
  [
    "reserve before storing a comparison window",
    "retained fragment is copied before lasting storage",
  ],
  [
    "retained fragment is copied before lasting storage",
    "comparison records the actual returned window",
  ],
  [
    "comparison records the actual returned window",
    "stored fragment belongs to the current consumer",
  ],
  ["fresh cache comparison is bound before the original read", "original direct byte range"],
  ["original direct byte range", "fresh cache comparison observes only the completed segment"],
  ["record cache version before fresh read", "original log version still owns cache discard"],
  [
    "discard marks the original block before removing it",
    "discard removes only the disproved block",
  ],
  [
    "temporary cache-hit reference retains the original producer",
    "cached reader verifies before delivery",
  ],
  [
    "temporary coalesced reference retains the original producer",
    "coalesced waiter awaits the original producer",
  ],
  [
    "source scope comes from the original reader",
    "active generation is looked up only in that source scope",
  ],
  [
    "active generation is looked up only in that source scope",
    "generation selection compares the original reader epoch",
  ],
  [
    "replacement generation keeps the original scope and epoch",
    "capture installs the generation of the original reader",
  ],
  [
    "continuation binds the original ticket snapshot",
    "first validation checks the original signature before scanning",
  ],
  [
    "first page fingerprints the descriptor's length",
    "first validation checks the original signature before scanning",
  ],
  [
    "first validation checks the original signature before scanning",
    "final validation checks the same snapshot after scanning",
  ],
  ["last check", "handoff releases the original producer reference"],
  ["reserve capacity before ticket publication", "only path publishing cursor"],
  ["reservation prunes before reclaiming LRU", "cache reclamation follows LRU"],
  ["cache reclamation follows LRU", "foreground reclamation releases an eligible old ticket"],
  [
    "release outdated descriptor before preparing a new source",
    "capture the original consumer dependency after source preparation",
  ],
  ["actual descriptor release", "bind selected producers and input to last check"],
  ["bind selected producers and input to last check", "last check"],
  ["last check", "body and next-ticket handoff"],
  ["last check", "background refill"],
  ["last check", "release reader state after handoff"],
  ["last check", "unpin the original ticket after handoff"],
  ["body and next-ticket handoff", "upper owner receives original check"],
  ["last stream version sample", "version re-read to delivery"],
  ["version re-read to delivery", "upper cache refill follows original proof"],
  [
    "opening evidence arrives before direct page comparison",
    "compare exactly the bytes read from the direct descriptor",
  ],
  [
    "ordinary physical bytes go to the bound page observer",
    "fingerprint retention sees the same physical bytes",
  ],
  [
    "preserve the original page observer without a fingerprint callback",
    "descriptor block receives its physical observer",
  ],
  [
    "append probes go to the bound page observer",
    "changed append bytes notify the original source observer",
  ],
];

const synchronousHandoffs = [
  ["last check", "body and next-ticket handoff"],
  ["last check", "background refill"],
  ["last check", "upper owner receives original check"],
];

export function readClaudePageCaptureFile(file) {
  return readFileSync(new URL(file, backend), "utf8");
}

function collect(file, source) {
  const { program, errors } = parseSync(file, source);
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  const imports = importedNames(program);
  const byScope = new WeakMap();
  const scopes = (ancestors) => [
    ...ancestors
      .filter((node) => node.type === "BlockStatement" || node.type === "Program")
      .reverse(),
  ];
  walk(program, (node, ancestors) => {
    if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier" || !node.init) return;
    const [scope] = scopes(ancestors);
    if (!scope) return;
    if (!byScope.has(scope)) byScope.set(scope, new Map());
    byScope.get(scope).set(node.id.name, node.init);
  });
  const code = (node) => rawText(source.slice(node.start, node.end));
  const resolve = (node, ancestors, seen = new Set()) => {
    node = unwrap(node);
    if (node?.type === "Identifier" && !seen.has(node.name)) {
      const local = unwrap(
        scopes(ancestors)
          .map((scope) => byScope.get(scope)?.get(node.name))
          .find(Boolean),
      );
      if (local?.type === "Identifier" || local?.type === "MemberExpression")
        return resolve(local, ancestors, new Set(seen).add(node.name));
      if (local?.type === "CallExpression" && property(local.callee) === "bind")
        return resolve(unwrap(local.callee).object, ancestors, new Set(seen).add(node.name));
    }
    return node;
  };
  const result = [];
  const suspensions = [];
  walk(program, (node, ancestors) => {
    const method = ancestors.map(ownerOf).filter(Boolean).at(-1);
    const scope = functionScope(ancestors);
    if (node.type === "AwaitExpression" || node.type === "YieldExpression")
      suspensions.push({ file, scope, start: node.start });
    const callee = node.type === "CallExpression" ? resolve(node.callee, ancestors) : undefined;
    const retiredName = ownerOf(node) ?? property(node) ?? nameOf(callee);
    if (
      file === paging &&
      (retiredPageWitnessNames.has(retiredName) ||
        (node.type === "Literal" && node.value === "compatible"))
    ) {
      result.push({
        file,
        method,
        name: retiredName ?? node.value,
        kind: "retired-witness",
        expression: code(node),
        start: node.start,
      });
      return;
    }
    const epochSlot =
      file === continuity &&
      ((method === "pagesCurrent" && node.type === "ReturnStatement" && "guard") ||
        (method === "invalidatePages" && node.type === "IfStatement" && "guard") ||
        (method === "invalidatePages" &&
          node.type === "UpdateExpression" &&
          property(node.argument) === "pageVersion" &&
          "update"));
    const binding =
      node.type === "VariableDeclarator" && pageBindings.get(method)?.has(node.id.name);
    const physicalObserverBinding =
      file === log &&
      method === "acquire" &&
      node.type === "VariableDeclarator" &&
      node.id.name === "observePhysical" &&
      ancestors.some((parent) => parent.type === "Property" && nameOf(parent.key) === "read");
    const consequent = node.type === "IfStatement" && node.consequent;
    const guardedCall = consequent && property(unwrap(consequent.expression)?.callee);
    const assignment = node.type === "AssignmentExpression" && property(node.left);
    const logGuard =
      file === log &&
      node.type === "IfStatement" &&
      ((method === "acquire" && guardedCall === "discardDisprovedBlocks") ||
        (method === "block" &&
          (code(node.test).includes("version.discardedBlocks") ||
            (node.consequent.type === "BlockStatement" &&
              code(node.test).includes("this.cached")))));
    const pageGuard =
      consequent &&
      ((method === "readTranscript" &&
        consequent.type === "ThrowStatement" &&
        code(node.test).startsWith("input &&")) ||
        (method === "observePageWindow" &&
          node.consequent.type === "ReturnStatement" &&
          (code(node.test).includes("window.bytes") || code(node.test) === "!retainWindow")) ||
        (method === "readTranscriptPage" &&
          node.consequent.type === "ExpressionStatement" &&
          unwrap(node.consequent.expression)?.type === "AssignmentExpression" &&
          code(unwrap(node.consequent.expression).left) === "next") ||
        (method === "invalidateSnapshotVersion" &&
          !ancestors.some((ancestor) => ancestor.type === "IfStatement") &&
          (guardedCall === "forgetCursor" || code(node.test).includes("matches("))));
    if (file === paging && ["observePageWindow", "observePageBytes"].includes(method)) {
      if (method === "observePageBytes" && windowComparisonLoop(node)) {
        result.push({
          file,
          method,
          kind: "loop-source",
          expression: compact(`for (${code(node.left)} of ${code(node.right)})`),
          start: node.start,
        });
        return;
      }
      if (
        node.type === "VariableDeclaration" &&
        node.declarations.some(
          ({ id }) =>
            id.type === "ObjectPattern" && id.properties.some((key) => key.key?.name === "page"),
        )
      ) {
        result.push({
          file,
          method,
          kind: "binding",
          expression: compact(code(node)),
          start: node.start,
        });
        return;
      }
    }
    const special =
      epochSlot ||
      (logGuard && "guard") ||
      (physicalObserverBinding && "binding") ||
      (file === log &&
        method === "acquire" &&
        node.type === "VariableDeclarator" &&
        node.id.name === "compared" &&
        "binding") ||
      (file === log &&
        method === "select" &&
        node.type === "VariableDeclarator" &&
        node.id.name === "compareProbe" &&
        "binding") ||
      (file === paging &&
        ((pageGuard && "guard") ||
          (method === "readTranscriptPage" && assignment === "snapshot" && "binding-edge") ||
          (method === "capturePageDependency" &&
            node.type === "AssignmentExpression" &&
            node.left.name === "page" &&
            "epoch-binding") ||
          (method === "capturePageDependency" &&
            node.type === "IfStatement" &&
            node.consequent.type === "BlockStatement" &&
            "generation-guard") ||
          (method === "pinCursor" && assignment === "lastUsed" && "clock-update") ||
          (method === "observePageWindow" &&
            ((node.type === "AssignmentExpression" && node.left.name === "saved" && "binding") ||
              (assignment === "pageBytes" &&
                ancestors.some((parent) => parent.type === "CatchClause") &&
                "capacity-rollback"))) ||
          (method === "observePageWindow" &&
            assignment === "versionRejected" &&
            "version-rejection") ||
          (method === "fingerprint" &&
            node.type === "YieldExpression" &&
            unwrap(node.argument)?.type === "ObjectExpression" &&
            "yield") ||
          (binding && "binding") ||
          (node.type === "ReturnStatement" &&
            ["capturePageDependency", "pageDependencyCurrent"].includes(method) &&
            "return-shape") ||
          (consequent &&
            (method === "reservePageBytes" && code(node.test).startsWith("foreground")
              ? "foreground-guard"
              : (((method === "retirePageGeneration" || method === "reservePageBytes") &&
                  ["forgetCursor", "evictCachedPage"].includes(guardedCall)) ||
                  (["pageHandoff", "assertCursorCurrent"].includes(method) &&
                    consequent.type === "ThrowStatement")) &&
                "guard")) ||
          (method === "readBackgroundPage" &&
            node.type === "AwaitExpression" &&
            code(node.argument) === "active.pending" &&
            "await")));
    if (special) {
      result.push({
        file,
        method,
        kind: special,
        expression: compact(code(special === "generation-guard" ? node.test : node)),
        start: node.start,
      });
      return;
    }
    if (!callee) return;
    const name =
      callee.type === "Identifier" ? (imports.get(callee.name) ?? callee.name) : property(callee);
    const receiver = callee.object ? code(resolve(callee.object, ancestors)) : undefined;
    const checksRetainedWitness =
      file === paging &&
      method === "readBackgroundPage" &&
      receiver === "this.#pendingWitnesses" &&
      name === "has";
    const physicalPageRead =
      file === paging &&
      ((receiver === "fd" && ["read", "readCurrent", "stat"].includes(name)) ||
        (callee.type === "ConditionalExpression" && code(callee).includes("fd.read")));
    const upperPort =
      file === snapshot &&
      (name === "readVersion" || (receiver === "this.#entries" && name === "set"));
    const bytePort =
      file === log &&
      (name === "captureByteUse" ||
        name === "reuse" ||
        name === "observeRead" ||
        name === "observePageBytes" ||
        name === "capturePageByteObserver" ||
        name === "observeOpening" ||
        name === "observeContentConflict" ||
        (method === "select" && name === "readBytes") ||
        (receiver === "this" && name === "block") ||
        (receiver === "fd" && name === "read") ||
        (name === "discardDisprovedBlocks" && receiver === "this") ||
        (receiver === "version.blocks" &&
          (name === "set" || (name === "delete" && method === "discardDisprovedBlocks"))) ||
        (receiver === "version.discardedBlocks" && name === "add"));
    if (
      !handoffs.has(name) &&
      !physicalPageRead &&
      !checksRetainedWitness &&
      !(
        file === continuity &&
        ((method === "observeContentConflict" && name === "invalidatePages") ||
          (["retire", "invalidatePages"].includes(method) && name === "notifyPageInvalidations") ||
          (method === "recordStat" &&
            name === "forEach" &&
            receiver === "lineage.pageInvalidations") ||
          (method === "notifyPageInvalidations" &&
            name === "forEach" &&
            receiver === "lineage.pageInvalidations"))
      ) &&
      !upperPort &&
      !bytePort &&
      !(
        file === paging &&
        (pagingCalls.has(name) ||
          (method === "releaseCursor" && receiver === "record" && name === "release") ||
          (method === "capturePageDependency" &&
            receiver === "this.#pageGenerations" &&
            name === "get") ||
          (method === "readBackgroundPage" && name === "verify") ||
          (pagingCollections.has(receiver) && mutations.has(name)))
      )
    )
      return;
    const condition = ancestors.some(
      (parent) =>
        parent.type === "IfStatement" &&
        parent.test.start <= node.start &&
        node.end <= parent.test.end,
    );
    const originalWindowCondition =
      condition && name === "windowsConflict" && ancestors.some(originalWindowCollection);
    const awaited = ancestors.at(-1)?.type === "AwaitExpression";
    const finalizer = ancestors.some(
      (parent) =>
        parent.type === "TryStatement" &&
        parent.finalizer &&
        parent.finalizer.start <= node.start &&
        node.end <= parent.finalizer.end,
    );
    const byteRefill = ancestors.some(
      (parent) =>
        parent.type === "IfStatement" &&
        code(parent.test).includes("version.reuse === this.#epochs.reuse"),
    );
    result.push({
      file,
      method,
      name,
      kind: "call",
      expression: code(node),
      condition,
      originalWindowCondition,
      awaited,
      finalizer,
      byteRefill,
      scope,
      start: node.start,
    });
  });
  return { result, suspensions };
}

export function auditClaudePageCapture({
  read = readClaudePageCaptureFile,
  expected = claudePageCaptureRegistrations,
} = {}) {
  const missingRegistrations = requiredWitnessSlots.filter(
    ([stage, method, kind, requiredPlacement, file = paging]) =>
      expected.filter(
        (entry) =>
          entry.stage === stage &&
          entry.file === file &&
          entry.method === method &&
          entry.kind === kind &&
          entry.find === requiredPlacement,
      ).length !== 1,
  );
  const collected = pageCaptureFiles.map((file) => collect(file, read(file)));
  const actual = collected.flatMap(({ result }) => result);
  const suspensions = collected.flatMap(({ suspensions }) => suspensions);
  const matched = [];
  const missing = [];
  for (const { stage, file, method, kind, expression, find } of expected) {
    const position = actual.findIndex(
      (site) =>
        site.file === file &&
        site.method === method &&
        site.kind === kind &&
        (find === "prefix"
          ? site.expression.startsWith(expression)
          : site.expression === expression) &&
        (find !== "condition" || site.condition) &&
        (find !== "original-window-condition" || site.originalWindowCondition) &&
        (find !== "awaited" || site.awaited) &&
        (find !== "finally" || site.finalizer) &&
        (find !== "byte-refill" || site.byteRefill),
    );
    if (position < 0) missing.push({ stage, file, method, expression });
    else matched.push({ stage, ...actual.splice(position, 1)[0] });
  }
  const outOfOrder = mustPrecede.filter(([first, next]) => {
    const a = matched.find(({ stage }) => stage === first);
    const b = matched.find(({ stage }) => stage === next);
    return !a || !b || a.file !== b.file || a.method !== b.method || a.start >= b.start;
  });
  for (const [first, next] of synchronousHandoffs) {
    const a = matched.find(({ stage }) => stage === first);
    const b = matched.find(({ stage }) => stage === next);
    if (
      a &&
      b &&
      (a.scope !== b.scope ||
        suspensions.some(
          ({ file, scope, start }) =>
            file === a.file && scope === a.scope && a.start < start && start < b.start,
        ))
    )
      outOfOrder.push([first, next]);
  }
  return { matched, missing, additional: actual, outOfOrder, missingRegistrations };
}
