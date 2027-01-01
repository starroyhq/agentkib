import { readFileSync } from "node:fs";
import { parseSync, property, unwrap, walk } from "./transition-write-port-inventory.mjs";

const backend = new URL("../../../../packages/backend/src/", import.meta.url);

const I = "index.ts";
const R = "session-readers.ts";
const M = "agents/claude/claude-managed-read.ts";
const H = "agents/claude/history-reader.ts";
const X = "agents/claude/claude-context-usage.ts";
const T = "agents/claude/claude-terminal-handover-settings.ts";
const E = "agents/claude/claude-terminal-turn-evidence.ts";
const O = "sessions/claude-source-observation.ts";
const C = "agents/claude/claude-log-continuity.ts";
const B = "agents/claude/claude-block-identity.ts";
const S = "agents/claude/claude-sessions.ts";
const L = "session-log-reader.ts";
const J = "jsonl.ts";
const P = "session-paging.ts";
const BR = "agents/claude/claude-bridge.ts";
const BRF = "agents/claude/claude-bridge-files.ts";
const N = "agents/claude/claude-native-bridge-target.ts";
const D = "agents/claude/claude-terminal-display.ts";
const SP = "agents/claude/session-provider.ts";

export const claudeSourceCaptureFiles = [
  I,
  R,
  M,
  H,
  X,
  T,
  E,
  O,
  C,
  B,
  S,
  L,
  J,
  P,
  BR,
  BRF,
  N,
  D,
  SP,
];
export const readClaudeSourceCaptureFile = (file) => readFileSync(new URL(file, backend), "utf8");

// A route declaration cannot remove an entire origin or forwarding stage
// from the contract. Each slot represents one required producer or consumer.
const requiredBridgeSlots = [
  [BR, "management", "target", 3],
  [I, "request.target", "nativeBridgeTarget"],
  [M, "nativeBridgeTarget", "discoverClaudeNativeBridgeTarget"],
  [N, "discoverClaudeNativeBridgeTarget", "observeClaudeLookup"],
  [N, "discoverClaudeNativeBridgeTarget", "list"],
  [R, "list", "list"],
  [H, "createClaudeHistoryReader.list", "list"],
  [I, "request", "displayLive"],
  [SP, "legacyRoute", "displayLive"],
  [I, "request.observeDisplay", "observeClaudeWorkspaceLookup"],
  [R, "observeClaudeWorkspaceLookup", "pathIdentity"],
  [BR, "displayLive", "observeDisplay"],
  [BR, "displayLive", "observe"],
  [D, "observe", "read"],
  [D, "read", "readClaudeTerminalTurnEvidence"],
  [E, "readClaudeTerminalTurnEvidence", "readVerifiedClaudeTail"],
  [E, "readVerifiedClaudeTail", "observeClaudeTranscriptLog"],
  [P, "readTranscript", "open", 2],
  [P, "readTranscript", "preparePageSource", 3],
  [B, "preparePageSource", "nativeSource"],
  [R, "#verifyClaudeBridgeWorktree", "observeClaudeTranscriptBytes"],
  [R, "verifiedClaudeControlSource", "observeClaudeTranscriptBytes"],
  [X, "readClaudeTranscriptTail", "observeClaudeTranscriptBytes"],
  [S, "tailLines", "observeClaudeTranscriptBytes"],
  [J, "jsonLines", "observeClaudeTranscriptBytes"],
  [O, "observeClaudeTranscriptBytes", "capturePageByteObserver"],
];

const synchronousByteConsumers = new Map([
  [R, new Set(["#verifyClaudeBridgeWorktree", "verifiedClaudeControlSource"])],
  [X, new Set(["readClaudeTranscriptTail"])],
  [S, new Set(["tailLines"])],
  [J, new Set(["jsonLines"])],
]);

const fsSamples = new Set([
  "lstatSync",
  "statSync",
  "openSync",
  "fstatSync",
  "readSync",
  "readvSync",
  "readFileSync",
  "lstat",
  "stat",
  "open",
  "readFile",
  "createReadStream",
]);
const observationCalls = new Set([
  "observeBound",
  "observeClaudeLookup",
  "observeClaudeNativeLookup",
  "observeClaudeWorkspaceLookup",
  "observeClaudeHandover",
  "withVerifiedClaudeReadSource",
  "withClaudeSourceObservation",
  "sampleClaudeTranscriptPath",
  "sampleBoundPath",
  "openObservedClaudeTranscript",
  "observeClaudeTranscriptDescriptor",
  "observeClaudeTranscriptBytes",
  "observeClaudeTranscriptLog",
  "asyncObserver",
  "isObservedClaudeTranscriptFile",
  "verifiedClaudeControlSource",
  "claudeFirstEvents",
  "claudeFirstTranscript",
  "claudeObservedHistoryVersion",
  "publishPathFailure",
  "pathFailed",
]);
const sourceCall = (name) => observationCalls.has(name) || name === "pathIdentity";
const key = (node) => node?.key?.name ?? node?.key?.value;
const functionProperty = (node) =>
  node.type === "Property" && /Function/u.test(node.value?.type ?? "");
const terminalReader = (node) =>
  node.type === "VariableDeclarator" && node.id.name === "readTerminalObservation";

function ownerName(node) {
  if (node.type === "FunctionDeclaration" || terminalReader(node)) return node.id.name;
  if (
    node.type !== "MethodDefinition" &&
    node.type !== "PropertyDefinition" &&
    !functionProperty(node)
  )
    return;
  const name = key(node);
  // The public bridge method selects the scope; the private one samples the verified file.
  return node.key.type === "PrivateIdentifier" && name === "verifyClaudeBridgeWorktree"
    ? `#${name}`
    : name;
}

const nameIn = (ancestors) => ancestors.map(ownerName).filter(Boolean).join(".");

const compact = (text) => text.replace(/\s+/gu, "").replace(/,([)}\]])/gu, "$1");
const syntax = (input, node) => (node ? compact(input.slice(node.start, node.end)) : "");
const inBranch = (ancestors, node, condition, branch, input) =>
  ancestors.some(
    (ancestor, index) =>
      ["IfStatement", "ConditionalExpression"].includes(ancestor.type) &&
      syntax(input, ancestor.test) === condition &&
      ancestor[branch] === (ancestors[index + 1] ?? node),
  );

function scopedCallName(callee, aliases, scopes) {
  callee = unwrap(callee);
  if (callee.type === "Identifier") {
    const alias = aliases.get(callee.name)?.findLast(({ scope }) => scopes.includes(scope));
    return alias?.to ?? callee.name;
  }
  if (callee.type !== "MemberExpression") return;
  return property(callee);
}

