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

const snapshot = "session-snapshot-history.ts";
const stream = "session-stream.ts";
const owner = "index.ts";
const turnMeta = "agents/claude/claude-turn-meta.ts";
const projection = "agents/claude/claude-host-state-projection.ts";
const errors = "session-history-errors.ts";

// Keep the scan roots independent of the declaration list. Removing the
// last declaration in a module still leaves its live handoff in the scan.
const pageCaptureFiles = [paging, log, snapshot, stream, owner, turnMeta, projection, errors];
const requiredWitnessSlots = [
  ["fingerprint yields the original snapshot", "fingerprint", "yield"],
  ["Claude pages collect evidence independently of input tickets", "readPage", "binding"],
  ["initial validation receives the collection decision", "readPage", "witness-call"],
  ["last validation receives the collection decision", "readPage", "witness-call"],
  ["validation fingerprints with its original witness", "validate", "witness-call"],
  ["initial fingerprint receives the opening witness", "readPage", "witness-call"],
  ["comparison receives the observed windows", "recordPrefixEvidence", "witness-call"],
  ["registered windows belong to original dependency", "readTranscript", "call"],
  ["coalesced waiter takes the original witness", "readBackgroundPage", "call"],
  ["cache hits require a retained page witness", "readBackgroundPage", "call", "condition"],
  ["cache reader takes the original witness", "readBackgroundPage", "call"],
  ["cached reader verifies after borrowing the witness", "readBackgroundPage", "call", "awaited"],
  ["cache holds its producer's witness", "cachePage", "assignment"],
  ["cache eviction releases its witness claim", "evictCachedPage", "assignment"],
  ["witness remains live while cached or borrowed", "releaseIdlePageWitness", "condition-shape"],
  ["physical window keeps original snapshot", "readExactAsync", "call"],
  ["cached-capable read passes its physical observer", "readExactAsync", "call", "awaited"],
  ["descriptor block receives its physical observer", "acquire", "call", "awaited", log],
  ["only actual bytes reach the physical observer", "readBytes", "call", undefined, log],
  ["coalesced waiter awaits the original producer", "readBackgroundPage", "await"],
  ["coalesced waiter reads the original witness", "readBackgroundPage", "binding"],
  ["coalesced waiter checks the retained witness", "readBackgroundPage", "call", "condition"],
  [
    "each consumer releases its borrowed witness after handoff",
    "readTranscript",
    "call",
    "finally",
  ],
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

const handoffs = new Set([
  "bindHistoryDelivery",
  "carryHistoryDelivery",
  "requireHistoryDelivery",
  "historyDeliveryCurrent",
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
  "bytesCurrent",
  "publish",
  "canCache",
  "capturePageDependency",
  "bindPageDependency",
  "bindSnapshot",
  "registerWitness",
  "retainPageWitness",
  "hasPageWitness",
  "releaseIdlePageWitness",
  "evictCachedPage",
  "releasePageWitness",
  "pageDependencyCurrent",
  "recordPrefixEvidence",
  "invalidateSnapshot",
  "pageHandoff",
  "publishPage",
  "cachePage",
  "observeWindow",
  "readExactAsync",
  "openSessionLog",
  "pathStat",
  "invalidateBytes",
  "invalidateReusableBytes",
  "close",
  "check",
]);
const pagingCollections = new Set(["this.#states", "this.#livePages", "this.#liveReads"]);
const mutations = new Set(["set", "delete", "clear"]);
const pageSite = (stage, method, expression, find) => site(stage, paging, method, expression, find);
const pagingPorts = [
  ["sync paging for independent source types", "read", "this.#publishPage(next.value)"],
  ["capture before opening", "readTranscript", "this.#capturePageDependency(read.scope)"],
  ["source observer reaches descriptor", "readTranscript", "openSessionLog(file, read)"],
  ["bind original snapshot", "readTranscript", "this.#bindPageDependency(dependency, snapshot)"],
  [
    "registered windows belong to original dependency",
    "readTranscript",
    "this.#registerWitness(samples, dependency.scope, dependency)",
  ],
  [
    "each consumer releases its borrowed witness after handoff",
    "readTranscript",
    "this.#releasePageWitness(dependency)",
    "finally",
  ],
  [
    "an independently verified ticket holds its own witness",
    "readTranscript",
    "this.#registerWitness(independent, read.scope)",
  ],
  [
    "full or version mismatch",
    "readTranscript",
    "this.#invalidateSnapshot(error.snapshot, read.scope, error.kind)",
  ],
  [
    "full prefix and independent pages",
    "readTranscript",
    'this.#recordPrefixEvidence(error.snapshot, read.scope, error.windows, "conflict")',
  ],
  [
    "full prefix byte invalidation",
    "readTranscript",
    "fd.invalidateBytes(error.windows !== undefined)",
  ],
  ["failed read retains path observation", "readTranscript", "fd.pathStat()"],
  ["actual descriptor release", "readTranscript", "fd.close()", "awaited"],
  [
    "bind selected producers to last check",
    "readTranscript",
    "this.#pageHandoff( generation, read, delivery.proof, dependency, delivery.dependency, )",
  ],
  ["last check", "readTranscript", "check()"],
  ["body and next-ticket handoff", "readTranscript", "this.#publishPage(delivery.candidate, read)"],
  [
    "background refill",
    "readTranscript",
    "this.#cachePage(delivery.cache, page, delivery.dependency)",
  ],
  ["upper owner receives original check", "readTranscript", "bindHistoryDelivery(page, check)"],
  ["peer observation invalidates byte reuse", "readTranscriptPage", "fd.invalidateReusableBytes()"],
  [
    "native byte observation before next awaited window",
    "readExactAsync",
    "observeWindow?.(witnessFor, { position, bytes })",
  ],
  [
    "native window forwards observed bytes",
    "readTranscriptPage",
    'this.#recordPrefixEvidence(snapshot, read.scope, [window], "observed-window")',
  ],
  [
    "native byte read keeps its context and observer",
    "readTranscriptPage",
    "readExactAsync(fd, block, read, observeWindow)",
  ],
  ["fresh snapshot before validation", "readPage", "bindSnapshot?.(snapshot, opening)"],
  ["original ticket before validation", "readPage", "bindSnapshot?.(state.snapshot)"],
  [
    "original proof windows retained before delivery",
    "readPage",
    "bindSnapshot?.(state.snapshot, firstWitness)",
  ],
  [
    "peer disproof reaches sibling dependencies",
    "recordPrefixEvidence",
    'this.#invalidateSnapshot(snapshot, blockScope, "prefix")',
  ],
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
    "cached producer proof",
    "readBackgroundPage",
    "this.#pageDependencyCurrent(cached.dependency)",
    "condition",
  ],
  [
    "cache reader shares original snapshot",
    "readBackgroundPage",
    "this.#bindPageDependency(dependency, cached.dependency.snapshot)",
  ],
  [
    "cache hits require a retained page witness",
    "readBackgroundPage",
    "this.#hasPageWitness(cached.dependency)",
    "condition",
  ],
  [
    "cache reader takes the original witness",
    "readBackgroundPage",
    "this.#retainPageWitness(dependency, cached.dependency)",
  ],
  [
    "cached reader verifies after borrowing the witness",
    "readBackgroundPage",
    "verify()",
    "awaited",
  ],
  [
    "coalescing only current producer",
    "readBackgroundPage",
    "this.#pageDependencyCurrent(active.dependency)",
    "condition",
  ],
  [
    "coalesced waiter takes the original witness",
    "readBackgroundPage",
    "this.#retainPageWitness(dependency, active.dependency)",
  ],
  [
    "coalesced waiter checks the retained witness",
    "readBackgroundPage",
    "this.#pendingWitnesses.has(witness)",
    "condition",
  ],
  [
    "coalesced waiter shares original snapshot",
    "readBackgroundPage",
    "this.#bindPageDependency(dependency, result.dependency.snapshot)",
  ],
  ["coalesced producer installed", "readBackgroundPage", "this.#liveReads.set(request, flight)"],
  ["coalesced producer retired", "readBackgroundPage", "this.#liveReads.delete(request)"],
  [
    "refill requires original byte and snapshot proof",
    "cachePage",
    "this.#pageDependencyCurrent(dependency)",
    "condition",
  ],
  ["refill replaces exact page", "cachePage", "this.#livePages.delete(cache.key)"],
  [
    "refill has the original retained window",
    "cachePage",
    "this.#hasPageWitness(dependency)",
    "condition",
  ],
  ["replacement releases the prior witness", "cachePage", "this.#evictCachedPage(cache.key)"],
  [
    "background page LRU",
    "cachePage",
    "this.#evictCachedPage(this.#livePages.keys().next().value!)",
  ],
  ["single cache removal", "evictCachedPage", "this.#livePages.delete(key)"],
  ["cache floor releases idle witnesses", "publishPage", "this.#evictCachedPage(key)"],
  [
    "cache eviction frees an unborrowed witness",
    "evictCachedPage",
    "this.#releaseIdlePageWitness(owner)",
  ],
  [
    "waiter release frees an idle witness",
    "releasePageWitness",
    "this.#releaseIdlePageWitness(owner)",
  ],
  [
    "producer release frees an idle witness",
    "releasePageWitness",
    "this.#releaseIdlePageWitness(dependency)",
  ],
  [
    "background cache entry has captured dependency",
    "cachePage",
    "this.#livePages.set(cache.key, { version: cache.version, page: structuredClone(page), dependency, })",
  ],
  ["disproof evicts cached page", "invalidateSnapshot", "this.#evictCachedPage(key)"],
  ["original ticket removal", "forgetCursor", "this.#states.delete(key)"],
  [
    "only path publishing cursor",
    "publishPage",
    "this.#states.set(next, { created: now, state, size, release: read?.retainCursor(), })",
  ],
  ["clear invalidates cached pages", "clear", "this.#evictCachedPage(key)"],
  ["clear invalidates coalescing", "clear", "this.#liveReads.clear()"],
].map(([stage, method, expression, find]) => pageSite(stage, method, expression, find));

