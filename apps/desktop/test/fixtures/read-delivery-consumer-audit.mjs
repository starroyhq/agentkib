const backend = "packages/backend/src/";
const desktop = "apps/desktop/electron/";
const codex = backend + "agents/codex/";
const web = desktop + "main/web/";
const coordination = backend + "sessions/read-delivery-coordination.ts";
const service = backend + "sessions/read-delivery-service.ts";
const scope = web + "session-projection.ts";
const delivery = web + "read-delivery.ts";
const source = backend + "sessions/read-delivery-source.ts";
const target = codex + "codex-queue-read-binding.ts";
const native = codex + "codex-native-queue-control.ts";
const capabilities = codex + "codex-cold-capabilities.ts";
const followerEvidence = codex + "codex-follower-read-evidence.ts";
const followerBridge = codex + "codex-follower-bridge.ts";
const follower = codex + "desktop-follower.ts";
const followerSettings = codex + "codex-follower-settings-evidence.ts";
const policy = codex + "codex-native-policy-read.ts";
const leaseProof = backend + "sessions/read-delivery-lease.ts";
const historyProof = backend + "sessions/read-delivery-history.ts";

const routeCase = (title) => ["test/codex-queue-read-route.test.ts", title];
const endToEnd = (title) => ["test/queue-read-egress-regressions.test.ts", title];
const fact = (title) => [
  "test/codex-read-delivery-facts.test.ts",
  `protected Codex delivery facts via paired HTTP > ${title}`,
];
const ledger = (title) => ["test/read-delivery-coordination.test.ts", title];
const plan = (title) => ["electron/main/web/read-delivery-plan.test.ts", title];
const projection = (title) => ["electron/main/web/read-delivery-projection.test.ts", title];
const refusal = (title) => ["electron/main/web/read-request-errors.test.ts", title];
const owner = (title) => [
  "electron/main/web/host-admission.test.ts",
  `host session-control admission by provider and device > ${title}`,
];
const runnerCase = (title) => [
  "test/codex-queue-capability-projection.test.ts",
  `Codex queue capability source agreement > ${title}`,
];
const nativeCase = (scenario) => [
  "test/codex-auto-continue.test.ts",
  `Codex automatic CLI continuation > observes the original native source when reading a hosted queue: ${scenario}`,
];
const limitCase = (stage, action) =>
  fact(`settles quota action ${action} after ${stage} evidence while the queue remains paused`);
const executableCase = (stage, runner) => [
  "test/codex-read-delivery-executable.test.ts",
  `protected Codex CLI evidence via paired HTTP > managed routes > rejects a replaced preflight at ${stage} (${runner}) and accepts a fresh read`,
];
const executableRoundTrip = (stage) => [
  "test/codex-read-delivery-executable.test.ts",
  `retires a published CLI version round trip with the same file at ${stage}`,
];
const followerCase = (title) => [
  "test/codex-read-delivery-follower.test.ts",
  `protected follower capabilities via paired HTTP > ${title}`,
];
const stableFollower = (stage) =>
  followerCase(`keeps capabilities for an unchanged or unrelated follower update at ${stage}`);
const historyCase = (title, transport) => [
  "test/codex-read-delivery-history.test.ts",
  transport ? `protected Codex history policy via ${transport} > ${title}` : title,
];
const policySelectionCase = (title, transport) => [
  "test/codex-read-delivery-policy-selection.test.ts",
  transport ? `Codex policy selection via ${transport} > ${title}` : title,
];
const diskPolicy = (stage, route = "managed") =>
  historyCase(`checks the effective on-disk policy at ${stage} on ${route}`, "paired HTTP");
const settingsCase = (title, transport) => [
  "test/codex-read-delivery-settings.test.ts",
  transport ? `protected follower settings via ${transport} > ${title}` : title,
];
const settingsExecutable = (stage, route = "managed") =>
  settingsCase(`binds the actual catalog executable at ${stage} on ${route}`, "paired HTTP");
const settingsReadback = (stage) =>
  settingsCase(`retires changed and restored settings readback after ${stage}`, "paired HTTP");
const settingsRefresh = (outcome) =>
  settingsCase(`carries the published catalog refresh outcome across PREPARE: ${outcome}`);
const stableExternalLease = (stage) =>
  followerCase(`keeps writer evidence at ${stage} for an unrelated native lease`);
const sizeCase = (scenario) => [
  "test/codex-mixed-queue-size.test.ts",
  `Codex hosted queue size over paired HTTP > preserves native oversize with ${scenario} hosted queue`,
];
const ipc = (title) => ["electron/main/ipc/conversation.test.ts", title];
const runtime = (title) => ["test/local-runtime-service.test.ts", title];
const transport = (kind, title) => [
  "test/read-delivery-transport.test.ts",
  `public Codex evidence via ${kind} > ${title}`,
];
const relay = (title) => [
  "electron/main/web/relay/manager.test.ts",
  `authenticated direct TLS routes > ${title}`,
];

const deleteRoute = (title) => ["electron/main/web/codex-actions.test.ts", title];
const deleteTicket = (title) => ["test/read-delivery-delete-ticket.test.ts", title];
const deleteHost = (title) => ["test/codex-read-delivery-delete-protection.test.ts", title];
const roleOrder = (title) => ["test/role-read-delivery-order.test.ts", title];
const residentCredential = (title, destination) => [
  "test/codex-read-delivery-credentials.test.ts",
  destination ? `resident credentials via ${destination} > ${title}` : title,
];
const deleteAllowed = deleteRoute(
  "projects the same-ticket standalone decision on both paired capability routes",
);
const roleStable = roleOrder(
  "retains role tickets for report-only writes and retires hidden workers only on release",
);
const knownCredential = residentCredential(
  "narrows resident send and settings on initial read of file while keeping independent operations",
);
const credentialHandoff = residentCredential(
  "binds legitimate absence to the original file sample through handoff",
  "paired HTTP",
);

const capabilityConstruction = (title) => ["test/codex-capability-construction.test.ts", title];
const relationCase = (title, destination = "paired HTTP") => [
  "test/codex-read-delivery-directory-relations.test.ts",
  `protected directory relations via ${destination} > ${title}`,
];
function edge(id, dimension, consumer, binding, onLoss, allow, withhold, exception) {
  return {
    id,
    dimension,
    consumer: { path: consumer[0], site: consumer[1] },
    binding,
    onLoss,
    ...(exception && { exception }),
    anchors: [allow, withhold].map(([file, name], index) => ({
      file,
      name,
      effect: index === 0 ? "allow" : "withhold",
    })),
  };
}