function inventory(file, input) {
  const { program, errors, comments } = parseSync(file, input);
  if (errors.length) throw new Error(`${file}: ${errors.map((error) => error.message).join(", ")}`);
  let code = input;
  for (const { start, end } of comments.toReversed())
    code = code.slice(0, start) + " ".repeat(end - start) + code.slice(end);
  input = code;
  const aliases = new Map();
  const namespaces = new Set();
  const fsImports = new Set();
  const rows = [];
  const owners = new Map();
  const scoped = (ancestor) =>
    /Function/u.test(ancestor.type) || ancestor.type === "BlockStatement";
  const remember = (name, to, scope) => {
    const prior = aliases.get(name) ?? [];
    prior.push({ to, scope });
    aliases.set(name, prior);
  };
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration") continue;
    const fs = /^(?:node:)?fs(?:\/promises)?$/u.test(statement.source.value);
    for (const specifier of statement.specifiers) {
      if (fs && ["ImportNamespaceSpecifier", "ImportDefaultSpecifier"].includes(specifier.type))
        namespaces.add(specifier.local.name);
      if (fs && specifier.type === "ImportSpecifier") fsImports.add(specifier.local.name);
      if (specifier.type === "ImportSpecifier" && (fs || sourceCall(specifier.imported.name)))
        remember(specifier.local.name, specifier.imported.name, program);
    }
  }
  walk(program, (node, ancestors) => {
    if (node.type === "VariableDeclarator" && node.init) {
      const scopes = ancestors.filter(scoped);
      const scope = scopes.at(-1) ?? program;
      const init = unwrap(node.init);
      if (node.id.type === "Identifier") {
        const bound =
          init.type === "CallExpression" && property(init.callee) === "bind"
            ? unwrap(unwrap(init.callee).object)
            : init;
        if (["Identifier", "MemberExpression"].includes(bound.type)) {
          const name = scopedCallName(bound, aliases, [program, ...scopes]);
          if (fsSamples.has(name) || sourceCall(name)) {
            remember(node.id.name, name, scope);
            if (fsImports.has(bound.name) || namespaces.has(syntax(input, bound.object)))
              fsImports.add(node.id.name);
          }
          if (namespaces.has(bound.name)) namespaces.add(node.id.name);
        }
      }
      if (
        node.id.type === "ObjectPattern" &&
        init.type === "Identifier" &&
        namespaces.has(init.name)
      ) {
        for (const property of node.id.properties) {
          if (property.value?.type === "Identifier" && fsSamples.has(key(property))) {
            remember(property.value.name, key(property), scope);
            fsImports.add(property.value.name);
          }
        }
      }
    }
    if (
      ownerName(node) &&
      (node.type !== "MethodDefinition" || node.value.body) &&
      (node.type !== "FunctionDeclaration" || node.body)
    ) {
      const owner = nameIn([...ancestors, node]);
      if (owner) owners.set(owner, node);
    }
    if (node.type !== "CallExpression") return;
    const scopes = [program, ...ancestors.filter(scoped)];
    const callee = unwrap(node.callee);
    let name = scopedCallName(callee, aliases, scopes);
    const owner = nameIn(ancestors);
    const object = syntax(input, callee.object);
    const dynamicFs =
      callee.type === "MemberExpression" &&
      callee.computed &&
      typeof name !== "string" &&
      (namespaces.has(object) || (file === L && object === "fd"));
    if (dynamicFs) name = `dynamic sample ${syntax(input, callee.property)}`;
    const scopedRoute =
      (file === R || file === H) &&
      ((["list", "targetedSource"].includes(name) && ["this.#claude", "claude"].includes(object)) ||
        (name === "verifiedClaudeControlTarget" && object === "this") ||
        ["imageScope", "readClaudeSourceInScope", "nativeWorkspaceSource"].includes(name) ||
        (file === R && owner === "observeClaudeWorkspaceLookup" && name === "pathIdentity"));
    const asyncSample =
      file === L &&
      ((["read", "stat"].includes(name) && callee.type === "MemberExpression") ||
        ["logStat", "readBytes"].includes(name) ||
        (object === "observer" && ["sample", "observeOpeningBytes"].includes(name)));
    const asyncRoute =
      file === B &&
      ["readCurrent", "openSessionLog", "observeOpenSessionLogGeneration", "nativeSource"].includes(
        name,
      );
    const entry =
      (file === I &&
        ((name === "historyVersion" && object === "claude") ||
          (owner === "request.readTerminalObservation" &&
            [
              "claudeControlWorkspace",
              "verifiedClaudeControlTarget",
              "verifyClaudeBridgeWorktree",
              "readClaudeTranscriptObservation",
            ].includes(name)))) ||
      (file === M &&
        ((name === "verifiedClaudeControlTarget" && owner === "historyVersion") ||
          (["claudeEventsForSession", "eventsForNative"].includes(name) && owner === "events"))) ||
      (file === P &&
        ((["begin", "preparePageSource"].includes(name) && object === "this.claudeBlocks") ||
          (owner === "readTranscript" && !object && ["open", "preparePageSource"].includes(name)) ||
          name === "openSessionLog")) ||
      (file === R &&
        owner === "#verifyClaudeBridgeWorktree" &&
        ["samplePath", "sampleDescriptor"].includes(name)) ||
      (file === M &&
        ((object === "this.#savedTranscript" && ["observation", "model"].includes(name)) ||
          name === "stageUnboundClaudeWorkerSend")) ||
      (file === X &&
        [
          "samplePath",
          "sampleDescriptor",
          "readClaudeTranscriptTail",
          "readClaudeTranscriptObservation",
          "readClaudeTranscriptModel",
        ].includes(name)) ||
      (file === T &&
        [
          "readClaudeTranscriptObservation",
          "readVerifiedClaudeTail",
          "readClaudeTerminalMainModel",
        ].includes(name)) ||
      (file === E &&
        ([
          "readVerifiedClaudeTail",
          "openSessionLog",
          "readCurrent",
          "observeOpeningBytes",
        ].includes(name) ||
          (object === "tailObservers" && ["get", "set", "delete"].includes(name)) ||
          (owner === "readVerifiedClaudeTail" && ["stat", "sample", "read"].includes(name)))) ||
      (file === O &&
        owner.startsWith("observeClaudeTranscriptLog") &&
        ["sample", "observeOpeningBytes"].includes(name)) ||
      (file === C &&
        owner.startsWith("observeBound.asyncObserver") &&
        ["sample", "observeOpeningBytes"].includes(name));
    const bridgeRoute =
      (file === I && ["nativeBridgeTarget", "displayLive"].includes(name)) ||
      (file === SP && name === "displayLive" && object === "this.bridge") ||
      (file === BR &&
        ((owner === "management" && name === "target" && object === "this.options") ||
          (owner === "displayLive" && ["observeDisplay", "observe"].includes(name)))) ||
      (file === M &&
        owner === "nativeBridgeTarget" &&
        name === "discoverClaudeNativeBridgeTarget") ||
      (file === N &&
        owner === "discoverClaudeNativeBridgeTarget" &&
        ["list", "claudeControlWorkspace", "verifiedClaudeBridgeTranscript"].includes(name)) ||
      (file === R &&
        owner === "list" &&
        name === "list" &&
        object === "reader" &&
        inBranch(ancestors, node, 'agent!=="antigravity"', "consequent", input)) ||
      (file === D &&
        ((owner === "observe" && name === "read") ||
          (owner === "read" &&
            ["verifiedTranscript", "readClaudeTerminalTurnEvidence"].includes(name))));
    const synchronousBytes =
      (name === "observe" && synchronousByteConsumers.get(file)?.has(owner)) ||
      (file === O &&
        owner === "observeClaudeTranscriptBytes" &&
        ["capturePageByteObserver", "compare"].includes(name));
    const physical =
      dynamicFs ||
      (fsSamples.has(name) &&
        (!["open", "lstat", "stat", "readFile"].includes(name) ||
          (name !== "stat" && file === L) ||
          fsImports.has(callee.name) ||
          namespaces.has(object)));
    if (
      !physical &&
      !observationCalls.has(name) &&
      !scopedRoute &&
      !asyncSample &&
      !asyncRoute &&
      !entry &&
      !bridgeRoute &&
      !synchronousBytes
    )
      return;
    const args = node.arguments.map((argument) =>
      argument.type === "ArrowFunctionExpression" &&
      (argument.body.type === "BlockStatement" || name === "readVerifiedClaudeTail") &&
      [
        "observeClaudeNativeLookup",
        "observeClaudeWorkspaceLookup",
        "withVerifiedClaudeReadSource",
        "readVerifiedClaudeTail",
      ].includes(name)
        ? argument.async
          ? "async callback"
          : "callback"
        : syntax(input, argument),
    );
    let route = "";
    if (physical && object && !namespaces.has(object)) route = `unclassified receiver ${object}`;
    for (const ancestor of ancestors.toReversed()) {
      if (ancestor.type !== "CallExpression") continue;
      const guard = scopedCallName(ancestor.callee, aliases, scopes);
      if (
        [
          "sampleClaudeTranscriptPath",
          "sampleBoundPath",
          "observeClaudeNativeLookup",
          "withClaudeSourceObservation",
          "observeClaudeLookup",
          "observeClaudeWorkspaceLookup",
          "observeClaudeHandover",
          "withVerifiedClaudeReadSource",
        ].includes(guard)
      )
        route ||= guard;
    }
    if (file === E && owner === "readVerifiedClaudeTail" && name === "openSessionLog") {
      if (inBranch(ancestors, node, "observer", "consequent", input)) route = "bound observer";
      if (inBranch(ancestors, node, "observer", "alternate", input)) route = "no bound observer";
    }
    if (file === J && inBranch(ancestors, node, "options.observeTranscript", "alternate", input))
      route = "non-Claude JSONL";
    if (
      file === J &&
      name === "fstatSync" &&
      args.length === 1 &&
      ancestors.some(
        (node) =>
          node.type === "LogicalExpression" &&
          node.operator === "??" &&
          syntax(input, node.left) === "observed",
      )
    )
      route = "non-observing JSONL descriptor";
    rows.push({ owner, name, args, route, line: input.slice(0, node.start).split("\n").length });
  });
  return { rows, owners, input };
}