const proofPorts = [
  pageSite(
    "existing dependency still holds its original bytes",
    "pageDependencyCurrent",
    "dependency?.bytesCurrent?.()",
  ),
  pageSite(
    "descriptor sample for the page parser",
    "readTranscriptPage",
    "fd.stat({ bigint: true })",
    "awaited",
  ),
  pageSite(
    "descriptor sample for background cache lookup",
    "readBackgroundPage",
    "fd.stat({ bigint: true })",
    "awaited",
  ),
  pageSite(
    "descriptor sample before background cache refill",
    "readBackgroundPage",
    "fd.stat({ bigint: true })",
    "awaited",
  ),
  pageSite(
    "original direct byte range",
    "readExactAsync",
    "fd.readCurrent(buffer, filled, count - filled, position + filled)",
    "awaited",
  ),
  pageSite(
    "cached-capable read passes its physical observer",
    "readExactAsync",
    "fd.read(buffer, filled, count - filled, position + filled, observeRead)",
    "awaited",
  ),
  pageSite(
    "physical window keeps original snapshot",
    "readExactAsync",
    "observeWindow(witnessFor, { position, bytes })",
  ),

  pageSite(
    "independent ticket has current physical bytes",
    "readTranscript",
    "fd.bytesCurrent()",
    "condition",
  ),
  pageSite(
    "publication keeps current physical bytes",
    "readTranscript",
    "fd.bytesCurrent()",
    "condition",
  ),
  pageSite(
    "publication consumes original source proof",
    "readTranscript",
    "read.publish(delivery.proof)",
    "condition",
  ),
  pageSite(
    "refill requires eligible original source proof",
    "readTranscript",
    "read.canCache(delivery.proof)",
    "condition",
  ),
];