const noOldBody = "Discard the successful observation and cancel any unspent tickets.";
const downgrade = endToEnd(
  "authorization during queue reads via http > downgrade at prepare while reading capabilities",
);
const revoked = endToEnd(
  "authorization during queue reads via http > revoke and archive at prepare while reading capabilities",
);
const healthyOwner = owner(
  "consumes both LAN owner-wait observations together on codex when both current",
);
const staleOwner = owner(
  "consumes both LAN owner-wait observations together on codex when stale owner wait",
);
const privateHome = (changed) =>
  routeCase(
    `private Codex queue proof before preparation > carries the original HOME after native reply, changed=${changed}`,
  );
const indexCase = (change) =>
  routeCase(
    `indexed owner-wait at final paired HTTP handoff > delivers queue-list only while the original index survived ${change}`,
  );
const finalPage = (role, outcome, url = "managed") =>
  routeCase(
    `paired HTTP final queue handoff > keeps the original ${role} proof on /${url}/queue: after ticket prepare, native reply, source=${outcome}`,
  );
const order = (mode, scenario) =>
  endToEnd(
    `paired queue delivery via ${mode} > preserves original recipient on codex with ${scenario}`,
  );
const ledgerStable = fact("uses the actual queue ledger at same ledger");
const ledgerReplaced = (phase) => fact(`uses the actual queue ledger at ${phase}`);
const stableGzip = ledger(
  "writes final gzip headers and bytes only while the compressed read is current",
);
const staleGzip = ledger(
  "writes final gzip headers and bytes only while the compressed read is invalidated",
);
const outputLimit = endToEnd(
  "keeps the existing oversized WebSocket response without preparing its ticket",
);