const pathStat = "{bigint:true}";
const noFollow = "constants.O_RDONLY|(constants.O_NOFOLLOW??0)";
const describe = (row) =>
  `${row.owner} ${row.name}(${row.args.join(",")})${row.route ? ` >${row.route}` : ""}`;
const at = (owner, ...calls) => calls.map((call) => `${owner} ${call}`);
const pathSample = (file, operation = "lstatSync", options = pathStat) => [
  `sampleClaudeTranscriptPath(${file},()=>${operation}(${file},${options}))`,
  `${operation}(${file},${options}) >sampleClaudeTranscriptPath`,
];
const openAndStat = (file, binding) => [
  `openObservedClaudeTranscript(${file})`,
  `fstatSync(fd,${pathStat})`,
  `observeClaudeTranscriptDescriptor(${file},${binding})`,
];

// §8.2.2–6. Index and catalog metadata cannot stand in for observations of an
// already bound transcript. Each verifier entry and physical sample has its own row.
export const claudeSourceCaptureRegistrations = new Map([
  [
    I,
    [
      ...at("request", "historyVersion(sessionId)", "displayLive(sessionId,live)"),
      ...at("request.target", "nativeBridgeTarget(id,nativeId,activeWorkspace,acquiring)"),
      ...at("request.autoTarget", "nativeBridgeTarget(id,nativeId,cwd,acquiring)"),
      ...at(
        "request.observeDisplay",
        "observeClaudeWorkspaceLookup(nativeId,registeredWorkspace,read)",
      ),
      ...at(
        "request.readTerminalObservation",
        "claudeControlWorkspace(target.nativeId,target.registeredWorkspace)",
        "observeClaudeNativeLookup(target.nativeId,source,callback)",
        "verifiedClaudeControlTarget(target.nativeId,source) >observeClaudeNativeLookup",
        "verifyClaudeBridgeWorktree(target.nativeId,source,target.workspace) >observeClaudeNativeLookup",
        'readClaudeTranscriptObservation(transcript,target.nativeId,searchEarlier?"terminal-usage":false) >observeClaudeNativeLookup',
        "verifiedClaudeControlTarget(target.nativeId,source) >observeClaudeNativeLookup",
        "verifyClaudeBridgeWorktree(target.nativeId,source,target.workspace) >observeClaudeNativeLookup",
      ),
    ],
  ],
  [
    R,
    [
      ...at("list", "list(workspace,selection.matches)"),
      ...at("constructor.imageScope", "imageScope(native,workspace)"),
      ...at(
        "constructor.verifiedClaudeNativeSource",
        "observeClaudeNativeLookup(nativeRef,workspace,()=>this.#verifiedClaudeControlSource(nativeRef,workspace),true)",
        "verifiedClaudeControlSource(nativeRef,workspace) >observeClaudeNativeLookup",
      ),
      ...at(
        "verifiedClaudeControlTarget",
        "observeClaudeNativeLookup(nativeRef,workspace,callback)",
        "targetedSource(nativeRef,null) >observeClaudeNativeLookup",
        "verifiedClaudeControlSource(nativeRef,workspace,share) >observeClaudeNativeLookup",
      ),
      ...at(
        "claudeFirstTranscript",
        "verifiedClaudeControlSource(nativeRef,workspace,undefined,false,true)",
      ),
      ...at(
        "claudeFirstEvents",
        "observeClaudeNativeLookup(nativeRef,workspace,()=>this.#verifiedClaudeControlSource(nativeRef,workspace,undefined,false,true))",
        "verifiedClaudeControlSource(nativeRef,workspace,undefined,false,true) >observeClaudeNativeLookup",
      ),
      ...at(
        "verifiedClaudeControlMetadata",
        "observeClaudeNativeLookup(nativeRef,workspace,()=>this.#verifiedClaudeControlSource(nativeRef,workspace,share))",
        "verifiedClaudeControlSource(nativeRef,workspace,share) >observeClaudeNativeLookup",
      ),
      ...at(
        "verifiedClaudeReadSource",
        "readClaudeSourceInScope(this,id,()=>this.withVerifiedClaudeReadSource(id,(source)=>source,true))",
        "withVerifiedClaudeReadSource(id,(source)=>source,true)",
      ),
      ...at(
        "withVerifiedClaudeReadSource",
        "observeClaudeLookup(id,root,true,()=>read(readClaudeSourceInScope(this,id,locate)),sampleUnseen)",
        "readClaudeSourceInScope(this,id,locate) >observeClaudeLookup",
      ),
      ...at(
        "observeClaudeNativeLookup",
        'imageScope({agent:"claude-code",native_ref:nativeRef},workspace)',
        "withClaudeSourceObservation(this.#paging.claudeBlocks.observeBound((candidate)=>candidate===key),read,sampleUnseen)",
        "observeBound((candidate)=>candidate===key) >withClaudeSourceObservation",
      ),
      ...at(
        "observeClaudeWorkspaceLookup",
        "pathIdentity(workspace)",
        'observeBound((key,boundNativeRef)=>{const[,,directory]=JSON.parse(key)as[NativeSession["agent"],string,string];return(boundNativeRef.toLowerCase()===nativeRef.toLowerCase()&&withinIdentity(directory,root));})',
        "withClaudeSourceObservation(sources,read,false)",
      ),
      ...at(
        "claudeControlWorkspace",
        "observeClaudeWorkspaceLookup(nativeRef,root,()=>this.#claude.list(null).sessions.find((candidate)=>candidate.session.native_ref.toLowerCase()===nativeRef.toLowerCase()))",
        "list(null) >observeClaudeWorkspaceLookup",
      ),
      ...at(
        "readEvents",
        "observeClaudeLookup(this.store.id(agent,ref),workspace,false,read,false)",
      ),
      ...at(
        "imageForNative",
        "nativeWorkspaceSource(nativeRef,workspace)",
        "nativeWorkspaceSource(nativeRef,workspace)",
      ),
      ...at("claudeBlockScope", 'imageScope({agent:"claude-code",native_ref:nativeId},workspace)'),
      ...at(
        "verifyClaudeBridgeWorktree",
        "observeClaudeNativeLookup(nativeId,sourceWorkspace,()=>this.#verifyClaudeBridgeWorktree(nativeId,sourceWorkspace,candidateWorkspace))",
      ),
      ...at(
        "#verifyClaudeBridgeWorktree",
        "verifiedClaudeControlTarget(nativeId,source)",
        "verifiedClaudeControlTarget(nativeId,source)",
        ...pathSample("transcript"),
        "samplePath()",
        "samplePath()",
        "samplePath()",
        ...openAndStat("transcript", "sample"),
        "sampleDescriptor()",
        "sampleDescriptor()",
        "observeClaudeTranscriptBytes(transcript,opened,start)",
        "readSync(fd,buffer,0,buffer.length,start)",
        "observe(start,buffer.subarray(0,count))",
      ),
      ...at(
        "observeClaudeLookup",
        'observeBound((key,nativeRef)=>{const[agent,,directory]=JSON.parse(key)as[NativeSession["agent"],string,string];return((directory===root||(nested&&withinIdentity(directory,root)))&&this.store.id(agent,nativeRef)===id);})',
        "withClaudeSourceObservation(sources,read,sampleUnseen)",
      ),
      ...at(
        "locateClaudeReadSourceInWorkspace",
        'targetedSource(hint??((nativeRef)=>this.store.id("claude-code",nativeRef)===id),root)',
        "list(root)",
        "verifiedClaudeControlSource(source.session.native_ref,workspace,{current:listing},directory.missing)",
      ),
      ...at("resolve", "observeClaudeLookup(id,workspace,false,lookup)"),
      ...at(
        "verifiedClaudeControlSource",
        "list(null,nativeRef)",
        "list(null)",
        "list(null)",
        ...pathSample("transcript"),
        ...openAndStat("transcript", "info"),
        "observeClaudeTranscriptBytes(transcript,info,0)",
        "readSync(fd,buffer,0,buffer.length,0)",
        "observe(0,buffer.subarray(0,size))",
      ),
      ...at(
        "verifiedClaudeBridgeTranscript",
        "verifiedClaudeControlTarget(nativeId,sourceWorkspace)",
      ),
    ],
  ],
  [
    M,
    [
      ...at(
        "nativeBridgeTarget",
        "discoverClaudeNativeBridgeTarget(this,id,nativeId,activeWorkspace)",
      ),
      ...at("sessionOperations", "observation(id,{searchEarlier:true})"),
      ...at(
        "live",
        "withVerifiedClaudeReadSource(id,async callback)",
        "observation(id,{source:target}) >withVerifiedClaudeReadSource",
      ),
      ...at("stageInactiveSettings", "model(id)"),
      ...at("sessionForSend", "stageUnboundClaudeWorkerSend(record,before,this.sessions)"),
      ...at("settingsState", "model(id)"),
      ...at(
        "terminalHandoverAvailability",
        "observeClaudeHandover(this.sessions,source,(nativeId)=>readClaudeHandoverPermission(this.#terminalHandoverTranscript(source),nativeId))",
      ),
      ...at(
        "terminalHandoverModel",
        "observeClaudeHandover(this.sessions,source,(nativeId)=>readClaudeTerminalMainModel(this.#terminalHandoverTranscript(source),nativeId))",
      ),
      ...at(
        "terminalHandoverSettings",
        "observeClaudeHandover(this.sessions,source,(nativeId)=>readClaudeHandoverSettings(this.#terminalHandoverTranscript(source),nativeId,active,worker))",
      ),
      ...at(
        "events",
        "claudeFirstEvents(record.nativeId,record.workspace,count,retain)",
        'eventsForNative("claude-code",record.nativeId,record.workspace,typeofcursor==="string"?cursor:null,count,undefined,retain)',
        'claudeEventsForSession(id,typeofcursor==="string"?cursor:null,count,retain)',
      ),
      ...at(
        "historyVersion",
        "observeClaudeNativeLookup(record.nativeId,record.workspace,callback)",
        "claudeFirstTranscript(record.nativeId,record.workspace) >observeClaudeNativeLookup",
        "verifiedClaudeControlTarget(record.nativeId,record.workspace) >observeClaudeNativeLookup",
        "claudeObservedHistoryVersion(id,indexedIdentity,identity,verified) >observeClaudeNativeLookup",
        "withVerifiedClaudeReadSource(id,(source)=>claudeObservedHistoryVersion(id,indexedIdentity,[source.nativeId,source.workspaceId,source.workspace],source.transcript))",
        "claudeObservedHistoryVersion(id,indexedIdentity,[source.nativeId,source.workspaceId,source.workspace],source.transcript) >withVerifiedClaudeReadSource",
      ),
    ],
  ],
  [
    H,
    [
      ...at(
        "createClaudeHistoryReader.resolve",
        'targetedSource(hint??((nativeRef)=>store.id("claude-code",nativeRef)===id),workspace)',
        "list(workspace)",
      ),
      ...at("createClaudeHistoryReader.events", "list(null)", "imageScope(native,workspace)"),
      ...at("createClaudeHistoryReader.image", "imageScope(native,workspace)"),
      ...at("createClaudeHistoryReader.list", "list(workspace)"),
    ],
  ],
  [
    X,
    [
      ...at(
        "readClaudeTranscriptObservation",
        "readClaudeTranscriptTail(transcript,nativeId,limit)",
      ),
      ...at(
        "readClaudeTranscriptModel",
        "readClaudeTranscriptTail(transcript,nativeId,SETTINGS_TAIL_BYTES,true)",
        "readClaudeTranscriptTail(transcript,nativeId,EXTENDED_TAIL_BYTES,true)",
      ),
      ...at(
        "readClaudeTranscriptTail",
        ...pathSample("transcript"),
        "samplePath()",
        "samplePath()",
        "openObservedClaudeTranscript(transcript)",
        "fstatSync(descriptor,{bigint:true})",
        "observeClaudeTranscriptDescriptor(transcript,stat)",
        "sampleDescriptor()",
        "sampleDescriptor()",
        "observeClaudeTranscriptBytes(transcript,before,start)",
        "readSync(fd,buffer,filled,buffer.length-filled,start+filled)",
        "observe(start+filled,buffer.subarray(filled,filled+size))",
      ),
      ...at(
        "bindClaudeSavedTranscriptReads.observation",
        "readClaudeTranscriptObservation(source.transcript,source.nativeId,options.searchEarlier)",
        'readClaudeTranscriptObservation(source.transcript,source.nativeId,"terminal-usage")',
        "withVerifiedClaudeReadSource(id,read)",
      ),
      ...at(
        "bindClaudeSavedTranscriptReads.model",
        "withVerifiedClaudeReadSource(id,(source)=>readClaudeTranscriptModel(source.transcript,source.nativeId))",
        "readClaudeTranscriptModel(source.transcript,source.nativeId) >withVerifiedClaudeReadSource",
      ),
    ],
  ],
  [
    T,
    [
      ...at(
        "observeClaudeHandover",
        "observeClaudeWorkspaceLookup(nativeId,registeredWorkspace,()=>read(nativeId))",
      ),
      ...at(
        "readClaudeHandoverPermission",
        'readClaudeTranscriptObservation(transcript,nativeId,"terminal-usage")',
      ),
      ...at(
        "readClaudeWorkerHandoverPermission",
        "readVerifiedClaudeTail(transcript,async callback,checkBudget)",
      ),
      ...at("readClaudeHandoverSettings", "readClaudeTerminalMainModel(transcript,nativeId)"),
      ...at(
        "stageUnboundClaudeWorkerSend",
        "observeClaudeNativeLookup(record.nativeId,record.workspace,()=>readClaudeWorkerHandoverPermission(proof.transcript,record.nativeId))",
      ),
    ],
  ],
  [
    E,
    [
      ...at(
        "completeClaudeTail",
        "readCurrent(block,filled,block.length-filled,start+filled,start===0?(count)=>log.observeOpeningBytes?.(0,block.subarray(0,filled+count)):undefined)",
        "observeOpeningBytes(0,block.subarray(0,filled+count))",
      ),
      ...at(
        "readVerifiedClaudeTail",
        "observeClaudeTranscriptLog(transcript)",
        "openSessionLog(transcript,observer) >bound observer",
        "openSessionLog(transcript) >no bound observer",
        "stat({bigint:true})",
        "read(log,before)",
        "stat({bigint:true})",
        "lstat(transcript,{bigint:true})",
        'sample("path",takePath)',
      ),
      ...at("readClaudeTerminalTurnEvidence", "readVerifiedClaudeTail(transcript,async callback)"),
      ...at(
        "readClaudeTerminalMainModel",
        "readVerifiedClaudeTail(transcript,callback,checkBudget)",
      ),
      ...at("readClaudeManagedCompletion", "readVerifiedClaudeTail(transcript,async callback)"),
      ...at(
        "verifyClaudeManagedCompletionModel",
        "readVerifiedClaudeTail(transcript,async callback,checkBudget)",
      ),
      ...at("readClaudeManagedFailure", "readVerifiedClaudeTail(transcript,async callback)"),
      ...at("readClaudeSteeredAnswer", "readVerifiedClaudeTail(transcript,async callback)"),
    ],
  ],
  [
    O,
    [
      ...at("observeClaudeTranscriptLog", "asyncObserver()"),
      ...at(
        "observeClaudeTranscriptBytes",
        "capturePageByteObserver(stat)",
        "compare(position,bytes)",
      ),
      ...at("observeClaudeTranscriptLog.sample", "sample(location,next)", "sample()"),
      ...at(
        "observeClaudeTranscriptLog.observeOpeningBytes",
        "observeOpeningBytes(position,prefix)",
      ),
      ...at("withClaudeSourceObservation", ...pathSample("file")),
      ...at("claudeObservedHistoryVersion", ...pathSample("file")),
      ...at("publishPathFailure", "pathFailed(error)"),
      ...at("sampleBoundPath", "publishPathFailure(entry,error)"),
      ...at("sampleClaudeTranscriptPath", "sampleBoundPath(entry,read)"),
      ...at(
        "isObservedClaudeTranscriptFile",
        "sampleBoundPath(entry,()=>statSync(file,{bigint:true}))",
        "statSync(file,{bigint:true}) >sampleBoundPath",
      ),
      ...at(
        "openObservedClaudeTranscript",
        `openSync(file,${noFollow})`,
        "publishPathFailure(entry,error)",
      ),
    ],
  ],
  [
    C,
    [
      ...at("observeBound.asyncObserver.sample", "sample(location,take,true)"),
      ...at(
        "observeBound.asyncObserver.observeOpeningBytes",
        "observeOpeningBytes(position,prefix)",
      ),
    ],
  ],
  [
    B,
    [
      ...at(
        "nativeSource",
        "readCurrent(buffer,filled,size-filled,filled,(count)=>{constend=filled+count;opening??=completeClaudeOpening(buffer.subarray(0,end));if(!opening)return;if(end<size)read.observePartialOpening(opening);elseread.observeOpening(opening,preparingPage);})",
      ),
      ...at("observeBound", "observeBound(matches)"),
      ...at("preparePageSource", "nativeSource(read,log,generation.stat,true)"),
      ...at("verify", "nativeSource(read,log,generation.stat)"),
      ...at(
        "prove",
        "observeOpenSessionLogGeneration(read.file,generation,read)",
        "openSessionLog(read.file,read)",
      ),
    ],
  ],
  [
    S,
    [
      ...at("readable", ...pathSample("file"), ...openAndStat("file", "opened")),
      ...at(
        "tailLines",
        ...openAndStat("file", "metadata"),
        "observeClaudeTranscriptBytes(file,metadata,start)",
        "readSync(fd,buffer,filled,buffer.length-filled,start+filled)",
        "observe(start+filled,buffer.subarray(filled,filled+count))",
      ),
      ...at("scanTranscript", ...pathSample("file")),
      ...at(
        "list",
        ...pathSample("file", "lstatSync", "{bigint:true,throwIfNoEntry:false}"),
        ...pathSample("file", "statSync"),
        "isObservedClaudeTranscriptFile(value.transcript)",
      ),
    ],
  ],
  [
    L,
    [
      ...at("logStat", "lstat(file,{bigint:true})", 'sample("path",read)'),
      ...at(
        "readBytes",
        "read(bytes,filled,length-filled,position+filled)",
        "observeOpeningBytes(position,bytes.subarray(0,filled))",
      ),
      ...at(
        "acquire",
        `open(file,${noFollow})`,
        "stat({bigint:true})",
        'sample("open",opening)',
        "stat({bigint:true})",
        'sample("descriptor",take)',
        "logStat(file,observer)",
      ),
      ...at("acquire", "observeOpeningBytes(position,prefix)"),
      ...at("acquire.readCurrent", "read(buffer,offset,length,position)"),
      ...at(
        "select",
        "readBytes(fd,first.position,first.bytes.length,observer,compareProbe(first))",
        "readBytes(fd,last.position,last.bytes.length,observer,compareProbe(last))",
      ),
      ...at(
        "block",
        "readBytes(fd,position,length,observer,observeRead)",
        "readBytes(fd,position+retained.length,length-retained.length,observer,observeRead)",
        "readBytes(fd,position,length,observer,observeRead)",
        "readBytes(fd,position,length,observer,observeRead)",
      ),
      ...at("observeOpenSessionLogGeneration", "logStat(file,observer)"),
      ...at("openSessionLog", "logStat(file,observer)"),
    ],
  ],
  [
    P,
    [
      ...at(
        "readTranscript",
        "begin(imageScope,file,cursor===null)",
        "openSessionLog(file,read)",
        "preparePageSource(read,claudeNativeId,handle)",
        "open()",
        "preparePageSource(fd)",
        "open()",
        "preparePageSource(fd)",
      ),
    ],
  ],
  [
    J,
    [
      ...at(
        "jsonLines",
        ...pathSample("file"),
        "openObservedClaudeTranscript(file)",
        "fstatSync(fd,{bigint:true})",
        "observeClaudeTranscriptDescriptor(file,observed)",
        "observeClaudeTranscriptBytes(file,observed,0)",
        "readSync(fd,block,0,allowed,position)",
        "observe(position,block.subarray(0,count))",
      ),
    ],
  ],
  [
    BR,
    [
      ...at(
        "management",
        "target(input.sessionId,previous.target.nativeId,previous.target.workspace)",
        "target(input.sessionId)",
        "target(input.sessionId)",
      ),
      ...at(
        "displayLive",
        'observe(live.status==="running"?lease:undefined,()=>this.options.validate(row.target,false,row.bindingId),()=>this.#connections.get(id)===lease&&this.#online(id))',
        "observeDisplay(row.target,read)",
      ),
    ],
  ],
  [
    N,
    at(
      "discoverClaudeNativeBridgeTarget",
      'observeClaudeLookup(id,registeredWorkspace,true,()=>sessions.list("claude-code",registeredWorkspace),false)',
      'list("claude-code",registeredWorkspace) >observeClaudeLookup',
      "claudeControlWorkspace(nativeId,registeredWorkspace)",
      "verifiedClaudeBridgeTranscript(nativeId,sourceWorkspace,workspace)",
    ),
  ],
  [
    D,
    [
      ...at("observe", "read(lease,turnId,verifiedTranscript,isCurrent)"),
      ...at(
        "read",
        "verifiedTranscript()",
        "readClaudeTerminalTurnEvidence(transcript,lease.identity.nativeId)",
      ),
    ],
  ],
  [SP, at("legacyRoute", "displayLive(sessionId,liveasRecord<string,unknown>)")],
]);

