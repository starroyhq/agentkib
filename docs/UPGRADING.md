# Upgrading / 升级指南

[English](#english) · [简体中文](#简体中文)

<a id="english"></a>

## English

Always download AgentKib from the [official Releases page](https://github.com/starroyhq/agentkib/releases) and verify the matching `.sha256` checksum before installing it.

### Current upgrade paths

- **macOS, Windows, and Linux AppImage**: use **Settings → General → Check for updates**. AgentKib downloads the matching package and asks before installation.
- **Ubuntu DEB and Fedora RPM**: the update screen opens the release page. Download the correct package and upgrade through the system package manager so package ownership remains consistent.
- **Manual install**: installing the latest official package over an older installation is supported when in-app update is unavailable. Quit AgentKib before replacing the application.

AgentKib v0.3.1 was the first release with the in-app updater. Install a newer official package manually when upgrading from v0.3.0 or earlier; later supported releases can then use the paths above.

Only the latest stable release is actively supported. Back up the AgentKib application-data directory before moving between distant versions or testing preview packages. Do not copy or merge the isolated `ai.agentkib.dev` development data into the stable `ai.agentkib` directory.

<a id="updating-to-0423"></a>

### Updating to 0.42.3

Use the normal desktop update path from 0.42.2. If Worker assignment is unavailable, check the current reason in the assignment dialog. Review the original conversation or receipt before resending a task with an unconfirmed outcome.

Antigravity (AGY) Worker recovery in the verified tier remains gated in 0.42.3. Recovery work is deferred to the 0.42.4 release window and remains subject to separate acceptance. Existing supported conversation paths remain available within their current scope.

Codex model selection based on the signed-in account’s catalog and the queue pause reason display are scheduled for 0.42.4.

<a id="updating-to-0422"></a>

### Updating to 0.42.2

Use the normal desktop update path from 0.42.1. No manual data migration is required. This fix release improves Antigravity continuation binding, session and Worker ownership checks, stop admission, interruption handoff, fenced history reads, and refusal explanations. It also refreshes the session, Insights, model-availability, login-management, and Markdown-panel surfaces.

AGY Worker verified-tier recovery is not included in this release. See the [0.42.3 upgrade notes](#updating-to-0423) for the current schedule. Sessions that do not meet the supported private-path checks remain unavailable for Worker actions and continue to show their refusal state.

<a id="updating-to-0421"></a>

### Updating to 0.42.1

Use the normal desktop update path from 0.42.0. No data migration is required. This patch changes only scan scheduling: sources whose session scan failed once now retry automatically with bounded backoff, so a transient failure no longer leaves the session catalog permanently incomplete. No scan behavior, read fence, or settlement semantics are otherwise affected.

<a id="updating-to-0420"></a>

### Updating to 0.42.0

Use the normal desktop update path from 0.41.1. The persistence round-trip acceptance run verified that existing queues, drafts, and workspace state remain readable after the upgrade. This evidence covers the stored AgentKib state and does not by itself prove every vendor-library cold attach or external-owner handoff.

On first opening an existing ledger after upgrading, AgentKib adds the new private managed-command columns automatically. Older rows without a submitted-intent snapshot remain fail-closed and are not reconstructed from the current composer or replayed automatically.

Terminal outcomes now require matching completion evidence. If a managed process exits before that evidence is available, or cancellation has an unresolved successor, the result remains withheld for review instead of being reported as completed or cancelled; the result, receipt, and ledger settlement states are updated together.

A completed ledger row is protected from later reconciliation only when its completion observation, terminal witness, submitted-intent snapshot, and result identity are all present and agree. The row, result/receipt, terminal evidence, snapshot, and current binding are cross-checked. Missing or mismatched fields remain withheld.

For shared slots, a completion must also match the current active lease epoch, slot, binding host, and host instance. A late terminal from a retired owner cannot settle a later owner’s turn. Already verified historical receipts remain readable after a later lease retirement.

### Final review status

The final review confirms honest completion and interruption preservation, closure of the seventeen previously identified false-completion paths, and seven core protections covering ownership, identity, evidence, operation witnesses, atomic settlement, preservation, and restart reconciliation. The strict-private proof does not create a shared-slot lease; shared coexistence remains a separate acceptance path. Six remaining proof-depth items are scheduled for 0.42.x: an independent old-endpoint response probe, explicit strict-private lease applicability, a field-level `completionObserved=false` witness, complete WAL/SHM/lock/database-version read snapshots, mutation provenance bound to the final candidate head, and unified wording for the post-death local-terminal boundary. These are evidence and documentation gaps, not observed product-risk findings.

When a send result is unknown, AgentKib keeps the original draft and request evidence for review and does not automatically resend it. Check the original conversation or receipt before issuing a new instruction.

The strict private Antigravity path was accepted with the external Antigravity app not holding the same owner. Shared coexistence is a separate acceptance path and is not implied by the private proof. A real CLI cold attach whose database or WAL changes during verification remains an unproven window. If an external owner is present, wait for that owner to release the source or use the separately accepted shared path.

For a Claude Code turn managed by AgentKib, the running desktop version prepares continuation before quit or update. It can continue a long session when it verifies the interrupted turn and the transcript. If the process stopped but AgentKib cannot verify continuation, Home offers to open the session and the Project Agent receives the interruption result. When upgrading from a version without this check, let active turns finish before installing the update.

After a file-backed Codex login changes, AgentKib replaces the old managed process once its turn and native queue finish. Reopen the session settings to load the new account’s models. The next send uses the same written thread.

For supported managed Codex releases, new AgentKib queue items wait in the host and stay there during a quota hold. Existing native items remain with Codex. When the native queue is paused after interruption, AgentKib can start its own item by ID. Codex resumes the older native items according to its own queue rules. An older AgentKib release leaves the host items stored. Upgrade again and review their state before resuming.

If you downgrade from a release that supports private Antigravity slots, sessions in those slots are unavailable in the older release. Keep the AgentKib data directory. Reinstalling a compatible release can locate those sessions again using the stored bindings.

The first Worker catch-up after upgrading may report an earlier task from v0.37.3 whose turn ended without a recorded outcome. The report shows when it was recorded and includes the original task request ID. A confirmed outcome can still arrive later.

<a id="updating-to-0373"></a>

### Updating to 0.37.3

Before starting the update from 0.37.2, **wait for every running Claude Code conversation to finish. Quit AgentKib only after all of them are idle**, then install the update. The first quit is still handled by the 0.37.2 backend, which still writes a pause marker for affected Claude queues. If your Project Agent’s Claude Code terminal stays open during the update, it keeps control of that conversation.

When the upgraded host first opens a Claude queue paused by the system, Worker reports and user-queued messages less than 24 hours old can proceed once the host can safely send them. Messages queued for 24 hours or more, or with an unverified queue time, keep their original text and wait. Choose **Resume** next to **Queue paused** when you are ready to send them. AgentKib checks the queue age only during this migration. Existing manual pauses still apply.

#### Known limitations

Worker task-to-turn matching and report deduplication across the terminal and AgentKib are separate fixes. An inbox receipt keeps its 0.37.2 meaning and only prevents a report from being queued again. Reports already lost by 0.37.2 cannot be recovered. The first three cases were also listed in the Worker task-source fix. In these cases a report can be delivered one extra time.

1. 0.37.2 is interrupted between its two takeover writes, then upgraded.
2. The new host accepts a report, and delegation still has it pending. You return the session to the terminal and retry it in 0.37.2.
3. An older terminal plugin without native receipts encounters receipt remnants written by 0.37.2.
4. The new managed host delivers report A before an interruption leaves its copy in the terminal queue. After a downgrade, 0.37.2 merges B into that copy of A. On upgrading again and taking over, B can be sent once and A may appear once more with B. If A is still pending, takeover uses the complete batch, and handback treats the report fully covered by that batch as already in the terminal inbox. The terminal may also have delivered A or A+B during the downgrade. A can appear once more after upgrading again. In both cases the queue can continue and B is preserved.

Devin sends its usage-limit continuation directly. A scheduled continuation can still send while Devin’s outgoing message queue is paused.

<a id="updating-to-0411"></a>

### Updating to 0.41.1

No special migration steps. The update preserves queues, drafts, and workspace state through the standard replacement install or in-app updater. Older versions without the queue-transaction fixes may leave stale retry tickets in rare crash paths; 0.41.1 settles them on first use.

<a id="updating-to-0410"></a>

### Updating to 0.41.0

Use the normal desktop update from 0.40.7. After upgrading, Antigravity queues and older in-progress work follow the new settlement machine: unverified legacy items stay in evidence review and are not re-sent, and archived drafts can only be discarded per item after expanding their full text. Existing Antigravity workstations do not resume automatically — recovery activation is a separate, independently verified step, so a workstation you expect to return will remain in review for now. The composer now shows four distinct states; when the queue cannot be read reliably it is reported as unconfirmed rather than guessed.

<a id="updating-to-0407"></a>

### Updating to 0.40.7

Use the normal desktop update from 0.40.6. If a Worker is temporarily unavailable, check the countdown in the Worker overview for the next automatic check. An import with a model mismatch cannot be verified. Check the model on the source messages before trying again.

<a id="updating-to-0406"></a>

### Updating to 0.40.6

Use the normal desktop update from 0.40.5. If AgentKib asks you to refresh the outgoing queue, wait for the refreshed list before editing it. If an image upload fails while a session is running, retry the upload or remove the failed attachment before queueing the message.

<a id="updating-to-0405"></a>

### Updating to 0.40.5

Use the normal desktop update from 0.40.4. If an Antigravity session stays read-only after updating, check whether it belongs to the default CLI session store. AgentKib reconnects after it can verify that source.

<a id="updating-to-0404"></a>

### Updating to 0.40.4

Use the normal desktop update path from 0.40.3. After a Codex conversation is handed back, the queue shows its read status. If the last readable items are still displayed, wait for the next verified read before editing them. The queue refreshes after AgentKib verifies access again. Existing pauses and pending items are preserved.

<a id="updating-to-0403"></a>

### Updating to 0.40.3

Use the normal desktop update path from 0.40.2. If conversation and Worker status updates repeatedly stalled after the December 21 Antigravity upgrade incident, reopen the same workspace after updating. This update fixes the background stalls that occurred while refreshing the Project Agent sidebar.

If earlier Antigravity work still needs verification, open the Worker card to see why. Select **Check again** when available to refresh that status.

<a id="updating-to-0402"></a>

### Updating to 0.40.2

Use the normal desktop update path and let important Antigravity turns finish before quitting. From this version onward, AgentKib records verified turn outcomes so later upgrades can recognize work that has already settled. Requests confirmed as unsent keep that result and no longer block later dispatches on their own. When you dispatch a new task to a verified Worker with no unresolved earlier work, AgentKib can use its original conversation.

Workers with missing evidence from earlier tasks can remain blocked after this update. Open the Worker card in the desktop Worker drawer or Project Agent panel to see what still needs verification. If **Check again** is available, select it for a read-only check. If a send result is still unconfirmed, check the original conversation before sending again.

<a id="updating-to-0401"></a>

### Updating to 0.40.1

Use the normal desktop update path. Let important Antigravity turns finish before quitting for the update. If an Antigravity session shows an unconfirmed result after restart, check the original conversation before sending again. Work that is still unconfirmed can block new writes in the affected session.

<a id="updating-to-0400"></a>

### Updating to 0.40.0

Update the desktop host using the normal upgrade path. Workspaces, conversation history, and Worker assignments are preserved. On first launch the search index rebuilds once in the background because the redaction projection format changed; history search may return incomplete results for a few minutes on large hosts. No manual cleanup is required.

If a Worker turn is in flight during the update it is interrupted as before; let important turns finish first. Sessions that previously showed repeated `request_failed` or "session open elsewhere" refusals under load should accept dispatches normally after the update.

<a id="updating-to-0396"></a>

### Updating to 0.39.6

Update the desktop host using the normal upgrade path, then reopen or refresh the session directory. No data migration or cleanup is required. The directory shows up to 128 sessions per workspace and 768 per host, prioritizing active, assigned, and pinned sessions. Use history search for older conversations outside the directory. Existing pairings and assignments are preserved.

<a id="updating-to-0395"></a>

### Updating to 0.39.5

Workspaces, conversation history, and Worker assignments are preserved. Turns in flight when AgentKib restarts are interrupted as before; let important turns finish first. After the update, sessions that previously showed repeated false "connection interrupted" banners should remain stable during transient network jitter; genuine disconnects are still detected and reported.

<a id="updating-to-0394"></a>

### Updating to 0.39.4

Before switching Codex accounts, check that the affected turns have finished and the native queue is empty. AgentKib keeps the login entry unavailable while it finds pending work or cannot verify the queue. The entry becomes available again once it can confirm that the affected queues are empty and no turns are active.

Other Codex clients can still queue work after the final check. Work submitted then, or waiting in a separate conversation store that AgentKib cannot see, can still run during the account switch and may count toward the new account’s usage.

<a id="updating-to-0393"></a>

### Updating to 0.39.3

Workspaces, conversation history, Worker assignments, and native conversation threads are preserved across the update. Turns that are still in flight when AgentKib restarts are interrupted; let important turns finish first, and check the original conversation before resending anything. Groups whose ordering was frozen by the previous drag defect keep that order until you restore activity ordering from the group menu.

<a id="updating-to-0392"></a>

### Updating to 0.39.2

Let any active turns finish before restarting AgentKib. Restarting a Worker alone may leave the old Antigravity process running. If a previous turn ended with an unknown result, check the original conversation before resending. Skipping a damaged entry does not restore its contents.

<a id="updating-to-0391"></a>

### Updating to 0.39.1

Update from 0.39.0 as usual. On macOS, reopen your existing Antigravity session to choose a model, reasoning effort, and permission level. You can keep using the same conversation.

When creating an Antigravity session, choose the model first. The available reasoning efforts depend on the model. If your first message was rejected because the model did not support the selected effort, choose an available level before sending again.

While Antigravity is waiting for approval, the turn’s response timer pauses. If the history temporarily fails to load, stay in the session. When an approval request arrives, AgentKib automatically rechecks whether you can respond or stop the turn. You can reopen the session in AgentKib to handle a pending request. For file reads, check the path on the card, then allow the read once or deny it. If the connection was already lost before the update, check the last turn’s status before sending again.

<a id="updating-to-0390"></a>

### Updating to 0.39.0

Use the normal update path from 0.38.3 with the same AgentKib data directory.

On macOS, install and sign in to the official Antigravity CLI. Shared sessions were verified with 1.5.27. In AgentKib, choose a workspace, start a new Antigravity session, and send its first message. Then assign that session from the Project Agent panel. Antigravity App can stay open while you use sessions created this way.

Existing Antigravity App and IDE conversations remain read-only in AgentKib. To continue an older CLI conversation in its default store, first exit Antigravity App, related IDEs, and external `agy` processes. [Antigravity session guide](agents/antigravity.md)

#### Going back to 0.38.3

Let active turns finish before downgrading. Sessions created in the 0.39.0 shared store are unavailable in 0.38.3. Keep the AgentKib data directory so a compatible version can reopen them using their saved bindings.

<a id="updating-to-0383"></a>

### Updating to 0.38.3

Use the normal update path from 0.38.2. The data schema is unchanged.

Codex Workers signed in with a ChatGPT account can be dispatched again. If a Worker was refused as unavailable before updating, dispatch it once more; there is no need to sign in again or recreate the Worker.

#### Going back to 0.38.2

Let active turns finish before downgrading. The schema is unchanged and 0.38.2 reads the same data. The older release again refuses dispatch when the Codex CLI reports its routing-ready notice before the account reply.

<a id="updating-to-0382"></a>

### Updating to 0.38.2

Use the normal update path from 0.38.1. The data schema is unchanged, and your sessions, bindings, and settings migrate automatically.

The desktop navigation has changed. **Home**, **Sessions**, and **Workspaces** are now sections of a single **Workbench** entry in the sidebar. The four main entries are **Workbench**, **Library**, **Insights**, and **Quota**, switched with `⌘1–4` on macOS. Note the remapping: `⌘2` now opens Library, `⌘3` Insights, and `⌘4` Quota. The old `⌘5`/`⌘6` shortcuts are retired. Existing deep links, including menu bar and notification targets, still land on the original conversation. If your sidebar width was between 381 and 400 pixels, it is read back as the new 380-pixel maximum without rewriting your stored setting.

Codex Workers signed in with an API key can be dispatched again without any action on your side. If a Worker was previously refused as unavailable for this reason, dispatch it again.

Insights are no longer collected in the background. Open the insights panel or use its manual refresh when you want current usage data.

Antigravity sessions stay read-only while Antigravity App is using them. Quit the session in the App before assigning or writing from AgentKib; the handoff completes after the idle connection is confirmed closed.

#### Going back to 0.38.1

Let active turns and Worker reports finish, and review queued messages before downgrading. The schema is unchanged, so 0.38.1 reads the same data. The older release restores separate Home, Sessions, and Workspaces entries and does not have the Workbench, API key dispatch fix, or on-demand insights.

<a id="updating-to-0381"></a>

### Updating to 0.38.1

Use the normal update path from 0.38.0. After reopening AgentKib, check any interrupted turns and pending messages. If a managed Codex turn still needs an account check, confirm the original account before resuming. If AgentKib declines continuation of a managed Claude Code turn, open the conversation to review what happened. You can send a new message there.

When delegation is paused, the Project Agent’s tasks in a Worker’s AgentKib queue wait until you resume. Your own queued messages can still continue. If a request’s outcome is unknown, let AgentKib check the original request before trying again.

#### Going back to 0.38.0

Let active turns and Worker reports finish, and review queued messages before reinstalling. To prevent a pending task from starting in the older version, remove it from its Worker’s queue before downgrading. Quit AgentKib and back up its application data. In 0.38.0, manage Workers from the Project Agent panel. That version does not have the sidebar drawer, Devin resume command menu item, or the new Claude Code continuation details in diagnostic exports.

<a id="updating-to-0380"></a>

### Updating to 0.38.0

Use the normal update path from 0.37.10. After updating, review any paused Claude Code queue. An item blocked by a workspace permission change stays paused after reopening AgentKib. Restore the needed access, then choose **Resume** for that queue.

On desktop and paired Web, file previews and cited lines stay within the workspace access you granted. Paired Web continues to use the host for local page previews.

#### Going back to 0.37.10

Let active turns and pending Worker reports finish, then quit AgentKib and back up its data before reinstalling 0.37.10. Conversation links to local files return to the copyable path label, and the activity panel returns to its earlier layout. Live Activity devices receive the compatible details or counts supported by their host and client.

<a id="updating-to-03710"></a>

### Updating to 0.37.10

- **Antigravity Workers on macOS.** Install and sign in to the official CLI. Quit Antigravity App, its IDE and external `agy` processes. In AgentKib, create an Antigravity session or open a verified CLI-only session, then assign it from the Project Agent panel. App/IDE and dual-store sessions remain read-only, and Antigravity cannot be a Project Agent. [Antigravity guide](agents/antigravity.md)
- **Existing Antigravity work.** Review the outgoing queue and choose **Resume** for the work you want to send. The update pauses pending work that predates activation and makes existing quota continuations manual. Reports held for an existing Project Agent require **Resume delegation** in its panel. Already accepted or unconfirmed inputs are never replayed by the update.
- **Going back to 0.37.9.** Finish active turns, quit AgentKib, and back up its data before reinstalling. The older host has no Antigravity write or assignment entry point. When you return to 0.37.10, review pending work before resuming.

#### Known limitations

- **Existing Codex Project Agents.** If a Project Agent stopped receiving reports in v0.36.3–v0.37.9, send one message in that conversation after updating. Delivery resumes and any waiting reports are delivered once.
- **Handing back an idle Codex Project Agent.** In 0.37.10, AgentKib rejects handback after retiring the idle process. From 0.38.0, you can hand back the conversation after retirement finishes. Pending reports stay queued and delivery resumes when you take over that conversation again.

<a id="updating-to-0379"></a>

### Updating to 0.37.9

Use the normal update path from 0.37.8. Before reinstalling 0.37.8, finish active turns, let any pending Worker reports settle, quit AgentKib, and back up its application-data directory.

#### Going back to 0.37.8

- **Project Agent to-dos.** 0.37.8 leaves the local to-do records and their newer fields on disk. The tools, to-do fields in responses, and reconciliation of pending responses are unavailable. After reinstalling 0.37.9, the to-do service can read the records again and check responses against their original receipts.
- **Worker reports.** 0.37.8 reads the existing local report archive. Any bodies it adds are subject to the older retention behavior. When 0.37.9 adds to the archive, it keeps at most the latest 32 complete bodies within 512,000 UTF-8 bytes. Bodies already removed stay gone. 0.37.8 can send an already queued batch with its original ID before the newer batching window would have closed.
- **Sending diagnostics.** 0.37.8 skips the new sending-diagnostic records when reading and exporting a trace. Older diagnostic categories still work. An export from 0.37.8 omits short request fingerprints and direct or relay labels. Export from 0.37.9 before rolling back if you need those details.

#### Known limits

Account relay was untested end to end because a test account was unavailable. In 0.37.9, only the explicit queue action appends a user message to the queue. Ordinary Send keeps its existing behavior.

<a id="updating-to-0378"></a>

### Updating to 0.37.8

After updating from 0.37.7, a Project Agent using the default limit of 25 consecutive automatic turns gets a reminder at that limit and continues delegating. An old pause caused solely by that default limit clears on upgrade. A custom limit still pauses delegation when reached. Set the limit back to 25 to use the reminder policy. Manual pauses and the safeguard that pauses after 30 automatic turns in 10 minutes still apply.

For a managed Claude Code conversation stuck on **Write locked** on macOS, launch AgentKib 0.37.8 on the Mac that ran the conversation. Once AgentKib has started, restart the same Mac and launch AgentKib again. It checks ownership and any unsettled writes in the background before clearing the lock. The conversation can stay closed throughout. Keep the AgentKib data directory and `~/.claude` local to that Mac.

<a id="updating-to-0377"></a>

### Updating to 0.37.7

If a managed Claude Code conversation on macOS is stuck on **Write locked**:

1. Update to 0.37.7 and open the affected conversation once in AgentKib on that Mac.
2. Restart the same Mac, then reopen the conversation. This lets AgentKib verify that the previous writer exited. Pending writes still have to settle before the lock can clear.

Use the AgentKib data directory and `~/.claude` on a single Mac. Keep them local to that Mac for this procedure and avoid sharing either directory between Macs. Sleep, logging out, and restarting AgentKib do not count as a Mac restart.

<a id="updating-to-0376"></a>

### Updating to 0.37.6

Use the normal update path from 0.37.5. If you need to go back to 0.37.5, let active turns and pending Worker reports settle, quit AgentKib, and back up its application data before installing the verified older package. The previous version can put a terminal Claude Code reply after a newer reply when loaded history overlaps live updates.

<a id="updating-to-0375"></a>

### Updating to 0.37.5

- **Managed Claude Code sends.** The host can wait for an eligible turn from this device to finish before sending. When the host confirms an addition missed the end of a turn, **Retry** can send the preserved draft as a new message. If a request’s outcome is unknown, wait for AgentKib to check its original receipt before trying again.
- **Codex default Auto conversations.** From the desktop, AgentKib may ask for confirmation before sending, setting a Project Agent, or assigning a Worker. Confirm only if the original workspace is the one you intend to use. Writes to external temporary directories remain restricted.
- **Agent switches.** Antigravity and Devin can be enabled or disabled from desktop settings. After you re-enable an agent, review its paused queue and resume the work you want to run. The Codex, Claude Code, and DeepSeek Harness switches are disabled in 0.37.5.
- **Devin reports.** An interrupted turn reported later from history may be missing text Devin wrote before the interruption. Live reporting can include text it observed before the interruption.

#### Downgrading to 0.37.4

1. Finish or cancel active Worker reviews in 0.37.5. Let pending Worker reports and queued inputs settle, and save any notice text you still need. The older app has no review or notice controls.
2. Check for pending work from an agent you disabled. Leave it paused or remove it before downgrading. 0.37.4 does not apply the new Agent switches or resume work parked by the newer provider policy. Review that work after returning to 0.37.5 before resuming.
3. Quit completely and back up the application-data directory before reinstalling the verified 0.37.4 package. An entry removed from the Claude Code directory because the native history is missing can appear again in the older list. Reinstalling does not restore the native history. A trimmed receipt can still retain its outcome while older views lack some of the original details.

<a id="updating-to-0374"></a>

### Updating to 0.37.4

- **One automatic retry for a confirmed unsent message.** In managed Claude Code conversations on desktop and paired Web, if the host explicitly reports that a send was not dispatched because its state revision was stale, AgentKib rechecks access, the idle conversation, and its settings. If they still match the original send, it tries once more. You can send as soon as you return to the conversation. The checks before a retry have a four-second deadline. If they time out, the original draft stays available and choosing **Retry** checks the current state before sending. An unknown outcome is checked against the original receipt.
- **Empty the Codex queue before switching Codex accounts.** Let pending items finish or remove them first. Codex owns the native queue. On an account switch, it can take and fail pending items one at a time. If the session is a Worker, each failure can generate a separate report. AgentKib leaves those items to Codex and never replays them. AgentKib refuses new additions after the login file changes unless it can verify the running process still uses the same account. It also refuses new additions while quota is exhausted. After switching, send one message and confirm it succeeds before queueing more work.
- **Stopping a Project Agent pauses delegation.** Running Worker turns can finish. Tasks already queued in a Worker stay queued and can still run, including after that Worker’s quota resets. To keep one from starting, open that Worker and remove the task or pause its queue. AgentKib keeps reports it has yet to deliver, including quit and update reports. Use **Resume** or send a new message to the Project Agent to clear a pause caused by stopping. A manual pause from the Project Agent panel still needs to be resumed there. A report already in the agent’s native queue can still arrive.
- **Assigning an idle Claude Code session.** When AgentKib verifies that the terminal has exited and it can send to the original session, you can assign it as a Worker. Assignment records the relationship and the first task can take over. For a session without a terminal bridge binding, the first delegated send uses the stricter of the last verified terminal permission mode and any mode saved in AgentKib. When AgentKib can verify that the transcript has no supported terminal permission mode, it compares against the normal approval mode. If the handover cannot be verified, it declines the task. Any model and reasoning effort already selected in AgentKib are preserved.
- After you remove the last item from a paused Claude Code queue, the Project Agent can queue new tasks again if nothing else is held. If a quota continuation is still waiting, the pause keeps it from starting until you choose **Resume**.

When upgrading from 0.37.3, AgentKib clears the previous stop marker on a Claude Code Worker if its outgoing message queue is empty. The Project Agent can assign another task directly.

Eligible managed Claude Code and Codex sessions retain their scheduled quota continuation after restart. Codex checks the current account before it continues. Restored holds are cleared if the Codex session was archived, deleted, or had a new turn that ended after the hold was saved. A Claude Code quota hold saved before account binding keeps the earlier version’s manual recovery behavior across a restart.

**Known issue.** If the assignment dialog is open when the terminal exits, the conversation may still appear busy. Close and reopen the dialog to select the conversation if it is eligible.

#### Downgrading to 0.37.3

- **Delegation paused by Stop.** The Project Agent stays paused. To resume delegation, select **Resume** in the Project Agent panel. Sending it a new message leaves the pause in place. Worker reports, continuations, and goal steps already in the host queue remain eligible for dispatch to that Project Agent while delegation is paused.
- **Usage-limit continuations.** After restarting in 0.37.3, scheduled Claude Code continuations all require manual resumption. 0.37.3 ignores saved Codex continuation schedules.
- **Pending Worker reports.** When 0.37.3 saves the delegation record, it trims any report backlog beyond 32 batches. Before downgrading to 0.37.2 or 0.37.3, resume delegation and wait for all pending reports to be delivered.

### macOS signing and historical packages

macOS releases starting with v0.3.2 are signed with the AgentKib Developer ID Application certificate and notarized by Apple. After verifying the checksum, drag AgentKib to Applications and open it normally.

The unsigned v0.3.1 and earlier packages are retained only for historical compatibility. If macOS blocks one of those verified historical packages, remove its quarantine attribute after moving it to Applications:

```bash
xattr -cr /Applications/AgentKib.app
```

Run this command only for an official AgentKib package whose checksum you have verified. It is not required for current signed and notarized releases.

### Package-specific notes

- Windows installers are not yet Authenticode-signed and can trigger SmartScreen. Verify the checksum and publisher source before continuing.
- AppImage updates replace the application image; keep the file executable after replacement.
- DEB and RPM users should not replace package-managed files manually. Use the appropriate package manager with the downloaded release artifact.
- Automatic downgrade is not supported. To roll back, quit AgentKib, back up application data, and reinstall an immutable older release only after checking its release notes and checksum.

If an update fails, record the installed version, target version, operating system, architecture, package type, and the exact error. Report ordinary failures through [GitHub Issues](https://github.com/starroyhq/agentkib/issues); report security-sensitive failures through the [private security process](../SECURITY.md).

---

<a id="简体中文"></a>

## 简体中文

<a id="更新至-0423"></a>

### 更新至 0.42.3

从 0.42.2 使用正常的桌面更新路径。若会话无法指派为 Worker，请在指派弹窗查看当前拒因。派工结果尚未确认时，请先核对原会话或回执，再决定是否重发。

Antigravity（AGY）Worker 的 verified 档恢复在 0.42.3 继续受门禁限制。恢复工作顺延至 0.42.4 版本窗口，仍须单独通过验收。当前已支持的会话入口按既有范围提供。

按登录账号目录筛选 Codex 模型，以及在界面上显示队列暂停原因，计划随 0.42.4 提供。

<a id="更新至-0421"></a>

<a id="更新至-0422"></a>

### 更新至 0.42.2

从 0.42.1 使用正常的桌面更新路径，无需手动迁移数据。本修复版本改善 Antigravity 续聊绑定、会话与 Worker 归属核验、停止准入、中断交接、fenced 历史读取和拒因说明，同时更新会话、Insights、模型可用性、登录管理和 Markdown 右栏表面。

AGY Worker verified 档恢复仍受限制，最新排期见 [0.42.3 升级说明](#更新至-0423)。不满足受支持私有路径核验条件的会话继续保持 Worker 动作不可用，并显示相应拒因。

### 更新至 0.42.1

从 0.42.0 使用正常的桌面更新路径。无需数据迁移。本补丁只改变扫描调度：扫描失败过一次的来源现在会按有界退避自动重试，瞬时失败不再让会话目录永久不完整。除此之外，扫描行为、读围栏与结算语义均无变化。

<a id="更新至-0420"></a>

### 更新至 0.42.0

从 0.41.1 按常规桌面更新路径升级。持久化往返验收已确认，升级后原有队列、草稿和工作区状态仍可读取。这项证据覆盖 AgentKib 自身的持久化状态，不等于所有厂商库的冷接回或外部 owner 交接都已证明。

升级后首次打开现有账本时，AgentKib 会自动补齐新的私有托管命令列。缺少提交意图快照的旧行会保持 fail-closed，不会从当前输入区补造，也不会自动重放。

终态现在必须有匹配的完成证据。托管进程在证据到齐前退出，或取消仍有未决后继时，结果会保留并等待复核，不会误报为已完成或已取消；结果、回执和账本结算状态会一起更新。

账本已完成行只有在完成观察、终态见证、提交意图快照和结果身份全部存在且一致时，才会免于后续重核降级。账本行、结果/回执、终态证据、快照和当前绑定会交叉核对，字段缺失或错配时继续保留待核。

共享槽的完成还必须匹配当前有效的租约代次、槽位、绑定主机和宿主实例。已退租 owner 的迟到终态不能结算后续 owner 的轮次，已经核实的历史回执在后续租约退租后仍可读取。

### 终审状态

终审确认完成结果会如实报告，中断后会如实保全；此前发现的十七条“假完成”路径已封死，归属、身份、证据、操作见证、原子结算、结果保全和重启重核七项核心保护均已闭合。本版采用严格私有证明，不创建共享槽租约；共享共存仍是独立验收路径。0.42.x 继续补六项取证深度缺口：旧端点独立响应探针、严格私有租约适用性声明、`completionObserved=false` 字段见证、完整 WAL/SHM/锁/数据库版本读快照、绑定最终候选头的变异来源，以及统一“进程死亡后本地终端”边界的文案。这些是证据和文档缺口，不是已观察到的产品风险。

发送结果未知时，AgentKib 会保留原稿和请求证据供复核，不会自动重发。请先检查原会话或回执，再发出新的指令。

严格私有 Antigravity 路径是在外部 Antigravity App 未占用同一 owner 时完成验收的。共享共存是独立验收路径，不能由私有 proof 推出。真实 CLI 在核验期间发生数据库或 WAL 变化时，冷接回窗口仍未证明。若已有外部 owner，请等待它释放来源，或使用已独立验收的共享路径。

请始终从[官方 Releases 页面](https://github.com/starroyhq/agentkib/releases)下载 AgentKib，并在安装前核对对应的 `.sha256` 校验值。

### 当前升级方式

- **macOS、Windows 和 Linux AppImage**：使用“设置 → 常规 → 检查更新”。AgentKib 会下载匹配的包，并在安装前请求确认。
- **Ubuntu DEB 和 Fedora RPM**：更新界面会打开 Release 页面。下载正确的包后通过系统包管理器升级，以保持包归属一致。
- **手动安装**：应用内更新不可用时，可以使用最新官方安装包覆盖旧版本。替换应用前请完全退出 AgentKib。

AgentKib v0.3.1 是首个包含应用内更新器的版本。从 v0.3.0 或更早版本升级时，请先手动安装较新的官方包；之后受支持的版本可以使用上述更新方式。

项目只主动支持最新正式版本。跨越多个版本或测试 Preview 包前，请备份 AgentKib 应用数据目录。不要把隔离的 `ai.agentkib.dev` 开发数据复制或合并到正式版 `ai.agentkib` 目录。

托管 Claude Code 轮次由退出或更新前正在运行的桌面版本准备续跑。能核实被中断的轮次和转录时，长会话也可续跑。已经停下但无法核实续跑时，首页会提供打开会话的入口，项目 Agent 会收到中断结果。从尚无这项检查的版本升级时，请等当前轮次结束后再安装更新。

Codex 的本地登录文件变更后，AgentKib 会在当前轮次结束、原生队列清空后回收旧的托管进程。重新打开会话设置即可读取新账号的模型，下一次发送仍续接原来的已写入线程。

支持宿主队列的托管 Codex 会话中，新排进 AgentKib 的消息在额度保持期间继续等待。升级前已进入原生队列的消息仍由 Codex 处理。若原生队列在中断后处于暂停状态，AgentKib 可按条目 ID 开自己的轮次，旧项随后依原生规则恢复。回退到旧版时，宿主待发仍留在账本中。重新升级后请核对队列状态，再决定是否恢复。

升级后首次补查 Worker 时，项目 Agent 可能收到 v0.37.3 里已结束、结果未记录的旧任务汇报。汇报显示补记时间和原任务请求 ID，后续核实到的结果仍会送达。

降级到不支持 Antigravity 私有槽的版本后，旧版无法打开这些槽里的会话。保留 AgentKib 数据目录，再次升级到兼容版本后可沿用原绑定找回会话。

<a id="更新至-0373"></a>

### 更新至 0.37.3

从 0.37.2 更新前，**请等正在跑的 Claude Code 会话结束，会话都空闲后再退出 AgentKib**，然后安装更新。第一次退出仍由 0.37.2 后台处理，受影响的 Claude 队列仍会写入暂停标记。升级时主控的 Claude Code 终端保持打开，该会话继续由终端控制。

升级后的宿主首次打开因系统原因暂停的 Claude 队列时，确认可以安全派发后，Worker 汇报和入队不满 24 小时的用户消息会继续发送。入队已满 24 小时或入队时间无法核实的消息保留原文并维持暂停。准备好后，在「排队已暂停」旁选择「恢复」即可发送。队列年龄仅在这次迁移时检查，已有的手动暂停继续有效。

#### 已知限制

轮次配对和跨路由防重是两项修复。入箱回执沿用 0.37.2 的语义，仅用于防止重新入队。0.37.2 已经丢掉的汇报无法补回。Worker 任务来源修复也列出了前三种情况。以下情况仍可能重复送达一次。

1. 0.37.2 在接管的两次写入之间中断，随后升级。
2. 新版宿主接下汇报、编排还没清理，随后交还并在 0.37.2 重试。
3. 没有原生回执的旧版终端插件遇到 0.37.2 留下的回执残留。
4. 新版托管已送出 A，却在清理终端副本前中断。随后降级，0.37.2 把 B 合到这份 A 里，再升级接管。B 仍可发送一次，A 可能随 B 再出现一次。A 尚未发送时，接管改用完整批次，交还也认定被完整覆盖的汇报已经入箱。降级期间也可能是终端把 A 或 A+B 送出，再升级后 A 可能再出现一次。两种都不卡死，B 不丢。

Devin 的额度续跑走直接发送，用户暂停 Devin 的待发队列时仍会发送。

<a id="更新至-0411"></a>

### 更新至 0.41.1

无特殊迁移步骤。通过应用内更新或覆盖安装即可保留队列、草稿和工作区状态。缺少队列事务修复的旧版本在罕见崩溃路径可能遗留过期重试票；0.41.1 会在首次使用时完成结算。

<a id="更新至-0410"></a>

### 更新至 0.41.0

从 0.40.7 正常使用桌面端更新。升级后，Antigravity 队列和旧工作使用新版结算机：未核实的旧项保留待核、不会重发，已归档旧稿须展开全文后才能逐条作废。现有 Antigravity 工位不会自动复活——恢复激活是独立的验证步骤，因此你期待回归的工位暂时仍显示待核。输入区现在区分四种状态；队列无法可靠读取时显示未确认而非猜测。

<a id="更新至-0407"></a>

### 更新至 0.40.7

从 0.40.6 走常规桌面更新。工位暂不可用时，可在工位概览查看下次自动重验的倒计时。导入模型不匹配时无法通过核验，请核对来源消息的模型后再试。

<a id="更新至-0406"></a>

### 更新至 0.40.6

从 0.40.5 走常规桌面更新。如果 AgentKib 提示重新读取待发队列，请等列表刷新后再编辑。会话运行中图片上传失败时，可重试上传或移除失败的附件，再把消息加入队列。

<a id="更新至-0405"></a>

### 更新至 0.40.5

从 0.40.4 走常规桌面更新。升级后如果 Antigravity 会话仍是只读，请核对它是否来自默认 CLI 会话库。AgentKib 核实来源后才能接回。

<a id="更新至-0404"></a>

### 更新至 0.40.4

从 0.40.3 走常规桌面更新。Codex 会话交还后，待发队列会显示读取状态。上次读到的条目若仍显示，请等本次读取成功后再编辑。AgentKib 重新核实读取权限后会刷新队列，原有暂停和待发项保留。

<a id="更新至-0403"></a>

### 更新至 0.40.3

从 0.40.2 按常规桌面升级路径更新。若 12 月 21 日 Antigravity 升级事故后，会话和 Worker 状态反复停止更新，升级后可重新打开原工作区。本版修复的是刷新项目 Agent 侧栏时出现的后台周期性卡顿。

如果旧任务仍待核实，可打开桌面工位卡片查看原因。按钮可用时，点击「重新核验」刷新核验结果。

<a id="更新至-0402"></a>

### 更新至 0.40.2

按常规桌面升级路径更新。退出安装前，先等 Antigravity 的重要轮次结束。从此版本起，AgentKib 会记录已核实的轮次结果，以便后续升级识别已经结清的任务。已明确拒绝且确认未发出的请求会保留原结果，不再被当作未决任务阻塞后续派工。工位通过核验且没有未决旧任务时，派发新任务可以沿用原会话。

旧任务证据不足的工位升级后仍可能受限。在桌面的 Worker 抽屉或项目 Agent 面板打开工位卡片，可以查看还需核实什么。按钮可用时，点击「重新核验」做只读检查。若发送结果仍未确认，请先查看原会话再决定是否发送。

<a id="更新至-0401"></a>

### 更新至 0.40.1

按常规桌面升级路径更新。退出安装前，先等 Antigravity 的重要轮次结束。重启后若会话显示结果未确认，请先查看原会话再决定是否发送。旧工作仍未确认时，受影响的会话可能暂时无法写入。

<a id="更新至-0400"></a>

### 更新至 0.40.0

按常规升级路径更新桌面宿主。工作区、会话历史和 Worker 指派全部保留。首次启动时检索索引会在后台重建一次（脱敏投影格式变更），大型宿主上历史搜索可能有几分钟结果不全，无需手动清理。

更新时若有 Worker 回合在跑，仍会照旧中断——重要回合先跑完。此前在负载下反复出现 `request_failed` 或"会话已在别处打开"拒绝的会话，更新后应可正常派工。

<a id="更新至-0396"></a>

### 更新至 0.39.6

按常规方式更新桌面宿主，然后重新打开或刷新会话目录。无需迁移或清理数据。目录每个工作区最多显示 128 条会话，每台宿主最多显示 768 条，优先显示活跃、已指派和置顶的会话。未列入目录的旧会话仍可通过历史搜索打开。现有配对与指派会保留。

<a id="更新至-0395"></a>

### 更新至 0.39.5

工作区、会话历史与 Worker 指派都会保留。重启时在途的轮次仍会中断，重要轮次请先完成。更新后，此前反复误弹"连接中断"横幅的会话应在短暂网络抖动中保持稳定；真实断连仍会被检测并上报。

<a id="更新至-0394"></a>

### 更新至 0.39.4

切换 Codex 账号前，请先确认相关轮次已结束、原生待发队列已清空。AgentKib 检测到待发或无法核实队列时，会暂时禁用登录入口。确认相关队列为空且没有执行中的轮次后，入口恢复可用。

在最后一次核对之后，其他 Codex 客户端仍可能加入任务。此时新增的任务，或位于 AgentKib 无法发现的独立会话库中的任务，仍可能在切换账号期间运行并计入新账号的用量。

<a id="更新至-0393"></a>

### 更新至 0.39.3

工作区、会话历史、Worker 指派和原生会话线程在升级后保留。重启时仍在进行的轮次会中断；请先让重要轮次完成，重发任何内容前先在原会话核对结果。此前因拖放缺陷被冻结手排顺序的分组，会保持该顺序，直到你在组菜单中恢复活动排序。

<a id="更新至-0392"></a>

### 更新至 0.39.2

请等正在执行的轮次结束再重启 AgentKib。只重启 Worker 可能仍会沿用旧的 Antigravity 进程。如果上次发送显示结果未知，先在原会话核实结果再决定是否重发。跳过异常历史记录不会恢复该条内容。

<a id="更新至-0391"></a>

### 更新至 0.39.1

从 0.39.0 按常规方式升级。macOS 用户重新打开原有 Antigravity 会话，即可选择模型、推理强度和权限档位，无需新建会话。

新建 Antigravity 会话时请先选模型。可选的推理强度会随模型变化。如果此前首条消息因模型不支持所选强度而被拒绝，请重新选择可用档位后再发送。

Antigravity 等待审批时会暂停本轮响应计时。若历史暂时读取失败，可留在当前会话。收到审批请求时，AgentKib 会自动核验能否处理审批或停止本轮。重新打开会话后，可在 AgentKib 中继续处理待审批请求。遇到文件读取请求，先核对卡片上的路径，再选择允许一次或拒绝。如果升级前连接已经中断，请先核对上一轮结果，再决定是否重发。

<a id="更新至-0390"></a>

### 更新至 0.39.0

从 0.38.3 按常规方式升级，继续使用原来的 AgentKib 数据目录。

macOS 上先安装并登录官方 Antigravity CLI。共享会话已用 1.5.27 验证。在 AgentKib 选择工作区，新建 Antigravity 会话并发送首条消息，再到主控会话的项目 Agent 面板指派。使用这种方式新建的会话时，Antigravity App 可以保持打开。

原有的 Antigravity App 和 IDE 会话在 AgentKib 中仍可只读浏览。要继续默认库里已有的 CLI 会话，先退出 Antigravity App、相关 IDE 和外部 `agy` 进程。 [Antigravity 会话指南](agents/antigravity.md)

#### 降回 0.38.3

降级前先等运行中的轮次结束。0.39.0 在共享存储中新建的会话在 0.38.3 中不可用。请保留 AgentKib 数据目录，兼容版本可用原绑定重新打开这些会话。

<a id="更新至-0383"></a>

### 更新至 0.38.3

从 0.38.2 按常规方式更新。数据 schema 不变。

使用 ChatGPT 账号登录的 Codex Worker 恢复可派工。更新前被判不可用的 Worker 再派工一次即可，无需重新登录或重建。

#### 降级至 0.38.2

降级前等待运行中的轮次结束。schema 不变，0.38.2 可以读取同一份数据。旧版在 Codex CLI 先报告路由就绪通知时会再次拒绝派工。

<a id="更新至-0382"></a>

### 更新至 0.38.2

从 0.38.1 按常规方式更新。数据 schema 不变，会话、绑定和设置自动迁移。

桌面导航有变化。「首页」「会话」「工作区」合并为侧栏唯一的「工作台」入口。四个主入口为「工作台」「资源库」「洞察」「额度」，macOS 上用 `⌘1–4` 切换。注意键位重排：`⌘2` 现在打开资源库，`⌘3` 洞察，`⌘4` 额度。原 `⌘5`/`⌘6` 快捷键退役。包括菜单栏和通知在内的深链仍会落到原会话。如果侧栏宽度原来在 381 到 400 像素之间，会按新的 380 像素上限读回，不改写你存下的设置。

使用 API key 登录的 Codex Worker 恢复可派工，无需任何操作。如果个别 Worker 此前因此被判不可用，再派工一次即可。

洞察不再后台采集。需要最新用量数据时，打开洞察面板或手动刷新。

Antigravity App 正在使用的会话保持只读。从 AgentKib 指派或写入前，请先在 App 里退出该会话；空闲连接确认退出后交接完成。

#### 降级至 0.38.1

降级前等待运行中的轮次结束、Worker 汇报处理完毕，并检查待发消息。schema 不变，0.38.1 可以读取同一份数据。旧版恢复独立的首页、会话、工作区入口，没有工作台、API key 派工修复和按需洞察。

<a id="更新至-0381"></a>

### 更新至 0.38.1

从 0.38.0 按常规方式更新。重新打开 AgentKib 后，检查中断轮次和待发消息。如果托管 Codex 仍需核对账号，确认是原账号再恢复。如果 AgentKib 拒绝续跑托管 Claude Code 的中断轮次，可以打开原会话查看结果并发送新消息。

暂停委派后，项目 Agent 的任务会留在对应 Worker 的 AgentKib 待发队列里，等待恢复。自己的待发消息仍可继续。请求结果不明时，先等 AgentKib 核对原请求，再决定是否重试。

#### 降级至 0.38.0

等待运行中的轮次结束、Worker 汇报处理完毕，并检查待发消息。如果不希望某个待发任务在旧版启动，降级前从对应 Worker 的队列移除。退出 AgentKib 并备份应用数据后再安装旧版。0.38.0 可从项目 Agent 面板管理 Worker，侧栏没有 Worker 抽屉。旧版也没有 Devin 恢复命令菜单项，诊断导出不显示本版新增的 Claude Code 续跑核对细节。

<a id="更新至-0380"></a>

### 更新至 0.38.0

从 0.37.10 按常规方式更新。升级后请查看已暂停的 Claude Code 待发队列。因工作区权限变化停住的条目在重新打开 AgentKib 后仍保持暂停。恢复所需权限后，在对应队列点「恢复」。

桌面和配对 Web 的文件预览和行号定位都沿用你已授予的工作区权限。配对 Web 继续通过宿主机预览本地网页。

#### 降级至 0.37.10

先等正在执行的轮次和待投 Worker 汇报结束，再退出 AgentKib，备份应用数据后安装 0.37.10。会话里的本地文件链接会恢复为可复制的路径标签，会话活动也恢复原有布局。实时活动会按宿主和客户端共同支持的格式提供详情或计数。

<a id="更新至-03710"></a>

### 更新至 0.37.10

- **macOS 上的 Antigravity Worker。** 安装并登录官方 CLI，退出 Antigravity App、IDE 和外部 `agy`。在 AgentKib 新建 Antigravity 会话，或打开归属已核实的 CLI 独有会话，再从项目 Agent 面板指派。App／IDE 会话和同时存在于两类存储中的会话仅供浏览。Antigravity 暂不可担任项目 Agent。[Antigravity 指南](agents/antigravity.md)
- **遗留的 Antigravity 工作。** 请核对遗留队列，在会话内点「恢复」继续需要发送的项。升级会暂停激活前的待发项，把已有额度续跑转为手动。已停放的汇报需要在项目 Agent 面板恢复委派。已接受或结果未确认的旧项不会由升级重发。
- **退回 0.37.9。** 等当前轮次完成，退出 AgentKib 并备份数据，再安装旧包。旧宿主没有 Antigravity 写入与指派入口。升回 0.37.10 后，请先检查遗留工作再恢复。

#### 已知限制

- **存量 Codex 项目 Agent。** 如果某个会话在 v0.36.3–v0.37.9 期间已停收汇报，升级后向该会话发送一条消息即可恢复接收。此前待投的汇报会随后补送一次。
- **闲置回收后交还 Codex 项目 Agent。** 0.37.10 会拒绝在后台进程闲置回收后交还会话。0.38.0 起，回收结束后可以直接交还。已经交还的会话会保留待投汇报，接回原会话后继续投递。

<a id="更新至-0379"></a>

### 更新至 0.37.9

从 0.37.8 按常规方式更新。需要退回 0.37.8 时，先等正在运行的轮次和待投 Worker 汇报结清，再退出 AgentKib 并备份应用数据目录。

#### 退回 0.37.8 后

- **项目 Agent 待办。** 0.37.8 会把本机待办记录和新增字段留在盘上。待办工具、回包里的待办字段和未结答复的核对功能均不可用。重新升级到 0.37.9 后，待办服务可重新读取记录，按原回执核对答复。
- **Worker 汇报。** 0.37.8 可读取现有本机留档，追加正文时沿用旧规则。0.37.9 在追加时保留最新的完整正文，最多 32 篇、合计最多 512,000 个 UTF-8 字节。已经淘汰的正文无法恢复。旧版仍可用原报告号投递已排好的批次，可能早于新版合批窗口结束。
- **发送诊断。** 0.37.8 会跳过新格式的发送诊断记录，原有诊断类别仍可使用。旧版导出不含短请求指纹及直连、中继标记。需要这些读数时，请在回退前用 0.37.9 导出。

#### 已知限制

账号中继端到端未验，原因是缺测试账号。0.37.9 仍由显式排队操作把用户消息排到队尾，普通「发送」沿用原有行为。

<a id="更新至-0378"></a>

### 更新至 0.37.8

从 0.37.7 升级后，项目 Agent 的连续自动轮次上限采用默认值 25 时，到上限只提醒，委派继续。旧版仅因达到默认上限而暂停时，升级后会解除这次暂停。自设上限到达时仍会暂停委派，调回 25 即可恢复只提醒。手动暂停和 10 分钟内达到 30 个自动轮次时的保护仍然有效。

macOS 上托管 Claude Code 会话卡在「写入锁定」时，在原来运行会话的 Mac 上启动 AgentKib 0.37.8。等 AgentKib 启动完成，重启同一台 Mac，再启动 AgentKib。它会在后台核对归属和未结写入，再解除写入锁。整个过程可以关着原会话。AgentKib 数据目录和 `~/.claude` 请保留在该 Mac 本机。

<a id="更新至-0377"></a>

### 更新至 0.37.7

如果 macOS 上的托管 Claude Code 会话卡在「写入锁定」：

1. 升至 0.37.7，在这台 Mac 的 AgentKib 里先打开一次原会话。
2. 重启同一台 Mac，再打开原会话。AgentKib 会核对旧写入进程是否已经退出。尚未结清的写入仍须结清后才能解锁。

前提是 AgentKib 数据目录和 `~/.claude` 都只在一台 Mac 上使用。请将这两个目录保留在本机，避免在多台 Mac 之间共享。睡眠、注销和重启 AgentKib 都不能代替重启 Mac。

<a id="更新至-0376"></a>

### 更新至 0.37.6

从 0.37.5 按常规方式更新。如需回退到 0.37.5，请先等当前轮次和待发的 Worker 汇报结清，退出 AgentKib，备份应用数据后再安装已核验的旧版。旧版在已加载历史与实时更新重叠时，可能把较早的 Claude Code 终端回复显示在较新的回复之后。

<a id="更新至-0375"></a>

### 更新至 0.37.5

- **托管 Claude Code 发送。** 宿主可以等本设备符合条件的轮次结束，再派发新消息。插话因轮次结束被明确拒绝时，可以点击「重试」，把保留的原稿作为新消息发出。请求结果未知时，请先等 AgentKib 核对原回执。
- **Codex 默认 Auto 会话。** 桌面在发送、设置项目 Agent 或指派 Worker 前，可能要求确认留在原工作区续接。请核对要使用的工作区，工作区外的临时目录仍受写入限制。
- **Agent 开关。** 桌面设置可启停 Antigravity 和 Devin。重新启用后请检查暂停的队列，按需恢复。本版 Codex、Claude Code 和 DeepSeek Harness 的开关置灰。
- **Devin 汇报。** 中断轮次如果从历史补报，汇报中可能缺少 Devin 在中断前写下的文字。实时汇报可以带上当时已观察到的内容。

#### 降级至 0.37.4

1. 在 0.37.5 等进行中的 Worker 审查完成，或主动取消。等候待发汇报和排队输入结清，并保存仍需要的公告。旧版没有审查和公告入口。
2. 检查已经停用的 Agent 名下是否有待办。降级前让这些任务保持暂停，或从队列移除。0.37.4 不读取新的 Agent 开关，也不会恢复新版停放的任务。升回 0.37.5 后，请核对待办再恢复。
3. 完全退出并备份 AgentKib 应用数据目录，再安装已验证的 0.37.4 安装包。因原生历史缺失而从 Claude Code 目录移除的条目，可能在旧版重新出现，原生历史仍需从原来源恢复。精简后的控制回执仍可保留原结论，旧版界面可能缺少部分原详情。

<a id="更新至-0374"></a>

### 更新至 0.37.4

- **明确未派发的发送可自动重试一次。** 在桌面和配对网页的托管 Claude Code 会话里，宿主明确因状态版本过期而未派发时，AgentKib 会重新核对访问权限、会话是否仍空闲及设置是否一致，符合条件才自动重试一次。切回会话后可立即发送。重试前的核对最多等待 4 秒，超时会保留原稿，点击「重试」会先重新核对再发送。结果未知时只核对原回执。
- **切换 Codex 账号前，队列里不要留待发。** 先等原来的任务发完，或从队列移除。待发项仍由 Codex 的原生队列管理。换号后，这个队列可能逐条取出待发项并失败。会话是 Worker 时，项目 Agent 可能收到逐条失败汇报。AgentKib 不重派这些条目。登录文件变更后，AgentKib 只有在能核实运行中的进程仍使用同一账号时才允许新增待发。额度用完时也会拒绝新增。换号后先发一条消息确认可用，再排后续任务。
- **停止项目 Agent 会暂停委派。** Worker 已经开始的轮次可以继续。已经排进 Worker 队列的任务仍可能启动，包括 Worker 的额度重置后。要阻止任务启动，请打开对应的 Worker，删除该任务或暂停它的队列。AgentKib 保留尚未送出的汇报，包括退出和更新汇报。因停止而暂停时，点击「恢复」或继续给项目 Agent 发消息即可恢复委派。在项目 Agent 面板主动暂停的，仍需从面板恢复。已进入 Agent 原生队列的汇报仍可能送达。
- **直接指派空闲的 Claude Code 会话。** AgentKib 核实终端已退出且原会话可发送后，可以直接指派。指派只登记关系，第一次派工时可接管。没有终端桥接绑定时，首次派工采用转录里最后核实的权限和 AgentKib 已保存权限中较严格的一档。能确认没有受支持的终端模式时，以默认审批模式比较。接管证据无法核实时会拒绝派工。AgentKib 保留已经选好的模型和推理强度。
- 删除 Claude Code 暂停队列中的最后一项后，如果没有其他待办，项目 Agent 可以继续排任务。若仍有额度续跑在等，暂停会继续生效，直到你点击「恢复」。

从 0.37.3 升级时，如果一条 Claude Code Worker 会话此前被停止，而且它的待发消息队列为空，AgentKib 会清除旧的停止标记。项目 Agent 可以直接派下一项任务。

符合条件的托管 Claude Code 和 Codex 会话重启后保留额度续跑排期。Codex 续跑前会核对当前账号。Codex 会话已归档、删除，或额度保持落盘后已有新轮次结束时，旧保持会清除。旧版留下且没有账号绑定的 Claude Code 额度保持，重启后仍按旧版规则手动恢复。

**已知问题。** 终端退出时，如果指派弹窗已经打开，候选会话有时仍显示「使用中」。关闭并重新打开指派弹窗即可选择符合条件的会话。

#### 降级至 0.37.3

- **因「停止」而暂停的委派。** 项目 Agent 仍处于暂停状态。要恢复委派，请在项目 Agent 面板点击「恢复」。给主控发新消息仍会保留暂停。宿主队列里已有的 Worker 汇报、续跑和目标步骤，在委派暂停期间仍按原规则派发给主控。
- **额度续跑。** 在 0.37.3 重启后，Claude Code 已排期的额度续跑全部改为手动恢复。0.37.3 会忽略 Codex 已保存的续跑排期。
- **待发的 Worker 汇报。** 0.37.3 保存委派记录时会截掉超过 32 批的积压汇报。回退到 0.37.2 或 0.37.3 前，请先恢复委派并等所有待发汇报送完。

### macOS 签名与历史包

macOS v0.3.2 及以后版本使用 AgentKib Developer ID Application 证书签名，并通过 Apple 公证。核对校验值后，把 AgentKib 拖入“应用程序”即可正常打开。

未签名的 v0.3.1 及更早版本仅为历史兼容保留。如果 macOS 阻止打开已经核验的历史包，把它移入“应用程序”后可以移除隔离属性：

```bash
xattr -cr /Applications/AgentKib.app
```

只应对来自 AgentKib 官方 Release 且校验值一致的应用执行此命令。当前已签名和公证的版本不需要该操作。

### 不同包的注意事项

- Windows 安装包尚未进行 Authenticode 签名，可能触发 SmartScreen；继续前请核对校验值和发布来源。
- AppImage 更新会替换应用镜像；替换后应保持文件可执行。
- DEB 和 RPM 用户不应手工替换包管理器维护的文件，应使用对应包管理器安装下载的 Release 产物。
- 不支持自动降级。如需回退，请完全退出 AgentKib、备份应用数据，并在阅读发布说明和核对校验值后重新安装不可变的历史 Release。

更新失败时，请记录当前版本、目标版本、操作系统、架构、包类型和完整错误信息。普通问题通过 [GitHub Issues](https://github.com/starroyhq/agentkib/issues)反馈；涉及安全的信息按[私密安全流程](../SECURITY.md)报告。