// A row describes an actual consumer and the minimum scope/version it needs. Identical witnesses
// may serve more than one row. Named tests are evidence for the listed transition, not for every
// possible change to the facts grouped under that row.
export const consumerEdges = [
  edge(
    "authorization.device",
    "A",
    [delivery, "bindReadRefusal("],
    "Original paired device, permission, service boot and grant revision for success and refusal.",
    "Revocation returns only access_ended. A changed grant cannot authorize the old result.",
    downgrade,
    revoked,
  ),
  edge(
    "authorization.scope",
    "A",
    [scope, "readScopedCapabilities("],
    "Selected scope route, session, provider and workspace. Scope proof and original grant remain current through prepare.",
    "Reject a missing or superseded scope. Revoke takes precedence over directory and registry errors.",
    endToEnd(
      "original grant on the second directory read via http > codex/capabilities after prepare, row, revoked=false",
    ),
    endToEnd(
      "original grant on the second directory read via http > codex/capabilities after prepare, row, revoked=true",
    ),
  ),
  edge(
    "authorization.retry",
    "A",
    [scope, "allowReadOnlyRefresh"],
    "A still-admitted reader and the original scope, with only the specified full-to-read-only change.",
    "Discard the old group before one new read. Never refresh a revoked, replaced or detached recipient.",
    downgrade,
    revoked,
    "Only an otherwise unchanged reader and scope may retry with narrower controls.",
  ),
  edge(
    "authorization.lan",
    "A",
    [web + "session-history.ts", "function ownerWaitQueue("],
    "LAN legacy route, granted sender, registered workspace and owner device for that wait.",
    "Withhold another device's item, and treat a lost registration or permission as an error rather than an empty list.",
    owner("limits LAN queue reads and cancels to the requesting device's waiting item"),
    owner(
      "checks the original LAN grant after codex owner-wait indexed target lost (revoked=true)",
    ),
    "The LAN legacy list can expose only the caller's own wait. The managed list is unavailable there.",
  ),
  edge(
    "request.identity",
    "I",
    [delivery, "assertReadResultSession("],
    "Private request ID and role, requested session and operation, and the matching session asserted by the result.",
    noOldBody,
    order("http", "out of order"),
    order("http", "swap results"),
  ),
  edge(
    "request.required-roles",
    "I",
    [delivery, "expectOwnerWait()"],
    "The capability request's planned primary role and its separately admitted LAN owner-wait role.",
    "No candidate assembly if either observation is missing, duplicated, mislabeled or belongs to another request.",
    plan(
      "requires a separate observation for an empty owner page when capability projection uses it",
    ),
    plan("will not stage a capability response when the owner observation has wrong request"),
    "A proven empty owner page still contributes one role. The ordinary capabilities route needs no unused owner proof.",
  ),
  edge(
    "version.index",
    "G",
    [target, 'witness.observe("index"'],
    "Session-local catalog identity, provider, visibility, archive, sidechain and availability, including an absent managed row.",
    "The observation retires on a relevant commit and stays retired after restoration to the same value.",
    indexCase("identical scan"),
    indexCase("archive and restore"),
  ),
  edge(
    "version.managed-record",
    "G",
    [target, "function observeCodexQueueTarget("],
    "Relevant managed row, native and workspace identities, released/archived state, and unresolved commands in the session's write order.",
    noOldBody,
    fact("checks the managed binding at prepare: same"),
    fact("checks the managed binding at prepare: native binding"),
  ),
  edge(
    "version.managed-starting-admission",
    "G",
    [
      codex + "session-provider.ts",
      'witness?.observe("queue", () => this.host.controlSessions.has(record.id));',
    ],
    "The cold starting status combines the stored starting snapshot with admission of a live control.",
    "A completed control admission cannot revive an offer that predated a change in membership.",
    fact("checks the managed binding at prepare: same"),
    followerCase("retires persisted startup capabilities at prepare during control admission"),
  ),
  edge(
    "version.managed-starting-publication",
    "G",
    [codex + "session-provider.ts", "publishControlPresence ="],
    "Control admission entry and exit publish to the same guard when a Codex candidate observes starting.",
    "An intervening request can retire an old offer even if it ultimately declines without a storage or native write.",
    fact("retains capability after an unrelated ledger commit at prepare"),
    followerCase("retires persisted startup capabilities at prepare during delete admission"),
  ),
  edge(
    "version.resident-actions",
    "G",
    [codex + "session-provider.ts", "codexQueueCapabilityRunnerFacts("],
    "Original resident runner and session; owning turn, run and compaction state, live reason, stop readiness, settings confirmation and native queue support.",
    "Do not deliver old stop or steer authority after the round finishes. Independent ledger commits leave it valid.",
    fact("retains capability after an unrelated ledger commit at prepare"),
    fact("rejects an old running capability after the resident round completes at prepare"),
  ),
  edge(
    "version.follower-state",
    "G",
    [followerEvidence, 'witness.observe("queue", () =>'],
    "The current follow bridge and the selected thread's published state and action predicates.",
    "Reject capabilities from the previous running or idle state while allowing same-value updates.",
    stableFollower("read"),
    followerCase("retires capabilities when the followed state changes at read on managed"),
  ),
  edge(
    "version.follower-publication",
    "G",
    [followerEvidence, "writeReadDeliveryFacts(dataDir, publish);"],
    "Relevant follower facts publish in the write order shared by the original read and its prepared ticket.",
    "A transition permanently retires earlier evidence even after the follower returns to an equal projection.",
    stableFollower("read"),
    followerCase("retires read capabilities after follower round trip"),
  ),
  edge(
    "version.follower-bridge",
    "G",
    [followerBridge, "publishCodexFollowerCapabilityFacts(this);"],
    "The bridge invalidates capability evidence when it publishes new state for the selected thread.",
    "Do not deliver the earlier idle offer after the followed thread starts running.",
    stableFollower("prepare"),
    followerCase("retires capabilities when the followed state changes at prepare on codex"),
  ),
  edge(
    "version.follower-connection",
    "G",
    [
      followerBridge,
      "connection.onDisconnected?.(() => publishCodexFollowerCapabilityFacts(bridge));",
    ],
    "The originally observed follower connection remains live even when a successor would report the same state.",
    "Reject the ticket on disconnect before a following connection can publish a replacement view.",
    stableFollower("prepare"),
    followerCase("retires prepare capabilities after follower disconnect"),
  ),
  edge(
    "version.follower-handoff-order",
    "G",
    [followerEvidence, "const pending = (previous ? previous.then(retry) : retry())"],
    "An observed transition waits for the same guard already owned by an in-progress handoff.",
    "Only a handoff already ordered before publication may finish; a stale prepared ticket cannot resume after publication.",
    followerCase("lets the handoff holding the guard finish before publishing a disconnect"),
    followerCase("waits for the guard before publishing follower disconnect"),
  ),
  edge(
    "version.follower-presence",
    "G",
    [follower, 'witness.observe("queue", present);'],
    "The original capability observes whether its thread has an attached and connected follower, including the absence of a bridge.",
    "An already published owner meeting the same thread invalidates a cold capability snapshot.",
    stableExternalLease("read"),
    followerCase(
      "retires missing follower evidence at prepare on codex when the owner starts answering",
    ),
  ),
  edge(
    "version.follower-first-attachment",
    "G",
    [follower, "const attached = publishCodexReadFacts(this.dependencies.dataDir, sessionId"],
    "First connection publication is ordered against a previously issued cold capability for the same thread.",
    "An older cold result cannot survive observed follower attachment and later refresh.",
    stableExternalLease("prepare"),
    followerCase(
      "retires missing follower evidence at read on managed when the owner starts answering",
    ),
  ),
  edge(
    "version.native-writer",
    "G",
    [
      codex + "codex-writer-ownership.ts",
      'witness.observe("queue", () => fact(this.#observed.get(id)));',
    ],
    "The cold result carries the actual sampled writer ownership and retains it independently of the standby cache.",
    "A known acquisition or release retires a captured writer state even if the thread later returns to the same state.",
    stableExternalLease("read"),
    followerCase("retires writer evidence across an observed lease round trip at prepare"),
  ),
  edge(
    "version.desktop-handoff-app",
    "G",
    [follower, 'else witness.observe("queue", () => this.#handoffAppRunning);'],
    "The app-running observation controls handoff attachments when a waiting entry independently controls send.",
    "An observed stop retires a cold handoff projection even while the original thread lease remains held.",
    stableExternalLease("prepare"),
    followerCase("retires owner handoff attachments when the app stops at prepare"),
    "Before a new app-running observation, the external process can stop without providing a synchronously checkable transition.",
  ),
  edge(
    "version.native-history-policy",
    "G",
    [policy, "generation === decision.generation"],
    "Session-local effective history policy is bound to its original observed generation, including a denied result.",
    "An observed policy change and restoration never authorizes the previous offer.",
    diskPolicy("read", "codex"),
    historyCase("retires a policy observed to change and then restore at prepare", "paired HTTP"),
  ),
  edge(
    "version.follower-settings-readback",
    "G",
    [followerSettings, "await publishCodexReadFacts(readback.dataDir, readback.sessionId"],
    "The result from the selected owner and bridge is ordered against prepared capabilities before the new result can be observed.",
    "A contradictory model or effort report and a later restoration permanently retire the old settings capability.",
    settingsRefresh("same"),
    settingsReadback("prepare"),
  ),
  edge(
    "version.follower-settings-catalog",
    "G",
    [followerSettings, "source.state.result === catalog.verdict"],
    "The effective model catalog comes from the exact source key and its published nonempty or confirmed-empty epoch.",
    "A successfully refreshed empty catalog invalidates the previously offered settings capability. An identical refresh keeps it current.",
    settingsRefresh("same"),
    settingsRefresh("empty"),
  ),
  edge(
    "version.follower-settings-forced-preflight",
    "G",
    [followerSettings, "this.#catalog.refresh(source.key, load, publish)"],
    "A settings preflight always reads its own native catalog and publishes its same-source result.",
    "A confirmed empty catalog or different provider retracts the prior offer; an unsupported model alone does not.",
    settingsCase("shares forced catalog removed-model after prepare on managed", "paired HTTP"),
    settingsCase("shares forced catalog empty after prepare on managed", "paired HTTP"),
  ),
  edge(
    "version.follower-settings-catalog-order",
    "G",
    [codex + "codex-catalog-cache.ts", "if (running && !force) return running;"],
    "A forced load waits its turn behind an earlier same-key refresh but must make an independent native read.",
    "The first reply cannot answer the forced preflight or overwrite a new physical generation.",
    settingsCase(
      "serializes forced preflight after an in-flight same-key refresh and uses its own response",
    ),
    settingsCase(
      "discards a late refresh from a replaced source without poisoning a fresh physical generation",
    ),
  ),
  edge(
    "version.follower-settings-eviction",
    "G",
    [followerSettings, "#sources = new Map<string, WeakRef<CatalogOwner>>()"],
    "Cache entries and live observations retain their semantic owners independently of catalog eviction.",
    "Eviction cannot restore a previously retired qualifier or invalidate unrelated source keys.",
    settingsRefresh("same"),
    settingsCase(
      "retires every matching thread and preserves other keys and live evidence across catalog eviction",
    ),
  ),
  edge(
    "version.follower-settings-provider",
    "G",
    [followerSettings, "provider !== expectedProvider"],
    "The actual catalog program's config must agree with the selected native model provider separately from model count.",
    "A confirmed provider contradiction withdraws the original offer even if every model identifier is unchanged.",
    settingsRefresh("same"),
    settingsRefresh("provider-change"),
  ),
  edge(
    "version.ledger-capabilities",
    "G",
    [target, "row?.snapshot?.settingsStaged === true"],
    "Capability-only ledger predicates of the session: adoption, staged/start state, confirmed policy, goal presence/status and non-delete uncertainty.",
    "A relevant write invalidates the old offer. A new, still admitted read can report the new restricted capability.",
    fact("retains capability after an unrelated ledger commit at prepare"),
    fact("invalidates a goal grant when the persisted goal changes after prepare"),
  ),
  edge(
    "version.limit-actions",
    "G",
    [codex + "usage-limits.ts", "observeContinueCapabilities("],
    "Capability-only cancel/continue predicates derived from the current hold and runtime boot. List reads use the hold independently for pause.",
    "A changed arm/cancel predicate invalidates the old capability, even if a quota hold still exists.",
    limitCase("read", "stable"),
    limitCase("read", "cancel"),
  ),
  edge(
    "version.limit-projection",
    "G",
    [
      codex + "session-provider.ts",
      "capabilities ? this.#usageLimits.observeContinueCapabilities(id)",
    ],
    "The capability witness reads both actions separately from the held-quota predicate used by queue lists.",
    "A prepared capability cannot survive rearming the limit, although the queue is still paused.",
    limitCase("prepare", "stable"),
    limitCase("prepare", "continue"),
  ),
  edge(
    "version.limit-publication",
    "G",
    [
      codex + "usage-limits.ts",
      'queueReadFactsChanged(this.dependencies.dataDir, "queue", [sessionId])',
    ],
    "The committed limit update publishes before delivery, even when the queue's pause flag stays unchanged.",
    "Once a published action changes, returning to the same action values cannot revive the original read.",
    limitCase("read", "stable"),
    limitCase("read", "round trip"),
  ),
  edge(
    "version.host-queue",
    "G",
    [codex + "codex-host-queue.ts", "readPlan("],
    "Session-scoped host queue, boot, active work, pause source, relevant quota, and current native/hosted policy.",
    "Discard the entire mixed page on target or source loss, preserving pending work and pause in storage.",
    ledgerStable,
    ledgerReplaced("prepare"),
  ),
  edge(
    "version.personal-wait",
    "G",
    [native, "function readCodexOwnerWaitQueue"],
    "Persisted or indexed original waiting request, device, owner, delivery phase, pause and runtime boot.",
    "Do not reveal a stale personal row or reinterpret an unverifiable empty observation as proof of absence.",
    healthyOwner,
    staleOwner,
  ),
  edge(
    "version.cli-preflight",
    "G",
    [service, "!readDeliveryObservationCurrent(evidence, true)"],
    "The capability read retains its own preflight evidence and rejects a retired result before any ticket is offered.",
    "Reject a changed CLI without substituting the result of a newer preflight into the original capability response.",
    executableCase("read", "cold"),
    executableRoundTrip("read"),
  ),
  edge(
    "version.cli-preflight-publication",
    "G",
    [codex + "codex-runtime-preflight.ts", "this.#settled = { fingerprint, check, evidence };"],
    "The checked version and its observations publish together in the same order as prepared reads.",
    "Do not revive the previous capability after the CLI changes and then returns to the original version.",
    executableCase("prepare", "cold"),
    executableRoundTrip("prepare"),
  ),
  edge(
    "version.commit-order",
    "G",
    [coordination, "function takeReadDeliveries"],
    "Read witness plus corresponding ordered writer commit, with publication or rollback under the same authority.",
    "Unknown or relevant committed changes invalidate any affected observations, including ones without tickets yet.",
    ledger(
      "delivery order and ownership > keeps valid candidates through a confirmed rollback and an unrelated commit",
    ),
    ledger(
      "read delivery coordination > retires an old unregistered candidate after an unknown commit and later committed",
    ),
  ),
  edge(
    "source.workspaces",
    "S",
    [target, "function codexQueueLocation("],
    "Original registered and ledger workspace entries, their resolved physical identity, and the chosen workspace scope.",
    "Refuse a moved target or an unresolvable workspace, even if the session ID is unchanged.",
    fact("rechecks the registered workspace around a retained execution directory: same"),
    fact("rechecks the registered workspace around a retained execution directory: replaced"),
  ),
  edge(
    "source.home",
    "S",
    [target, "function codexQueueHome("],
    "Configured and recorded HOME entry, canonical target and physical identity from the original read.",
    "Refuse physical HOME replacement after READ or PREPARE without preparing a replacement result from the old observation.",
    finalPage("HOME", "stable"),
    finalPage("HOME", "replaced"),
  ),
  edge(
    "source.execution-directory",
    "S",
    [target, "function captureCodexQueueRead("],
    "Original verified execution directory entry and physical identity, rechecked again after native or close waits.",
    "Discard the page, preserving the witnessed unverified reason when the original path refers to a new entity.",
    finalPage("HOME", "stable"),
    fact("keeps the execution directory refusal when a cold connection closes"),
  ),
  edge(
    "source.cli-preflight-input",
    "S",
    [codex + "codex-runtime-preflight.ts", "captureReadDeliveryExecutables(result.evidence)"],
    "The path and physical CLI evidence that determined the version check, including lookups that did not yield a CLI.",
    "Cancel the original response after lookup identity or content changes and let a fresh read report its own result.",
    executableCase("handoff", "resident"),
    executableCase("read", "cold"),
  ),
  edge(
    "source.cli-preflight-handoff",
    "S",
    [source, "assertReadDeliveryExecutables(proof)"],
    "The private host observation accompanies the response to the last synchronous delivery check.",
    "Refuse an old response if the executable has changed at handoff, without running the CLI under the lock.",
    executableCase("handoff", "resident"),
    executableCase("handoff", "cold"),
  ),
  edge(
    "source.native-writer-lease-handoff",
    "S",
    [source, "assertReadDeliveryLease(source.nativeLease);"],
    "The actual lease used for the writer's free or held state accompanies the original lease entry and directory identity through the last check.",
    "Refuse an old capability if the same lease changes before handoff, even if its file remains present.",
    stableExternalLease("prepare"),
    followerCase("retires writer evidence at handoff after an external lease release"),
  ),
  edge(
    "source.native-writer-lease-observation",
    "S",
    [leaseProof, "const held = existingFileLeaseBusy(entry);"],
    "An existing writer-lock file proves only its physical source. The observation must also test whether a real lease is held.",
    "Reject both directions of a lease transition against the original capability, while a different thread's lease leaves it current.",
    stableExternalLease("read"),
    followerCase("retires writer evidence at handoff after an external lease acquire"),
  ),
  edge(
    "source.owner-handoff-deadline",
    "S",
    [follower, "captureReadDeliveryDeadline(until, blocked);"],
    "A negative handoff result also consumes the deadline for the last unsuccessful handoff.",
    "The previous blocked verdict cannot survive its deadline when the same app, writer and waiting item become eligible.",
    stableExternalLease("prepare"),
    followerCase("retires owner handoff attachments when the cooldown ends at handoff"),
  ),
  edge(
    "source.native-history-rollout",
    "S",
    [source, "[source.nativeHistory, source.aliasHistory]"],
    "The real selected rollout, verification anchors and relevant append suffix accompany the cold capability.",
    "Withhold a retired policy after the ticket is spent. Ordinary assistant text does not alter the policy proof.",
    diskPolicy("prepare", "codex"),
    diskPolicy("handoff"),
  ),
  edge(
    "source.native-history-index",
    "S",
    [historyProof, "observeReadDeliveryHistoryIndex("],
    "The native index and related inputs select the original rollout even if the old rollout itself is still readable.",
    "Refuse when a different native rollout replaces the selected source while the original file is intact.",
    diskPolicy("read"),
    historyCase(
      "withholds a policy from the old selected rollout even while that file remains usable",
    ),
  ),
  edge(
    "source.native-history-writable-root",
    "S",
    [historyProof, "function assertReadDeliveryHistory("],
    "The effective policy includes physical targets of the configured writable-root entries.",
    "Refuse when a root alias changes while the rollout identity and its policy text are unchanged.",
    diskPolicy("read"),
    historyCase("rejects a retired native writable-root alias without requiring a transcript edit"),
  ),
  edge(
    "source.native-history-absence",
    "S",
    [policy, "captureReadDeliveryHistory({"],
    "A negative historical policy can be bound to proved missing or otherwise unconfirmed input.",
    "An unavailable offer cannot survive the selected history becoming readable and sufficient.",
    diskPolicy("read"),
    historyCase("does not keep an unavailable policy after the missing rollout becomes readable"),
  ),
  edge(
    "source.native-history-confirmed-version",
    "S",
    [policy, "observeExactReadDeliveryRollout(version.file)"],
    "An explicit confirmed policy and workspace consent association require the exact version of the selected rollout.",
    "Even a non-policy append retires a confirmation that belongs to an earlier exact rollout version.",
    diskPolicy("read"),
    historyCase("retires an exactly confirmed policy when its rollout version changes"),
  ),
  edge(
    "source.native-history-policy-selection",
    "S",
    [target, "readCodexPolicyReselection("],
    "One staged, authorized and valid local choice can resolve uncertain history; compare the same pure selection meaning before publishing.",
    "A reselected or withdrawn permission invalidates an older snapshot. Pure revision changes preserve its verdict.",
    policySelectionCase(
      "keeps confirmed native policy eligible when an unused local choice changes",
    ),
    policySelectionCase(
      "invalidates a changed effective ledger policy at prepare on codex",
      "paired WebSocket",
    ),
  ),
  edge(
    "version.native-history-workspace-attachment",
    "G",
    [policy, "attachmentPending(record.id)"],
    "The policy's in-memory attachment publishes under the existing guard with its bound generation.",
    "Completed attach and release revoke related evidence, while same-value attachment leaves a healthy ticket. An earlier handoff wins over a queued change.",
    policySelectionCase("publishes attachments only after the earlier handoff releases its guard"),
    policySelectionCase(
      "orders completed policy attachments at prepare on managed",
      "desktop direct",
    ),
  ),
  edge(
    "source.follower-settings-executable",
    "S",
    [followerSettings, "captureReadDeliverySettings({"],
    "Settings evidence captures the actual catalog executable as selected by the follower, including a missing entry distinct from CLI preflight.",
    "A replacement, removal or reappearance of the actual catalog program cancels the captured positive or negative projection.",
    settingsExecutable("read", "codex"),
    settingsExecutable("handoff"),
  ),
  edge(
    "source.follower-settings-configuration",
    "S",
    [followerSettings, 'path.join(home, "config.toml")'],
    "Actual config and relevant current project config accompany the catalog proof before PREPARE and at handoff.",
    "Do not publish old model authority after replacing its configuration source.",
    settingsExecutable("prepare"),
    settingsCase("retires the catalog input when config.toml changes at handoff"),
  ),
  edge(
    "source.follower-settings-credential",
    "S",
    [followerSettings, "sampleCodexCredentialFile(home)"],
    "The catalog is bound to local credential-file identity and absence, without reading secret contents.",
    "An account file appearing or changing prevents use of a response produced against the old observation.",
    settingsExecutable("prepare", "codex"),
    settingsCase("retires the catalog input when auth.json changes at handoff"),
  ),
  edge(
    "source.native-directory",
    "S",
    [native, "function readNativeQueueThread("],
    "Original native connection, native thread and physical directory. Alias comparison uses physical identity.",
    "Do not splice pages from a second thread, sibling directory or descendant when it changes the physical source.",
    nativeCase("physical directory alias"),
    nativeCase("changed to sibling"),
  ),
  edge(
    "source.resident-identity",
    "S",
    [native, "function assertResidentQueueBinding("],
    "Resident connection and thread, the startup HOME and verified native directory, even when the native queue is unsupported.",
    "Lists preserve the established source refusal. From an initially proven negative source, revoke dependent capability offers.",
    runnerCase(
      "resident Codex 0.147.0 > withdraws every dependent feature when the HOME is already invalid",
    ),
    runnerCase(
      "resident Codex 0.167.0 > withdraws every dependent feature when the thread is already invalid",
    ),
    "A positively identified unsupported resident may skip only the native page operation.",
  ),
  edge(
    "source.database-observation",
    "S",
    [target, "captureReadDeliveryStorage("],
    "Actual shared catalog DB at opening and the Codex ledger observed before consumption, each with both parent directory and file identity or a proven absence.",
    "Do not stage a candidate or take a ticket when an original database's physical identity is lost after the read.",
    ledgerStable,
    ledgerReplaced("read"),
  ),
  edge(
    "source.managed-ledger",
    "S",
    [source, "function assertReadDeliverySource("],
    "Physical ledger evidence from the original read carried through prepare and checked in the final commit gate, separately from row versions.",
    "Missing or replaced ledger invalidates the page regardless of a current coordination file or unchanged directories.",
    ledgerStable,
    ledgerReplaced("handoff"),
    "In-place unrelated commits are allowed while all session facts remain valid.",
  ),
  edge(
    "source.index-file",
    "S",
    [backend + "store.ts", "function readIndexIdentity("],
    "The opened catalog database and its original directory entry; separate from row-level visibility and session binding.",
    "Disallow the originally read result after a physically replaced index, even when the opened database still has its old rows.",
    fact("invalidates an opened index when its published file changes at prepare"),
    fact("invalidates an opened index when its published file changes at handoff"),
  ),
  edge(
    "read.full-or-partial",
    "R",
    [native, "function readNativeQueuePage("],
    "A normal page, or a genuine temporary page failure with independently current host data and same-thread directory reconfirmation.",
    "Fail closed for a definite refusal or a failed or mismatched native reconfirmation. A partial page cannot attest to completeness.",
    nativeCase("stable source"),
    nativeCase("failed directory recheck"),
  ),
  edge(
    "read.oversize",
    "R",
    [codex + "codex-host-queue.ts", "readPlan("],
    "Complete native result, explicit oversize, or proven partial result before mixing with scoped host items.",
    "Return queue_too_large and prepare zero success tickets even when the host queue has its own pause or work.",
    sizeCase("paused-empty"),
    sizeCase("paused-with-item"),
  ),
  edge(
    "read.personal-oversize",
    "R",
    [native, "function readCodexOwnerWaitQueue"],
    "The original resident native page and the authorized personal waiting item share one bounded result.",
    "A known overflow prevents publication of both sources even though the personal waiting item is confirmed.",
    sizeCase("paused-empty"),
    [
      "test/codex-mixed-queue-size.test.ts",
      "preserves native oversize when a resident queue also holds a personal waiting item",
    ],
  ),
  edge(
    "read.original-refusal",
    "R",
    [capabilities, "function projectQueueObservation"],
    "The first typed refusal of the original entity, affecting the whole read or only its declared capability subset.",
    "Retain the code while the original refusal remains current. A later negative or recovery cannot authorize the stale response.",
    runnerCase(
      "indexed personal waiting item > preserves the original source refusal when the directory is an absent",
    ),
    runnerCase(
      "invalidates an original negative capability when its directory recovers before preparation",
    ),
  ),
  edge(
    "projection.rows",
    "P",
    [web + "read-delivery-projection.ts", "function matchesQueueRow("],
    "Original row content and ID, attachments, action validity, optional item state, pause status and accepted incompleteness.",
    "Reject a conflicting row or flags that are unsupported by the original page. No new ticket for a modified view.",
    projection(
      "keeps legitimate user text and derives the partial claim from the proven source and page",
    ),
    projection("rejects data and fields unrelated to the observed list"),
  ),
  edge(
    "projection.pause-reason",
    "P",
    [web + "read-delivery-projection.ts", 'view.reason === (target.role === "queue"'],
    "Published pause reason from the original paused queue observation, scoped to its queue read role.",
    "Require the exact known reason before reserving a ticket; omit unsupported details and owner-wait metadata.",
    sizeCase("paused-after-person-stop"),
    plan("cannot authorize a changed queue pause reason from the returned read object"),
  ),
  edge(
    "projection.capability-scope",
    "P",
    [web + "read-delivery-projection.ts", "function proveReadProjection("],
    "Primary capability observation, current reader, and matching features. A valid negative source cannot support a positive dependent feature.",
    "Prohibit a stale grant or unmatched capability. Retain independent authorized functions when their observations remain current.",
    downgrade,
    projection(
      "allows a limited capability only when the projected queue features are unavailable",
    ),
  ),
  edge(
    "projection.nullable-location",
    "N",
    [web + "read-delivery-projection.ts", "function publicCapabilities("],
    "Explicitly nullable execution location is a lawful Codex public state; every other field keeps its own validation.",
    "Reject unexplained fields or nonpublic encodings; preserve the legitimate value when the source has the same null.",
    transport("http", "keeps cold capabilities with a null execution location on codex"),
    projection(
      "accepts an explicitly unlocated runtime without weakening field or observation checks",
    ),
  ),
  edge(
    "disclosure.error-origin",
    "N",
    [service, "async #read("],
    "Current private reply, original typed refusal, actual reader, and the public error contract.",
    "Ordinary native errors map to a safe 500 even when their text resembles a public code. True revocation remains 401.",
    refusal("preserves a previously unseen host code in the conflict category"),
    transport("ws", "distinguishes private read failures by origin on managed"),
    "Legacy classification applies only to an unprotected older host path; it cannot manufacture a witness for the current reply.",
  ),
  edge(
    "disclosure.payload",
    "N",
    [web + "read-delivery-projection.ts", "function publicQueueRow("],
    "Declared public field shapes and their observed data, excluding private identities and test-only or arbitrary error details.",
    "Deny the entire output and construct an independent safe error at the original receiver.",
    projection(
      "keeps legitimate user text and derives the partial claim from the proven source and page",
    ),
    projection("rejects data and fields unrelated to the observed list"),
  ),
  edge(
    "ticket.private-dispatch",
    "T",
    [service, "withinCollectionBudget("],
    "The outer channel and original private request metadata, plus the strictly parsed inner host arguments.",
    "A bad outer request or different connection cannot obtain a current ticket. RPC metadata does not become public session input.",
    [
      "test/attached-read-delivery-runtime.test.ts",
      "receives and spends a prepared Codex queue read through the attached runtime",
    ],
    runtime("binds prepared Codex queue reads to their admitted runtime connection"),
  ),
  edge(
    "ticket.prepare",
    "T",
    [service, "async #read("],
    "Original scope, physical facts, candidate request and connection. Prepare binds that same observation to actual output bytes.",
    "No valid preparation after expiration, late witness loss or wrong connection. Discard the staged output.",
    privateHome(false),
    privateHome(true),
  ),
  edge(
    "ticket.group",
    "T",
    [coordination, "function takeReadDeliveries"],
    "Expected complete role set, source identity, slot, binding and deadline for each role; every member matches before any is spent.",
    "A mismatch in any member withholds the entire response and cannot spend a different group's valid slot.",
    healthyOwner,
    ledger("refuses a mismatched second binding without spending either compound response"),
  ),
  edge(
    "ticket.immutable-payload",
    "T",
    [delivery, "function bindStagedReadProjection("],
    "Immutable final body, status, compressed bytes, response headers or frame from the original request attempt.",
    "Changed memory or destination cannot override the final bytes. No replay after one handoff attempt, even on write failure.",
    plan("hands off the prepared projection independently of later in-memory response state"),
    plan("does not attempt another transport write if the first write throws after beginning"),
  ),
  edge(
    "exit.http",
    "T",
    [delivery, "function sendStagedHttpRead("],
    "Original HTTP response, authority, request, immutable gzip or plaintext bytes and headers, resolved in the final synchronous section.",
    "Discard the prebuilt successful body when any required fact expires; use the original live channel for any permissible refusal.",
    stableGzip,
    staleGzip,
  ),
  edge(
    "exit.websocket",
    "T",
    [web + "managed-websocket.ts", "deliverStagedRead("],
    "Original live socket, frame identifier, authorized paired request and final serialized frame.",
    "No success after a socket change, authorization loss or oversize. Oversize withholds preparation and preserves the 502 frame contract.",
    order("ws", "out of order"),
    outputLimit,
  ),
  edge(
    "exit.renderer",
    "T",
    [desktop + "main/ipc/conversation.ts", "options.assertTrustedRenderer(event)"],
    "Original Electron sender window, frame and navigation generation, bound before the desktop Promise settles.",
    "Do not resolve a reply to another document after the old sender navigates.",
    ipc(
      "rechecks the original renderer before settling a /codex/queue refusal after navigation=false",
    ),
    ipc(
      "rechecks the original renderer before settling a /codex/queue refusal after navigation=true",
    ),
  ),
  edge(
    "exit.local-and-attached",
    "T",
    [web + "local-desktop.ts", "destination?.handoff(response)"],
    "Actual desktop promise or trusted backend channel, fixed response object or frame, original originating request.",
    "No return from a superseded protected local request or after publishing the handoff terminal outcome.",
    order("desktop", "out of order"),
    order("desktop", "swap tickets"),
  ),
  edge(
    "exit.relay",
    "T",
    [web + "relay/forwarding.ts", "function forwardPairedIngress("],
    "Original TLS ingress and its authorized HTTP response or upgraded WebSocket, with no reserialization outside the delivery gate.",
    "Do not keep a response alive after the paired ingress loses the delivery permit.",
    relay("settles queue reads at the real direct TLS HTTP response and WebSocket frame"),
    relay("settles queue reads at the real relay TLS HTTP response and WebSocket frame"),
  ),
  edge(
    "exit.finish",
    "T",
    [delivery, "function handoffReadOnce"],
    "Once-only handoff state for the original response and final disposition used by request tracing.",
    "After a failed handoff starts, terminate and record the actual failure without another transport write.",
    stableGzip,
    plan("does not attempt another transport write if the first write throws after beginning"),
  ),
  edge(
    "authorization.delete-proof-required",
    "A",
    [scope, "function requiresStandaloneDelete("],
    "Original non-LAN paired device with organize but no manage grant, admitted workspace and enabled controls.",
    "An older capability producer may not bypass required proof or fall back to a second catalog.",
    deleteAllowed,
    deleteRoute("refuses capability delivery from a host without the private delete-proof version"),
  ),
  edge(
    "authorization.scoped-delete-proof",
    "A",
    [scope, "async function readScopedCapabilities("],
    "Original scoped routing proof plus the organize-only device's target-specific delete verdict.",
    "Do not make the managed or Codex scoped route depend on a second directory read or accept a verdict from another candidate.",
    deleteRoute(
      "requires the original delete verdict on the scoped capability route without a catalog read",
    ),
    deleteRoute("refuses a standalone capability with another candidate delete evidence"),
  ),
  edge(
    "identity.delete-proof",
    "I",
    [delivery, "readDeliveryDeleteProof(candidate.deleteProof, candidate.id)"],
    "Targeted mode, capability request and exactly that candidate's verdict; no standalone catalog authorization.",
    "Missing or foreign proof rejects the entire read before PREPARE.",
    deleteAllowed,
    deleteRoute("refuses a standalone capability with another candidate delete evidence"),
  ),
  edge(
    "ticket.delete-verdict",
    "T",
    [service, "sameReadDeliveryDeleteProof(input.deleteProof, handoff.deleteProof)"],
    "Original capability candidate, verdict, service connection and the final binding.",
    "Cannot prepare a changed, missing, cancelled or previously prepared verdict.",
    deleteTicket(
      "prepares the original delete verdict only once on its original private connection",
    ),
    deleteTicket("withholds a protected ticket if the delete verdict is replaced or omitted"),
  ),
  edge(
    "projection.delete-verdict",
    "P",
    [web + "read-delivery-projection.ts", 'deleteProof.decision === "independent"'],
    "Public bytes permit deletion only when the original supported operation was independently verified.",
    "A protected or unverified role must restrict delete alone; unauthorized positive projection rejects the whole candidate.",
    projection("allows standalone delete only when the capability proof confirms independence"),
    projection("rejects a projection that ignores a protected delete proof"),
  ),
  edge(
    "source.delete-role",
    "S",
    [backend + "sessions/capability-delete-protection.ts", "hasAssignedIdentity(db, ids)"],
    "Fixed candidate target, workspace and all matching canonical or reverse identities, including persisted hidden roles.",
    "A protected or unverifiable target cannot yield independent. A source/target mismatch retires the read.",
    deleteHost(
      "proves target independence and persisted hidden roles through the with-target host route",
    ),
    deleteHost(
      "retains unchanged title evidence, revokes on assignment before handoff, and never resurrects it",
    ),
  ),
  edge(
    "version.delete-managed-alias",
    "G",
    [
      backend + "sessions/managed-delete-protection-change.ts",
      "return prepareRoleReadChanges(dataDir, keys);",
    ],
    "A previously missing or existing reverse native claimant, observed from before the candidate's first lookup.",
    "Invalidate an old candidate when the relevant claimant changes, including a change and return before target binding.",
    deleteHost(
      "proves target independence and persisted hidden roles through the generic host route",
    ),
    deleteHost("rejects managed reverse-claim ABA before the original lookup can bind"),
  ),
  edge(
    "version.delete-indexed-alias",
    "G",
    [backend + "sessions/delete-protection-index.ts", "prepareRoleReadChanges("],
    "Commit-projected membership and native identities in the original indexed directory.",
    "Reverse claimant insertion, removal or attribution change invalidates the pending proof even before binding.",
    deleteHost(
      "retains unchanged title evidence, revokes on assignment before handoff, and never resurrects it",
    ),
    deleteHost("rejects indexed reverse-claim ABA before the original lookup can bind"),
  ),
  edge(
    "exit.delete-native-alias",
    "T",
    [source, "source.aliasHistory"],
    "The original native index and bounded physical rollout evidence from which the alias was proven.",
    "Changed selector or relevant rollout makes an earlier independent verdict unusable.",
    deleteHost("retires native selector and rollout header proof before PREPARE"),
    deleteHost("rechecks a second native alias after spending the ticket and before handing off"),
  ),
  edge(
    "version.delete-role-assignment",
    "G",
    [backend + "orchestration-registry.ts", "publishReadRoles();"],
    "Actual protection identity changes at committed assignment, unassignment or deletion, including hidden members and late target binding.",
    "Invalidate relevant proposed and prepared reads; reverting the assignment cannot restore an old observation.",
    roleStable,
    roleOrder(
      "retires affected and late-bound role observations on ordinary role writes even after ABA",
    ),
  ),
  edge(
    "version.delete-lead-transfer",
    "G",
    [
      backend + "orchestration/lead-transfer.ts",
      "commitReadDeliveryFacts(database, dataDir, publishReadRoles)",
    ],
    "Original and replacement lead and both affected membership sets; the transfer COMMIT shares the delivery order.",
    "A new transfer invalidates either lead and related members. Receipt replay and unrelated reads retain valid evidence.",
    roleStable,
    roleOrder(
      "commits lead transfer behind the delivery gate and invalidates both sides and hidden members",
    ),
  ),
  edge(
    "source.resident-credentials",
    "S",
    [codex + "session-provider.ts", "runner.credentials.capabilityRefusal(this)"],
    "Original resident launch credentials and a coherent current file sample, including legitimate absence.",
    "A changed version restricts send and settings. Failed samples use session-unavailable. Stop and queue controls stay independent.",
    residentCredential(
      "keeps an original running turn stoppable after an observed credential replacement",
    ),
    knownCredential,
  ),
  edge(
    "version.resident-credential-sample",
    "G",
    [codex + "codex-runner-credentials.ts", "trackUntilClosed("],
    "Same-HOME file samples already consumed by resident, model catalog, quota or control reads.",
    "Publish material changes before releasing a dependent candidate. An observed round trip never restores the old ticket.",
    residentCredential(
      "retires a credential round trip observed by same-HOME catalog sampling only",
      "paired WebSocket",
    ),
    residentCredential("retires an observed credentials round trip through prepare", "paired HTTP"),
  ),
  edge(
    "version.resident-credential-pending",
    "G",
    [codex + "codex-runner-credentials.ts", "capabilityRefusal("],
    "Protected capability publication respects an already occupied delivery guard and pending known credential changes.",
    "Refuse the protected read promptly. The internal read can show the changed restrictions and preserve stop and queue controls.",
    residentCredential(
      "keeps an original running turn stoppable after an observed credential replacement",
    ),
    residentCredential(
      "refuses delivery while a credential change awaits the guard without blocking internal reads",
    ),
  ),
  edge(
    "version.resident-account-update",
    "G",
    [codex + "codex-runner-credentials.ts", "accountUpdated("],
    "Trusted account identity signal, published in the same order as tickets and account observations.",
    "Retire older account-dependent observations; workspaceRoutingReady is not an identity change.",
    residentCredential(
      "binds legitimate absence to the original file sample through prepare",
      "paired HTTP",
    ),
    residentCredential(
      "retires identity notifications without treating routing-only readiness as identity",
      "paired HTTP",
    ),
  ),
  edge(
    "exit.resident-credentials",
    "T",
    [source, "source.credentialFiles"],
    "Original credential-file identity or verified absence, synchronously checked at the last trusted handoff.",
    "Do not emit the old capability if the file changed even after spending the ticket.",
    residentCredential(
      "binds legitimate absence to the original file sample through prepare",
      "paired WebSocket",
    ),
    credentialHandoff,
  ),
  edge(
    "request.capability-construction",
    "I",
    [backend + "sessions/read-delivery-capability.ts", "claim.output !== output"],
    "The original protected provider route seals its computed object. The scope envelope may carry exactly that object.",
    "Reject a raw, copied, or substituted capability body before it can register or consume a ticket.",
    capabilityConstruction(
      "admits only the exact capability result produced by the original observation",
    ),
    capabilityConstruction("refuses a required capability produced outside the constructor"),
  ),
  edge(
    "version.capability-observation",
    "G",
    [backend + "sessions/queue-read-world.ts", "original: meaning(value)"],
    "The same controlled source sample supplies the projection input and its publication predicate.",
    "Only the original retained epoch reaches the guard. A visible A→B→A does not restore the discharged observation.",
    capabilityConstruction("checks the retained capability epoch without rereading its source"),
    capabilityConstruction(
      "retains same-meaning commits and retires pending capability reads across two published changes",
    ),
  ),
  edge(
    "request.capability-collection-budget",
    "T",
    [
      backend + "sessions/read-delivery-capability.ts",
      "observation.collectionDeadline - readDeliveryNow()",
    ],
    "The protected read spends the original admission budget across native reads, preparation and delivery.",
    "Return a refusal once the original budget expires; an eventual native answer cannot seal that response.",
    capabilityConstruction(
      "admits only the exact capability result produced by the original observation",
    ),
    capabilityConstruction(
      "expires the capability observation before a slow native result can seal it",
    ),
  ),
  edge(
    "source.indexed-directory-relation",
    "S",
    [codex + "codex-sessions.ts", '"indexed-history-in-workspace"'],
    "The indexed cwd and workspace are original physical operands. A second containment relation admits creation inside its indexed parent.",
    "Retire changed or unverifiable operands even if the native selector and transcript are physically unchanged.",
    relationCase("binds indexed history cwd at prepare on codex", "paired WebSocket"),
    relationCase("binds indexed history cwd at handoff on managed"),
  ),
  edge(
    "source.follower-directory-relation",
    "S",
    [codex + "codex-follower-directory.ts", "matchCodexFollowerDirectory("],
    "Actual follower snapshot cwd and registered execution directory each retain their entry; equality is required.",
    "Reject a changed or negative-to-positive relation through the final guard without widening to containment.",
    relationCase("binds follower snapshot cwd at prepare on codex", "desktop direct"),
    relationCase("binds follower snapshot cwd at handoff on managed"),
  ),
  edge(
    "source.follower-project-config",
    "S",
    [followerSettings, 'path.join(cwd, ".codex", "config.toml")'],
    "The project configuration file is an independent catalog operand from the HOME configuration.",
    "Lose the old catalog ticket when only the project file appears, changes, or disappears.",
    relationCase("binds the project config independently at prepare on codex", "paired WebSocket"),
    relationCase("binds the project config independently at handoff on managed"),
  ),
  edge(
    "source.delete-native-alias-directory",
    "S",
    [codex + "managed-session-catalog.ts", '"native-alias-cwd-agreement"'],
    "The same-ticket standalone verdict depends on the actual native alias directory comparison.",
    "Withhold successful delivery if one original directory entry redirects even with a stable selector and transcript.",
    deleteHost(
      "proves target independence and persisted hidden roles through the generic host route",
    ),
    deleteHost("retires a native alias directory comparison without a selector or transcript edit"),
  ),
];