const exclusions = [
  [
    BR,
    "bridge registry, discovery, and socket metadata independent of transcript sampling",
    [
      ...at(
        "constructor",
        "lstatSync(registry)",
        "lstatSync(registry)",
        'readFileSync(registry,"utf8")',
        "lstatSync(file)",
        'readFileSync(file,"utf8")',
      ),
      ...at("readLegacyBindings", "lstatSync(legacyDataDir)", "lstatSync(root)"),
      ...at("listen", "lstatSync(socket)"),
    ],
  ],
  [
    BRF,
    "private bridge metadata files and directory checks independent of transcript sampling",
    [
      ...at("privatePath", "lstatSync(current)", "lstatSync(value)"),
      ...at("readPrivateBridgeJson", "lstatSync(file)", 'readFileSync(file,"utf8")'),
      ...at("removeBridgeDiscovery", 'readFileSync(file,"utf8")'),
    ],
  ],
  [
    R,
    "Git administration marker",
    at(
      "claudeBridgeGitPointer",
      "lstatSync(file,{bigint:true})",
      `openSync(file,${noFollow})`,
      "fstatSync(fd,{bigint:true})",
      "readSync(fd,buffer,0,buffer.length,0)",
      "fstatSync(fd,{bigint:true})",
    ),
  ],
  [
    R,
    "Git worktree directories",
    at("#verifyClaudeBridgeWorktree", "lstatSync(value,{bigint:true})"),
  ],
  [
    M,
    "native title write transaction",
    at(
      "persistNativeTitle",
      "openSync(transcript,constants.O_RDWR|constants.O_APPEND|(constants.O_NOFOLLOW??0))",
      "fstatSync(fd,{bigint:true})",
      "readSync(fd,end,0,1,Number(before.size)-1)",
      "fstatSync(fd,{bigint:true})",
      "lstatSync(transcript,{bigint:true})",
      "readSync(fd,written,0,row.length,Number(before.size))",
      "fstatSync(fd,{bigint:true})",
    ),
  ],
  [M, "workspace and configuration directories", at("resumeCommand", "lstatSync(directory)")],
  [
    H,
    "ownerless catalog enumeration",
    at("createClaudeHistoryReader.catalogListing", "list(null)"),
  ],
  [
    S,
    "global prompt history",
    at("historyTimes", "lstatSync(file,{bigint:true})", "lstatSync(file,{bigint:true})"),
  ],
  [
    S,
    "sessions index metadata",
    at("indexEntries", "lstatSync(file,{bigint:true})", "lstatSync(file,{bigint:true})"),
  ],
  [
    S,
    "background catalog row outside the paging owner",
    at("catalogTranscript", "lstatSync(file,{throwIfNoEntry:false})"),
  ],
  [S, "Claude projects directory", at("list", "statSync(projects)")],
  [L, "non-Claude native log version callback", at("isSessionLogVersion", "logStat(file)")],
  [L, "number-sized generic descriptor metadata", at("acquire", "stat()")],
  [
    P,
    "synchronous non-Claude history adapter",
    [
      ...at("readExact", "readSync(fd,bytes,count,length-count,offset+count)"),
      ...at("openHistory", "lstatSync(file)", `openSync(file,${noFollow})`),
      ...at("read", "fstatSync(fd,{bigint:true})"),
    ],
  ],
  [
    J,
    "generic JSONL alternate or metadata fallback",
    at(
      "jsonLines",
      "lstatSync(file) >non-Claude JSONL",
      `openSync(file,${noFollow}) >non-Claude JSONL`,
      "fstatSync(fd) >non-observing JSONL descriptor",
    ),
  ],
];