const logPorts = [
  site("byte lease captures original epoch", log, "acquire", "captureByteUse(this.#epochs)"),
  site("byte reuse binds the original version", log, "acquire", "byteUse.reuse(version.reuse)"),
  site(
    "descriptor block receives its physical observer",
    log,
    "acquire",
    "this.#block( fd, version, at, count, observer, () => byteUse.reuse(version.reuse), observeRead, )",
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

const witnessSlots = [
  site(
    "cache holds its producer's witness",
    paging,
    "cachePage",
    "dependency.cachedWitness = true",
    undefined,
    "assignment",
  ),
  site(
    "cache eviction releases its witness claim",
    paging,
    "evictCachedPage",
    "owner.cachedWitness = undefined",
    undefined,
    "assignment",
  ),
  site(
    "witness remains live while cached or borrowed",
    paging,
    "releaseIdlePageWitness",
    "if (!dependency.releaseWitnessOnIdle || dependency.cachedWitness || dependency.joinedReaders) return;",
    undefined,
    "condition-shape",
  ),
  site(
    "initial fingerprint receives the opening witness",
    paging,
    "readPage",
    "fingerprint(length, false, rollout, opening)",
    undefined,
    "witness-call",
  ),
  site(
    "comparison receives the observed windows",
    paging,
    "recordPrefixEvidence",
    "comparePageWitness(witness, observedSnapshot, windows)",
    undefined,
    "witness-call",
  ),
  site(
    "coalesced waiter reads the original witness",
    paging,
    "readBackgroundPage",
    "witness = active.dependency?.witness",
    undefined,
    "binding",
  ),
  site(
    "coalesced waiter awaits the original producer",
    paging,
    "readBackgroundPage",
    "await active.pending",
    undefined,
    "await",
  ),
  site(
    "validation fingerprints with its original witness",
    paging,
    "validate",
    "fingerprint(snapshot.length, fresh, rollout, witness)",
    undefined,
    "witness-call",
  ),
  site(
    "fingerprint yields the original snapshot",
    paging,
    "fingerprint",
    "yield { ...range, fresh, witnessFor: pageWitness?.snapshot }",
    undefined,
    "yield",
  ),
  site(
    "Claude pages collect evidence independently of input tickets",
    paging,
    "readPage",
    "collectWitness = claudeBlockSource !== undefined && !rollout",
    undefined,
    "binding",
  ),
  ...["initial", "last"].map((position) =>
    site(
      `${position} validation receives the collection decision`,
      paging,
      "readPage",
      "this.#validate(file, format, imageScope, state, rollout, collectWitness)",
      undefined,
      "witness-call",
    ),
  ),
];

export const claudePageCaptureRegistrations = [
  ...projectionPorts,
  ...upperCachePorts,
  ...pagingPorts,
  ...proofPorts,
  ...logPorts,
  ...witnessSlots,
];

const mustPrecede = [
  ["capture before opening", "source observer reaches descriptor"],
  ["physical window keeps original snapshot", "cached-capable read passes its physical observer"],
  [
    "native descriptor provides observed physical bytes",
    "only actual bytes reach the physical observer",
  ],
  ["cache hits require a retained page witness", "cache reader shares original snapshot"],
  ["cache reader shares original snapshot", "cache reader takes the original witness"],
  ["cache reader takes the original witness", "cached reader verifies after borrowing the witness"],
  ["refill has the original retained window", "cache holds its producer's witness"],
  ["cache holds its producer's witness", "background cache entry has captured dependency"],
  ["cache eviction releases its witness claim", "cache eviction frees an unborrowed witness"],
  ["initial fingerprint receives the opening witness", "fresh snapshot before validation"],
  ["comparison receives the observed windows", "peer disproof reaches sibling dependencies"],
  ["last check", "each consumer releases its borrowed witness after handoff"],
  ["coalesced waiter takes the original witness", "coalesced waiter awaits the original producer"],
  ["coalesced waiter awaits the original producer", "coalesced waiter reads the original witness"],
  ["coalesced waiter reads the original witness", "coalesced waiter checks the retained witness"],
  ["coalesced waiter checks the retained witness", "coalesced waiter shares original snapshot"],
  [
    "initial validation receives the collection decision",
    "original proof windows retained before delivery",
  ],
  ["actual descriptor release", "bind selected producers to last check"],
  ["bind selected producers to last check", "last check"],
  ["last check", "body and next-ticket handoff"],
  ["last check", "background refill"],
  ["body and next-ticket handoff", "upper owner receives original check"],
  ["last stream version sample", "version re-read to delivery"],
  ["version re-read to delivery", "upper cache refill follows original proof"],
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
  walk(program, (node, ancestors) => {
    const method = ancestors.map(ownerOf).filter(Boolean).at(-1);
    const callee = node.type === "CallExpression" ? resolve(node.callee, ancestors) : undefined;
    const special =
      file === paging &&
      ((method === "fingerprint" &&
        node.type === "YieldExpression" &&
        unwrap(node.argument)?.type === "ObjectExpression" &&
        "yield") ||
        (method === "readPage" &&
          node.type === "VariableDeclarator" &&
          node.id.name === "collectWitness" &&
          "binding") ||
        (method === "readPage" &&
          node.type === "CallExpression" &&
          property(node.callee) === "validate" &&
          "witness-call") ||
        (((["validate", "readPage"].includes(method) && nameOf(callee) === "fingerprint") ||
          (method === "recordPrefixEvidence" && nameOf(callee) === "comparePageWitness")) &&
          "witness-call") ||
        (method === "readBackgroundPage" &&
          node.type === "VariableDeclarator" &&
          node.id.name === "witness" &&
          "binding") ||
        (node.type === "AssignmentExpression" &&
          property(node.left) === "cachedWitness" &&
          "assignment") ||
        (method === "releaseIdlePageWitness" && node.type === "IfStatement" && "condition-shape") ||
        (method === "readBackgroundPage" &&
          node.type === "AwaitExpression" &&
          code(node.argument) === "active.pending" &&
          "await"));
    if (special) {
      result.push({
        file,
        method,
        kind: special,
        expression: compact(code(node)),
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
        (receiver === "this" && name === "block") ||
        (method === "readBytes" && receiver === "fd" && name === "read") ||
        (receiver === "version.blocks" && name === "set"));
    if (
      !handoffs.has(name) &&
      !physicalPageRead &&
      !checksRetainedWitness &&
      !upperPort &&
      !bytePort &&
      !(
        file === paging &&
        (pagingCalls.has(name) ||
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
      awaited,
      finalizer,
      byteRefill,
      start: node.start,
    });
  });
  return result;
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
  const actual = pageCaptureFiles.flatMap((file) => collect(file, read(file)));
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
  return { matched, missing, additional: actual, outOfOrder, missingRegistrations };
}