function anchorKey({ file, name }) {
  return JSON.stringify([file, name]);
}

export const auditAnchors = [
  ...new Map(
    consumerEdges.flatMap(({ anchors }) => anchors.map((item) => [anchorKey(item), item])),
  ).values(),
];
export const auditFiles = [...new Set(auditAnchors.map(({ file }) => file))];
export const auditTitlePattern = `^(?:${[...new Set(auditAnchors.map(({ name }) => name))]
  .map((name) => name.replace(/[.*+?^$${}()|[\]\\]/g, "\\$&"))
  .join("|")})$`;

function desktopRelative(file) {
  return file.replaceAll("\\", "/").split("/apps/desktop/").at(-1);
}

export function matchConsumerAnchors(cases, edges = consumerEdges) {
  const byName = new Map();
  for (const item of cases) {
    const key = anchorKey({ ...item, file: desktopRelative(item.file) });
    const matches = byName.get(key) ?? [];
    matches.push(item);
    byName.set(key, matches);
  }
  return edges.map((edge) => ({
    ...edge,
    anchors: edge.anchors.map((anchor) => {
      const matches = byName.get(anchorKey(anchor)) ?? [];
      if (matches.length !== 1 || matches[0].status !== "passed") {
        throw new Error(
          `${edge.id}: ${anchor.file} > ${anchor.name} expected one passed anchor, got ${matches.map(({ status }) => status).join(", ") || "none"}`,
        );
      }
      return { ...anchor, status: matches[0].status };
    }),
  }));
}