// Local data dependencies and refusals are separate from counts. A call after the
// early return, or a reducer given a different sample, cannot satisfy the contract.
const shapes = [
  [
    SP,
    "legacyRoute",
    [
      'case"live":request=async({sessionId,experimentalEnabled,terminalDisplay})=>',
      'returnterminalDisplay===true&&live&&typeoflive==="object"?this.bridge.displayLive(sessionId,liveasRecord<string,unknown>):live;',
    ],
  ],

  [
    I,
    "request.observeDisplay",
    [
      "({nativeId,registeredWorkspace},read)=>",
      "readers.observeClaudeWorkspaceLookup(nativeId,registeredWorkspace,read)",
    ],
  ],
  [
    BR,
    "displayLive",
    [
      "constrow=this.#bindings.get(id);",
      "constlease=this.#connections.get(id);",
      "constread=()=>this.#terminalDisplay.observe(",
      "await(this.options.observeDisplay?.(row.target,read)??read());",
    ],
  ],
  [
    N,
    "discoverClaudeNativeBridgeTarget",
    [
      "constindexed=store.sessions.get(id);",
      "constregisteredWorkspace=canonicalize(store.workspacePath(indexed.workspace_id));",
      "if(!nativeId){constlisting=awaitsessions.observeClaudeLookup(",
      'store.sessions.id("claude-code",candidate.native_ref)===id',
    ],
  ],

  [
    R,
    "verifiedClaudeControlSource",
    [
      "constlisting=allowUnwrittenTranscript?this.#claude.list(null,nativeRef)",
      "!listing.hasTranscriptCandidate)returnnull;",
      "consttranscript=source.transcript;",
      "constpathInfo=sampleClaudeTranscriptPath(transcript,",
      "constfd=openObservedClaudeTranscript(transcript);",
      "constinfo=fstatSync(fd,{bigint:true});",
      "observeClaudeTranscriptDescriptor(transcript,info);",
      'if(!info.isFile())thrownewError("unverified-session-identity");',
      "if(allowUnwrittenTranscript&&info.size===0n)returnfalse;",
      "constobserve=observeClaudeTranscriptBytes(transcript,info,0);",
      "constsize=readSync(fd,buffer,0,buffer.length,0);",
      "observe?.(0,buffer.subarray(0,size));",
      "JSON.parse(line)",
    ],
  ],
  [
    R,
    "observeClaudeWorkspaceLookup",
    [
      "constroot=pathIdentity(workspace);",
      "constsources=this.#paging.claudeBlocks.observeBound(",
      "returnwithClaudeSourceObservation(sources,read,false);",
    ],
  ],
  [
    R,
    "observeClaudeLookup",
    [
      "constroot=pathIdentity(workspace);",
      "constsources=this.#paging.claudeBlocks.observeBound(",
      "returnwithClaudeSourceObservation(sources,read,sampleUnseen);",
    ],
  ],
  [
    R,
    "observeClaudeNativeLookup",
    [
      'constkey=this.#imageScope({agent:"claude-code",native_ref:nativeRef},workspace);',
      "this.#paging.claudeBlocks.observeBound((candidate)=>candidate===key)",
    ],
  ],
  [
    R,
    "imageScope",
    [
      "returnJSON.stringify([native.agent,native.native_ref.toLowerCase(),pathIdentity(recordedDirectory(workspace).path)])",
    ],
  ],
  [
    R,
    "withVerifiedClaudeReadSource",
    [
      "constsummary=this.store.get(id);",
      'summary.agent!=="claude-code"||summary.sidechain',
      "constroot=canonicalize(this.store.workspacePath(summary.workspace_id));",
      "constlocate=()=>this.#locateClaudeReadSourceInWorkspace(id,summary.workspace_id,root);",
      "returnthis.observeClaudeLookup(id,root,true,()=>read(readClaudeSourceInScope(this,id,locate)),sampleUnseen)",
    ],
  ],
  [
    R,
    "readEvents",
    [
      "constref=native.native_ref,agent=native.agent;",
      "constread=()=>reader.events({native,workspace,offset,count,transcript,",
      "returnreader.nativeWorkspaceSource&&!transcript?this.observeClaudeLookup(this.store.id(agent,ref),workspace,false,read,false):read();",
    ],
  ],
  [
    R,
    "#verifyClaudeBridgeWorktree",
    [
      "transcript=this.verifiedClaudeControlTarget(nativeId,source);",
      "constmetadata=samplePath();",
      "fd=openObservedClaudeTranscript(transcript);",
      "constsample=fstatSync(fd,{bigint:true});",
      "observeClaudeTranscriptDescriptor(transcript,sample);",
      "returnsample;",
      "constopened=sampleDescriptor();",
      "constobserve=observeClaudeTranscriptBytes(transcript,opened,start);",
      "count=readSync(fd,buffer,0,buffer.length,start);",
      "observe?.(start,buffer.subarray(0,count));",
      "if(count!==size)fail();",
      "claudeBridgeFileVersion(sampleDescriptor())!==version",
      "claudeBridgeFileVersion(samplePath())!==version",
      "this.verifiedClaudeControlTarget(nativeId,source)!==transcript||claudeBridgeFileVersion(samplePath())!==version",
    ],
  ],
  [
    R,
    "verifiedClaudeControlTarget",
    [
      "constsource=this.#claude.targetedSource(nativeRef,null);",
      "constshare=source&&!source.session.sidechain?{current:{sessions:[source],incomplete:false}}:undefined;",
      "this.#verifiedClaudeControlSource(nativeRef,workspace,share).transcript;",
    ],
  ],
  [
    I,
    "request.readTerminalObservation",
    [
      "constsource=readers.claudeControlWorkspace(target.nativeId,target.registeredWorkspace);",
      "returnreaders.observeClaudeNativeLookup(target.nativeId,source,()=>{",
      "consttranscript=readers.verifiedClaudeControlTarget(target.nativeId,source);",
      "constobservation=readClaudeTranscriptObservation(transcript,target.nativeId,",
      "readers.verifiedClaudeControlTarget(target.nativeId,source);",
      "returnobservation;",
    ],
  ],
  [
    M,
    "historyVersion",
    [
      "returnthis.sessions.observeClaudeNativeLookup(record.nativeId,record.workspace,()=>{",
      "constverified=this.#mayAwaitFirstTranscript(record)?this.sessions.claudeFirstTranscript(record.nativeId,record.workspace)",
      "return!verified||runner?.firstTurnItems().length?null:claudeObservedHistoryVersion(id,indexedIdentity,identity,verified);",
    ],
  ],
  [
    M,
    "events",
    [
      'typeofcursor!=="string"&&this.#mayAwaitFirstTranscript(record)?awaitthis.sessions.claudeFirstEvents(record.nativeId,record.workspace,count,retain)',
      "returnprojectClaudeManagedHistory(",
    ],
  ],
  [
    X,
    "readClaudeTranscriptTail",
    [
      "constmetadata=samplePath();",
      "if(!metadata.isFile()||metadata.isSymbolicLink())returnmissing;",
      "returncopy(cached.observation);",
      "constdescriptor=openObservedClaudeTranscript(transcript);",
      "conststat=fstatSync(descriptor,{bigint:true});",
      "observeClaudeTranscriptDescriptor(transcript,stat);",
      "returnstat;",
      "constbefore=sampleDescriptor();",
      "constobserve=observeClaudeTranscriptBytes(transcript,before,start);",
      "constsize=readSync(fd,buffer,filled,buffer.length-filled,start+filled);",
      "observe?.(start+filled,buffer.subarray(filled,filled+size));",
      "constafter=sampleDescriptor();",
      "constcurrent=samplePath();",
    ],
  ],
  [
    X,
    "bindClaudeSavedTranscriptReads.observation",
    [
      'constread=(source:ReturnType<SessionReaders["verifiedClaudeReadSource"]>)=>',
      "readClaudeTranscriptObservation(source.transcript,source.nativeId,options.searchEarlier)",
      "returnoptions.source?read(options.source):sessions().withVerifiedClaudeReadSource(id,read);",
    ],
  ],
  [
    E,
    "completeClaudeTail",
    [
      "const{bytesRead}=awaitlog.readCurrent(block,filled,block.length-filled,start+filled,start===0?(count)=>log.observeOpeningBytes?.(0,block.subarray(0,filled+count)):undefined);",
      "if(!bytesRead){",
      "filled+=bytesRead;",
    ],
  ],
  [
    E,
    "readVerifiedClaudeTail",
    [
      "constobserver=observeClaudeTranscriptLog(transcript);",
      "constlog=await(observer?openSessionLog(transcript,observer):openSessionLog(transcript));",
      "constbefore=awaitlog.stat({bigint:true});",
      "constresult=awaitread(log,before);",
      "if(result===undefined)returnundefined;",
      "constafter=awaitlog.stat({bigint:true});",
      "consttakePath=()=>lstat(transcript,{bigint:true});",
      'observer?observer.sample("path",takePath):takePath()',
      "returnresult;",
      "awaitlog.close();",
      "catch{returnundefined;}",
    ],
  ],
  [
    O,
    "observeClaudeTranscriptLog",
    [
      "constsources=lookup.getStore()?.get(lexicalPathIdentity(file));",
      "if(!sources?.length)return;",
      ".map(({source})=>source).sort((a,b)=>a.order-b.order).map((source)=>source.asyncObserver());",
      "observers.reduceRight((next,observer)=>()=>observer.sample(location,next),read);",
      "returnsample();",
      "for(constobserverofobservers)observer.observeOpeningBytes(position,prefix);",
    ],
  ],
  [
    O,
    "withClaudeSourceObservation",
    [
      "constpaths=newMap(lookup.getStore());",
      "constcaptured=[...paths.values()].flat();",
      "captured.some(({source:prior})=>prior.owner===source.owner&&prior.key===source.key))continue;",
      "constkey=lexicalPathIdentity(source.file);",
      "constbound={source,sampled:false};",
      "paths.set(key,[...(paths.get(key)??[]),bound]);",
      "returnlookup.run(paths,",
      "try{returnread();}finally{",
      "if(sampleUnseen)for(const{source:{file},sampled}ofadded){",
      "if(sampled)continue;",
      "sampleClaudeTranscriptPath(file,",
    ],
  ],
  [
    O,
    "claudeObservedHistoryVersion",
    [
      "conststat=sampleClaudeTranscriptPath(file,",
      "if(!stat.isFile()||stat.isSymbolicLink())",
      "returnJSON.stringify([id,indexed,identity,file,...[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].map(String)])",
    ],
  ],
  [
    S,
    "list",
    [
      "if(entry.name.toLowerCase()!==expectedFile)return;",
      "constmetadata=sampleClaudeTranscriptPath(file,",
      "if(metadata&&(!metadata.isFile()||metadata.size!==0n))hasTranscriptCandidate=true;",
    ],
  ],
  [
    S,
    "readable",
    [
      "fd=openObservedClaudeTranscript(file);",
      "constopened=fstatSync(fd,{bigint:true});",
      "observeClaudeTranscriptDescriptor(file,opened);",
      "returnopened.isFile();",
    ],
  ],
  [
    S,
    "tailLines",
    [
      "constmetadata=fstatSync(fd,{bigint:true});",
      "observeClaudeTranscriptDescriptor(file,metadata);",
      "constobserve=observeClaudeTranscriptBytes(file,metadata,start);",
      "constcount=readSync(",
      "observe?.(start+filled,buffer.subarray(filled,filled+count));",
      "if(!count){onShortRead();",
    ],
  ],
  [
    J,
    "jsonLines",
    [
      "constobserved=options.observeTranscript||options.onOpen?fstatSync(fd,{bigint:true}):undefined;",
      "if(options.observeTranscript)observeClaudeTranscriptDescriptor(file,observed);",
      "observed&&options.observeTranscript?observeClaudeTranscriptBytes(file,observed,0):undefined;",
      "constcount=readSync(fd,block,0,allowed,position);",
      "observe?.(position,block.subarray(0,count));",
      "JSON.parse(",
    ],
  ],
  [
    L,
    "logStat",
    [
      "constread=async()=>{constinfo=awaitlstat(file,{bigint:true});",
      'returnobserver?observer.sample("path",read):read();',
    ],
  ],
  [
    L,
    "readBytes",
    [
      "const{bytesRead}=awaitfd.read(bytes,filled,length-filled,position+filled);",
      "if(!bytesRead)break;",
      "filled+=bytesRead;",
      "if(position===0)observer?.observeOpeningBytes(position,bytes.subarray(0,filled));",
    ],
  ],
  [
    L,
    "acquire",
    [
      "consthandle=()=>",
      "this.#fd??=open(file,",
      "constopening=async()=>(awaithandle()).stat({bigint:true});",
      'constopened=await(observer?observer.sample("open",opening):opening());',
      "constfd=awaithandle();",
      "consttake=()=>fd.stat({bigint:true});",
      'returnobserver?observer.sample("descriptor",take):take();',
      "constpathStat=()=>logStat(file,observer);",
    ],
  ],
  [
    O,
    "openObservedClaudeTranscript",
    [
      "try{returnopenSync(file,",
      "catch(error){",
      "constentry=lookup.getStore()?.get(lexicalPathIdentity(file));",
      "if(entry)publishPathFailure(entry,error);",
      "throwerror;",
    ],
  ],
  [
    O,
    "sampleBoundPath",
    [
      "stat=read();",
      "catch(error){",
      "publishPathFailure(entry,error);",
      "throwerror;",
      'bound.source.stat("path",stat);',
      "returnstat;",
    ],
  ],
  [
    O,
    "publishPathFailure",
    ["for(constboundofentry){", "bound.sampled=true;", "bound.source.pathFailed(error);"],
  ],
  [
    O,
    "observeClaudeTranscriptDescriptor",
    [
      "lookup.getStore()?.get(lexicalPathIdentity(file))",
      'for(const{source}ofentry)source.stat("descriptor",stat);',
    ],
  ],
  [
    O,
    "observeClaudeTranscriptBytes",
    [
      "lookup.getStore()?.get(lexicalPathIdentity(file))",
      "constsources=entry.map(({source})=>source);",
      "constcompare=combinePageByteObservers(sources.map((source)=>source.capturePageByteObserver(stat)));",
      "letpending=start===0?sources:[];",
      "pending=pending.filter((source)=>!source.opening(stat,bytes))",
      "if(pending.length&&position===filled&&filled<CLAUDE_SOURCE_HEAD_BYTES){",
      "observeOpening(prefix.subarray(0,filled));",
      "compare?.(position,bytes);",
    ],
  ],
  [
    C,
    "observeBound",
    [
      "constlineage=slot.lineage;",
      "constbound=lineage?.observed;",
      "!matches(key,lineage.nativeRef)",
      "constcurrent=()=>this.#slots.get(key)===slot&&slot.lineage===lineage;",
      "owner:this,key,file:lineage.file",
      "order:slot.order",
      "newClaudeLogRead(lineage.file,slot,lineage,false,current,()=>{})",
      "read.sample(location,take,true)",
      "read.observeOpeningBytes(position,prefix)",
      "if(!current())return;",
      "!stat||breaksContinuity(lineage.observed,stat)",
      "retire(slot,lineage);",
      "if(current()&&pathLost(error))retire(slot,lineage);",
      "!sameSessionLogSource(bound,stat)",
      "constopening=completeClaudeOpening(prefix);",
      "if(opening&&disprovesOpening(lineage,opening))retire(slot,lineage);",
    ],
  ],
  [
    C,
    "breaksContinuity",
    ["!!previous&&(!sameSessionLogSource(previous,stat)||stat.size<previous.size)"],
  ],
  [
    C,
    "capturePageByteObserver",
    [
      "constlineage=this.#lineage;",
      "constversion=this.#pageVersion;",
      "if(this.attached()&&this.slot.lineage===lineage&&lineage.pageVersion===version)",
      "lineage.observePageBytes?.(position,bytes);",
    ],
  ],
  [
    C,
    "recordStat",
    [
      "constprevious=lineage.observed;",
      "constpreviousVersion=lineage.observedVersion;",
      "lineage.observed=stat;",
      "if(previous===undefined||sameSessionLogVersion(previous,stat))return;",
      "if(previous.size!==stat.size)return;",
      "previousVersion.rejected=true;",
      "lineage.versionConflictThrough=sequence;",
      "notifyPageInvalidations(lineage,previous);",
    ],
  ],
  [
    C,
    "pathLost",
    [
      'return(errorinstanceofUnsafeSessionLogPath||(errorinstanceofError&&"code"inerror&&["ENOENT","ENOTDIR","ELOOP"].includes(String(error.code))));',
    ],
  ],
  [
    C,
    "sample",
    [
      "constobservation=this.slot.tail.then(async()=>{",
      "if(observeOnly&&!this.current())returnread();",
      "this.assertCurrent();",
      "constprevious=this.#lineage.observed;",
      "stat=awaitread();",
      "catch(error){",
      'if(this.current()&&location!=="descriptor"&&pathLost(error))this.#retire();',
      "throwerror;",
      "this.assertCurrent();",
      "breaksContinuity(previous,stat)",
      "this.#retire();",
      "if(observeOnly)returnstat;",
      "this.slot.tail=observation.then(",
    ],
  ],
  [
    B,
    "nativeSource",
    [
      "awaitlog.readCurrent(buffer,filled,size-filled,filled,(count)=>{constend=filled+count;opening??=completeClaudeOpening(buffer.subarray(0,end));if(!opening)return;if(end<size)read.observePartialOpening(opening);elseread.observeOpening(opening,preparingPage);});",
      "if(!bytesRead)return;",
      "filled+=bytesRead;",
    ],
  ],
  [
    P,
    "readTranscript",
    [
      "constread=claudeNativeId?this.claudeBlocks.begin(imageScope,file,cursor===null):undefined;",
      "constopen=()=>openSessionLog(file,read)",
      "constpreparePageSource=(handle:SessionLogSnapshot)=>read&&claudeNativeId?this.claudeBlocks.preparePageSource(read,claudeNativeId,handle):undefined;",
      "letfd=awaitopen();",
      "constoriginalScope=read?.scope;",
      "constpublishedVersion=read?.hasPublishedVersion(fd.opened);",
      "constinitialSource=preparePageSource(fd);",
      "if(prepared&&prepared.source.scope!==originalScope){",
      "if(cursor!==null||publishedVersion)thrownewError(REMOTE_ERROR_CODES.transcriptCursorStale);",
      "constpreparedScope=prepared.source.scope;",
      "awaitfd.close();",
      "fd=awaitopen();",
      "prepared=awaitpreparePageSource(fd);",
      "if(prepared?.source.scope!==preparedScope||!fd.bytesCurrent())",
      "claudeSourceReadBytes:(context.claudeSourceReadBytes??0)+CLAUDE_SOURCE_REOPEN_READ_BUDGET",
      "dependency=this.#capturePageDependency(read,fd.bytesCurrent,cursor===null?fd.opened:undefined);",
    ],
  ],
  [
    B,
    "preparePageSource",
    [
      "awaitnativeSource(read,log,generation.stat,true);",
      "if(!opening){awaitlog.pathStat();throwstaleClaudeLog();}",
      "read.observeOpening(opening,true);",
      "read.bindNativeRef(nativeId);",
    ],
  ],
];

