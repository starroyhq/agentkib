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

const rawText = (text) => text.replace(/\s+/gu, " ").trim();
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

const site = (stage, file, method, expression, find) => ({
  stage,
  file,
  method,
  expression: rawText(expression),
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
    "coalescing only current producer",
    "readBackgroundPage",
    "this.#pageDependencyCurrent(active.dependency)",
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
    "background page LRU",
    "cachePage",
    "this.#livePages.delete(this.#livePages.keys().next().value!)",
  ],
  [
    "background cache entry has captured dependency",
    "cachePage",
    "this.#livePages.set(cache.key, { version: cache.version, page: structuredClone(page), dependency, })",
  ],
  ["disproof evicts cached page", "invalidateSnapshot", "this.#livePages.delete(key)"],
  ["original ticket removal", "forgetCursor", "this.#states.delete(key)"],
  [
    "only path publishing cursor",
    "publishPage",
    "this.#states.set(next, { created: now, state, size, release: read?.retainCursor(), })",
  ],
  ["clear invalidates cached pages", "clear", "this.#livePages.clear()"],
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
    "original fresh or cached byte range",
    "readExactAsync",
    "(fresh ? fd.readCurrent : fd.read)( buffer, filled, count - filled, position + filled, )",
    "awaited",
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

const mustPrecede = [
  ["capture before opening", "source observer reaches descriptor"],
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
    if (node.type !== "CallExpression") return;
    const callee = resolve(node.callee, ancestors);
    const name =
      callee.type === "Identifier" ? (imports.get(callee.name) ?? callee.name) : property(callee);
    const receiver = callee.object ? code(resolve(callee.object, ancestors)) : undefined;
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
        (receiver === "version.blocks" && name === "set"));
    if (
      !handoffs.has(name) &&
      !physicalPageRead &&
      !upperPort &&
      !bytePort &&
      !(
        file === paging &&
        (pagingCalls.has(name) || (pagingCollections.has(receiver) && mutations.has(name)))
      )
    )
      return;
    const method = ancestors.map(ownerOf).filter(Boolean).at(-1);
    const condition = ancestors.some(
      (parent) =>
        parent.type === "IfStatement" &&
        parent.test.start <= node.start &&
        node.end <= parent.test.end,
    );
    const awaited = ancestors.at(-1)?.type === "AwaitExpression";
    const byteRefill = ancestors.some(
      (parent) =>
        parent.type === "IfStatement" &&
        code(parent.test).includes("version.reuse === this.#epochs.reuse"),
    );
    result.push({
      file,
      method,
      name,
      expression: code(node),
      condition,
      awaited,
      byteRefill,
      start: node.start,
    });
  });
  return result;
}

export function auditClaudePageCapture({ read = readClaudePageCaptureFile } = {}) {
  const expected = [
    ...projectionPorts,
    ...upperCachePorts,
    ...pagingPorts,
    ...proofPorts,
    ...logPorts,
  ];
  const files = new Set(expected.map(({ file }) => file));
  const actual = [...files].flatMap((file) => collect(file, read(file)));
  const matched = [];
  const missing = [];
  for (const { stage, file, method, expression, find } of expected) {
    const position = actual.findIndex(
      (site) =>
        site.file === file &&
        site.method === method &&
        (find === "prefix"
          ? site.expression.startsWith(expression)
          : site.expression === expression) &&
        (find !== "condition" || site.condition) &&
        (find !== "awaited" || site.awaited) &&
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
  return { matched, missing, additional: actual, outOfOrder };
}