export function auditClaudeSourceCapture({
  read = readClaudeSourceCaptureFile,
  expected = claudeSourceCaptureRegistrations,
} = {}) {
  const missingRegistrations = requiredBridgeSlots.filter(([file, owner, method, count = 1]) => {
    const prefix = `${owner} ${method}(`;
    return (expected.get(file) ?? []).filter((entry) => entry.startsWith(prefix)).length !== count;
  });
  const matched = [];
  const excluded = [];
  const missing = [];
  const additional = [];
  const misplaced = [];
  for (const file of claudeSourceCaptureFiles) {
    const { rows, owners, input } = inventory(file, read(file));
    const classify = (expected, reason) => {
      for (const signature of expected) {
        const index = rows.findIndex((row) => describe(row) === signature);
        if (index < 0) {
          missing.push({ file, signature, reason });
          continue;
        }
        const [{ line }] = rows.splice(index, 1);
        (reason ? excluded : matched).push({ file, line, signature, reason });
      }
    };
    classify(expected.get(file) ?? []);
    for (const [target, reason, expected] of exclusions)
      if (target === file) classify(expected, reason);
    additional.push(...rows.map((row) => ({ file, line: row.line, signature: describe(row) })));
    for (const [target, owner, expected] of shapes) {
      if (target !== file) continue;
      const body = syntax(input, owners.get(owner));
      let position = 0;
      for (const expression of expected) {
        const next = body.indexOf(expression, position);
        if (next < 0) misplaced.push({ file, owner, expression });
        else position = next + expression.length;
      }
    }
  }
  return { matched, excluded, missing, additional, misplaced, missingRegistrations };
}
